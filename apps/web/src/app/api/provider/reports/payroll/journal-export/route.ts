import { addMoney } from "@beautonomi/utils";
import { NextRequest } from "next/server";
import {
  requireRoleInApi,
  handleApiError,
  getProviderIdForUser,
} from "@/lib/supabase/api-helpers";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { assertPayrollEnabledForProvider } from "@/lib/payroll/payroll-access";
import { requireManagePayroll } from "@/lib/payroll/require-manage-payroll";
import { fetchAllPaged } from "@/lib/provider-ops/postgrest-unbounded";

/**
 * GET /api/provider/reports/payroll/journal-export?pay_run_id=
 * CSV journal lines: wages expense, PAYE/UIF liabilities, net wages payable.
 */
export async function GET(request: NextRequest) {
  try {
    const payrollCheck = await requireManagePayroll(request);
    if (!payrollCheck.authorized) {
      return payrollCheck.response!;
    }
    const { user } = payrollCheck;
    const admin = getSupabaseAdmin();
    const providerId = await getProviderIdForUser(user.id, admin, { request });
    if (!providerId) {
      return handleApiError(new Error("Provider not found"), "NOT_FOUND", 404);
    }
    const gate = await assertPayrollEnabledForProvider(admin, providerId);
    if (gate.ok === false) {
      return handleApiError(new Error(gate.message), "FORBIDDEN", 403);
    }

    const payRunId = request.nextUrl.searchParams.get("pay_run_id")?.trim();
    if (!payRunId) {
      return handleApiError(new Error("pay_run_id is required"), "VALIDATION_ERROR", 400);
    }

    const { data: payRun } = await admin
      .from("provider_pay_runs")
      .select("id, provider_id, pay_period_end")
      .eq("id", payRunId)
      .eq("provider_id", providerId)
      .maybeSingle();
    if (!payRun) {
      return handleApiError(new Error("Pay run not found"), "NOT_FOUND", 404);
    }

    const items = await fetchAllPaged<{
      gross_pay?: number;
      tax_deduction?: number;
      uif_contribution?: number;
      net_pay?: number;
    }>(async (from, to) => {
      const { data, error } = await admin
        .from("provider_pay_run_items")
        .select("id, gross_pay, tax_deduction, uif_contribution, net_pay")
        .eq("pay_run_id", payRunId)
        .order("id", { ascending: true })
        .range(from, to);
      return { data, error };
    });

    let gross = 0;
    let paye = 0;
    let uif = 0;
    let net = 0;
    for (const row of items) {
      gross = addMoney(gross, Number((row as { gross_pay?: number }).gross_pay ?? 0));
      paye = addMoney(paye, Number((row as { tax_deduction?: number }).tax_deduction ?? 0));
      uif = addMoney(uif, Number((row as { uif_contribution?: number }).uif_contribution ?? 0));
      net = addMoney(net, Number((row as { net_pay?: number }).net_pay ?? 0));
    }

    const date = payRun.pay_period_end ?? "";
    const lines = [
      "account,debit,credit,memo",
      `Wages expense,${gross.toFixed(2)},0,Pay run ${date}`,
      `PAYE payable,0,${paye.toFixed(2)},Pay run ${date}`,
      `UIF payable,0,${uif.toFixed(2)},Pay run ${date}`,
      `Net wages payable,0,${net.toFixed(2)},Pay run ${date}`,
    ].join("\n");

    return new Response(`${lines}\n`, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="payroll-journal-${payRunId.slice(0, 8)}.csv"`,
      },
    });
  } catch (error) {
    return handleApiError(error, "Failed to export payroll journal");
  }
}
