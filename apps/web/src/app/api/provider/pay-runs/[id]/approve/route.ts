import { NextRequest } from "next/server";
import {
  successResponse,
  notFoundResponse,
  handleApiError,
  getProviderIdForUser,
} from "@/lib/supabase/api-helpers";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { notifyPayRunStaff } from "@/lib/notifications/notify-staff-event";
import { payrollDisabledMessage } from "@/lib/payroll/payroll-access";
import { requireManagePayroll } from "@/lib/payroll/require-manage-payroll";
import { chunkIds, fetchAllPaged } from "@/lib/provider-ops/postgrest-unbounded";

/**
 * POST /api/provider/pay-runs/[id]/approve
 * Approve a draft pay run
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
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

    const { data: payRun, error: fetchError } = await supabaseAdmin
      .from("provider_pay_runs")
      .select("id, status, pay_period_start, pay_period_end, currency")
      .eq("id", id)
      .eq("provider_id", providerId)
      .single();

    if (fetchError || !payRun) return notFoundResponse("Pay run not found");
    if (payRun.status !== "draft") {
      return handleApiError(
        new Error("Only draft pay runs can be approved"),
        "INVALID_STATE",
        400
      );
    }

    const { data: approved, error: updateError } = await supabaseAdmin
      .from("provider_pay_runs")
      .update({ status: "approved", approved_at: new Date().toISOString() })
      .eq("id", id)
      .eq("provider_id", providerId)
      .eq("status", "draft")
      .select("id");

    if (updateError) throw updateError;
    if (!approved?.length) {
      return handleApiError(
        new Error("Only draft pay runs can be approved"),
        "INVALID_STATE",
        400,
      );
    }

    try {
      const { from, to } = await import("@/lib/payroll/period-bounds").then((m) =>
        import("@/lib/payroll/provider-payroll-context").then(async (ctx) => {
          const tz = await ctx.getProviderPayrollTimezone(supabaseAdmin, providerId);
          return m.resolvePayPeriodBounds(
            payRun.pay_period_start as string,
            payRun.pay_period_end as string,
            tz,
          );
        }),
      );

      const itemStaff = await fetchAllPaged<{ staff_id: string }>(async (rangeFrom, rangeTo) => {
        const { data, error } = await supabaseAdmin
          .from("provider_pay_run_items")
          .select("id, staff_id")
          .eq("pay_run_id", id)
          .order("id", { ascending: true })
          .range(rangeFrom, rangeTo);
        return { data, error };
      });
      const staffIds = [...new Set(itemStaff.map((row) => row.staff_id).filter(Boolean))];

      for (const slice of chunkIds(staffIds)) {
        const { error: stampError } = await supabaseAdmin
          .from("staff_earnings_lines")
          .update({ pay_run_id: id })
          .eq("provider_id", providerId)
          .in("staff_id", slice)
          .gte("created_at", from.toISOString())
          .lte("created_at", to.toISOString())
          .is("pay_run_id", null);
        if (stampError) throw stampError;
      }
    } catch (stampError) {
      await supabaseAdmin.from("staff_earnings_lines").update({ pay_run_id: null }).eq("provider_id", providerId).eq("pay_run_id", id);
      await supabaseAdmin
        .from("provider_pay_runs")
        .update({ status: "draft", approved_at: null })
        .eq("id", id)
        .eq("provider_id", providerId)
        .eq("status", "approved");
      throw stampError;
    }

    void notifyPayRunStaff(supabaseAdmin, id, "staff_pay_run_approved", {
      periodStart: payRun.pay_period_start as string,
      periodEnd: payRun.pay_period_end as string,
      currency: (payRun as { currency?: string | null }).currency ?? null,
    }).catch((err) => console.warn("[pay-runs/approve] notify failed:", err));

    return successResponse({ status: "approved" });
  } catch (error) {
    return handleApiError(error, "Failed to approve pay run");
  }
}
