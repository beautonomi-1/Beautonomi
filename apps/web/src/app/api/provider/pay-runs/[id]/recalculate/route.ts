import { NextRequest } from "next/server";
import {
  successResponse,
  notFoundResponse,
  handleApiError,
  getProviderIdForUser,
} from "@/lib/supabase/api-helpers";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { calculatePayRun, type PayPeriodType } from "@/lib/payroll/pay-run-engine";
import { payrollDisabledMessage } from "@/lib/payroll/payroll-access";
import { requireManagePayroll } from "@/lib/payroll/require-manage-payroll";
import { payRunItemToInsertRow, upsertPayRunItemRows } from "@/lib/payroll/pay-run-item-rows";
import { chunkIds } from "@/lib/provider-ops/postgrest-unbounded";
import { resolvePayrollV2Enabled } from "@/lib/payroll/payroll-v2-gate";
import { computeNetPay } from "@/lib/payroll/net-pay";
import { fetchAllPaged } from "@/lib/provider-ops/postgrest-unbounded";

/**
 * POST /api/provider/pay-runs/[id]/recalculate
 * Rebuild draft pay run items from current data (preserves manual deductions on items).
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const payrollCheck = await requireManagePayroll(request);
    if (!payrollCheck.authorized) {
      return payrollCheck.response!;
    }
    const { user } = payrollCheck;
    const { id } = await params;
    const supabaseAdmin = getSupabaseAdmin();
    const providerId = await getProviderIdForUser(user.id, supabaseAdmin, { request });
    if (!providerId) return notFoundResponse("Provider not found");
    const payrollBlocked = await payrollDisabledMessage(supabaseAdmin, providerId);
    if (payrollBlocked) {
      return handleApiError(new Error(payrollBlocked), "PAYROLL_UNAVAILABLE", 403);
    }

    const { data: payRun } = await supabaseAdmin
      .from("provider_pay_runs")
      .select("id, status, pay_period_start, pay_period_end, period_type")
      .eq("id", id)
      .eq("provider_id", providerId)
      .single();

    if (!payRun || payRun.status !== "draft") {
      return handleApiError(new Error("Only draft pay runs can be recalculated"), "INVALID_STATE", 400);
    }

    const payrollV2 = await resolvePayrollV2Enabled(supabaseAdmin, providerId);

    const existingItems = await fetchAllPaged<Record<string, unknown>>(async (from, to) => {
      const { data, error } = await supabaseAdmin
        .from("provider_pay_run_items")
        .select("id, staff_id, manual_deductions, tax_deduction, uif_contribution, notes")
        .eq("pay_run_id", id)
        .order("id", { ascending: true })
        .range(from, to);
      return { data, error };
    });

    const manualByStaff = new Map(
      existingItems.map((i: Record<string, unknown>) => [
        i.staff_id as string,
        i,
      ]),
    );

    const periodType = ((payRun as { period_type?: string }).period_type ??
      "weekly") as PayPeriodType;
    const items = await calculatePayRun(
      supabaseAdmin,
      providerId,
      payRun.pay_period_start as string,
      payRun.pay_period_end as string,
      periodType,
    );

    const rows = items.map((item) => {
      const manual = manualByStaff.get(item.staffId) as Record<string, unknown> | undefined;
      const m = Number(manual?.manual_deductions ?? 0);
      let t = item.taxDeduction ?? 0;
      if (!payrollV2 && manual?.tax_deduction !== undefined) {
        t = Number(manual.tax_deduction);
      }
      let u = item.uifContribution ?? 0;
      if (manual?.uif_contribution !== undefined) {
        u = Number(manual.uif_contribution);
      }
      const net = computeNetPay({
        grossPay: item.grossPay,
        manualDeductions: m,
        taxDeduction: t,
        uifContribution: u,
        carryForwardBalance:
          item.carryForwardIn != null && item.carryForwardIn > 0
            ? -item.carryForwardIn
            : undefined,
      });
      return {
        ...payRunItemToInsertRow(id, {
          ...item,
          manualDeductions: m,
          taxDeduction: t,
          uifContribution: u,
          netPay: net.netPay,
          carryForwardOut:
            net.nextCarryForward !== 0
              ? Math.abs(net.nextCarryForward)
              : item.carryForwardOut,
        }),
        notes: (manual?.notes as string | null) ?? null,
      };
    });

    if (rows.length === 0) {
      const { error } = await supabaseAdmin.from("provider_pay_run_items").delete().eq("pay_run_id", id);
      if (error) throw error;
    } else {
      await upsertPayRunItemRows(supabaseAdmin, rows);
      const keep = new Set(rows.map((row) => row.staff_id));
      const remove = existingItems
        .map((row) => row.staff_id as string)
        .filter((staffId) => staffId && !keep.has(staffId));
      for (const slice of chunkIds(remove)) {
        const { error } = await supabaseAdmin
          .from("provider_pay_run_items")
          .delete()
          .eq("pay_run_id", id)
          .in("staff_id", slice);
        if (error) throw error;
      }
    }

    return successResponse({ recalculated: rows.length });
  } catch (error) {
    return handleApiError(error, "Failed to recalculate pay run");
  }
}
