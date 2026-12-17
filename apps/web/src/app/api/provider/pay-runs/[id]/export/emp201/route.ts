import { NextRequest } from "next/server";
import {
  requireRoleInApi,
  notFoundResponse,
  handleApiError,
  getProviderIdForUser,
} from "@/lib/supabase/api-helpers";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { assertPayrollEnabledForProvider } from "@/lib/payroll/payroll-access";
import { requireManagePayroll } from "@/lib/payroll/require-manage-payroll";
import { addMoney, percentOf, multiplyMoney } from "@beautonomi/utils";
import { chunkIds, fetchAllPaged } from "@/lib/provider-ops/postgrest-unbounded";

/**
 * GET /api/provider/pay-runs/[id]/export/emp201
 * Monthly EMP201-style CSV totals (PAYE, UIF employee, SDL employer estimate) for accountants.
 */
export async function GET(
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
    const admin = getSupabaseAdmin();
    const providerId = await getProviderIdForUser(user.id, admin, { request });
    if (!providerId) return notFoundResponse("Provider not found");

    const gate = await assertPayrollEnabledForProvider(admin, providerId);
    if (gate.ok === false) {
      return handleApiError(new Error(gate.message), "FORBIDDEN", 403);
    }

    const { data: payRun } = await admin
      .from("provider_pay_runs")
      .select("id, pay_period_start, pay_period_end, status, currency")
      .eq("id", id)
      .eq("provider_id", providerId)
      .single();

    if (!payRun) return notFoundResponse("Pay run not found");
    if (payRun.status === "draft") {
      return handleApiError(new Error("EMP201 is available after approval"), "INVALID_STATE", 400);
    }

    const items = await fetchAllPaged<{
      id: string;
      tax_deduction?: number;
      uif_contribution?: number;
      gross_pay?: number;
    }>(async (from, to) => {
      const { data, error } = await admin
        .from("provider_pay_run_items")
        .select("id, tax_deduction, uif_contribution, gross_pay, net_pay")
        .eq("pay_run_id", id)
        .order("id", { ascending: true })
        .range(from, to);
      return { data, error };
    });

    let paye = 0;
    let uif = 0;
    let gross = 0;
    for (const row of items) {
      paye = addMoney(paye, Number(row.tax_deduction ?? 0));
      uif = addMoney(uif, Number(row.uif_contribution ?? 0));
      gross = addMoney(gross, Number(row.gross_pay ?? 0));
    }

    let sdl = 0;
    const itemIds = items.map((i) => i.id);
    for (const slice of chunkIds(itemIds)) {
      const sdlLines = await fetchAllPaged<{ amount?: number }>(async (from, to) => {
        const { data, error } = await admin
          .from("provider_pay_run_item_lines")
          .select("id, amount, code")
          .eq("code", "sdl_employer")
          .in("pay_run_item_id", slice)
          .order("id", { ascending: true })
          .range(from, to);
        return { data, error };
      });
      for (const line of sdlLines) {
        sdl = addMoney(sdl, Number(line.amount ?? 0));
      }
    }
    if (sdl === 0 && gross > 0) {
      const { data: sdlRule } = await admin
        .from("payroll_rule_sets")
        .select("data")
        .eq("jurisdiction_code", "ZA")
        .eq("rule_type", "employer_levies")
        .eq("status", "published")
        .lte("effective_from", payRun.pay_period_end as string)
        .limit(1)
        .maybeSingle();
      const data = (sdlRule as { data?: { rate?: number; annualThreshold?: number } } | null)?.data;
      const threshold = Number(data?.annualThreshold ?? 500_000);
      const rate = Number(data?.rate ?? 0.01);
      const periodEnd = payRun.pay_period_end as string;
      const periodStart = payRun.pay_period_start as string;
      const days =
        (new Date(`${periodEnd}T12:00:00Z`).getTime() -
          new Date(`${periodStart}T12:00:00Z`).getTime()) /
          86400000 +
        1;
      const periodsPerYear = days <= 10 ? 52 : days <= 16 ? 26 : 12;
      const estimatedAnnual = multiplyMoney(gross, periodsPerYear);
      if (estimatedAnnual > threshold) {
        sdl = percentOf(gross, rate * 100);
      }
    }

    const period = `${payRun.pay_period_start}_${payRun.pay_period_end}`;
    const header = "period_start,period_end,currency,total_gross,paye_total,uif_employee_total,sdl_employer_total\n";
    const row = [
      payRun.pay_period_start,
      payRun.pay_period_end,
      payRun.currency ?? "ZAR",
      gross.toFixed(2),
      paye.toFixed(2),
      uif.toFixed(2),
      sdl.toFixed(2),
    ].join(",");
    const csv = header + row + "\n";

    return new Response(csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="emp201-${period}.csv"`,
      },
    });
  } catch (error) {
    return handleApiError(error, "Failed to export EMP201");
  }
}
