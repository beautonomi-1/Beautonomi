import type { SupabaseClient } from "@supabase/supabase-js";
import { calculateStaffCommission } from "./commission-calculator";
import { getTipsByStaff, loadPaidPayRunTipWindows, posSaleTipsByStaff } from "./tips-helper";
import { sumStaffEarningsLines } from "./staff-earnings-from-lines";
import { resolvePayPeriodBounds, toPayPeriodDateString } from "./period-bounds";
import { getProviderPayrollCountry, getProviderPayrollTimezone } from "./provider-payroll-context";
import { resolveProviderMoneyLocale } from "@/lib/invoices/provider-money-locale";
import { assembleStaffPayRunGross, staffCommissionCalcFromResult } from "./assemble-staff-pay-run-gross";
import { applyStatutoryToPayRunItems } from "./apply-statutory";
import { loadStaffPayrollMetaBatch } from "./resolve-staff-payroll-meta";
import { resolvePayrollV2Enabled } from "./payroll-v2-gate";
import { chunkIds, fetchAllPaged } from "@/lib/provider-ops/postgrest-unbounded";

export interface PayRunItem {
  staffId: string;
  staffName: string;
  grossPay: number;
  commissionAmount: number;
  hourlyAmount: number;
  salaryAmount: number;
  tipsAmount: number;
  manualDeductions: number;
  taxDeduction: number;
  uifContribution: number;
  taxableIncome?: number;
  netPay: number;
  commissionClawback?: number;
  carryForwardIn?: number;
  carryForwardOut?: number;
}

export type PayPeriodType = "weekly" | "biweekly" | "semi_monthly" | "monthly" | "custom";

export type CalculatePayRunOptions = {
  forcePayrollV2?: boolean;
};

async function loadStaffCarryForwardBalances(
  admin: SupabaseClient,
  providerId: string,
  staffIds: string[],
  periodStart: string,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!staffIds.length) return out;

  const { data: priorRuns, error: priorErr } = await admin
    .from("provider_pay_runs")
    .select("id, pay_period_end")
    .eq("provider_id", providerId)
    .in("status", ["approved", "paid"])
    .lt("pay_period_end", periodStart)
    .order("pay_period_end", { ascending: false })
    .order("id", { ascending: false })
    .limit(20);
  if (priorErr) throw priorErr;

  const runIds = (priorRuns ?? []).map((r: { id: string }) => r.id);
  if (!runIds.length) return out;

  const items: { staff_id: string; carry_forward_out?: number; pay_run_id: string }[] = [];
  for (const staffSlice of chunkIds(staffIds, 80)) {
    for (const runSlice of chunkIds(runIds, 80)) {
      items.push(
        ...(await fetchAllPaged<{ staff_id: string; carry_forward_out?: number; pay_run_id: string }>(
          async (from, to) => {
            const { data, error } = await admin
              .from("provider_pay_run_items")
              .select("id, staff_id, carry_forward_out, pay_run_id")
              .in("staff_id", staffSlice)
              .in("pay_run_id", runSlice)
              .neq("carry_forward_out", 0)
              .order("id", { ascending: true })
              .range(from, to);
            return { data, error };
          },
        )),
      );
    }
  }

  const runOrder = new Map(runIds.map((id, i) => [id, i]));
  const best = new Map<string, { order: number; out: number }>();
  for (const row of items) {
    const sid = (row as { staff_id: string }).staff_id;
    const rid = (row as { pay_run_id: string }).pay_run_id;
    const order = runOrder.get(rid) ?? 999;
    const cfOut = Math.abs(Number((row as { carry_forward_out?: number }).carry_forward_out ?? 0));
    if (cfOut === 0) continue;
    const prev = best.get(sid);
    if (!prev || order < prev.order) {
      best.set(sid, { order, out: cfOut });
    }
  }
  for (const [sid, v] of best) {
    out.set(sid, -v.out);
  }
  return out;
}

async function earningsPeriodFullyOnPaycheck(
  admin: SupabaseClient,
  providerId: string,
  staffId: string,
  from: Date,
  to: Date,
): Promise<boolean> {
  const assigned = admin
    .from("staff_earnings_lines")
    .select("id")
    .eq("provider_id", providerId)
    .eq("staff_id", staffId)
    .gte("created_at", from.toISOString())
    .lte("created_at", to.toISOString());
  const { data: locked, error: lockedError } = await assigned
    .not("pay_run_id", "is", null)
    .limit(1)
    .maybeSingle();
  if (lockedError) throw lockedError;
  if (!locked) return false;
  const { data: open, error: openError } = await admin
    .from("staff_earnings_lines")
    .select("id")
    .eq("provider_id", providerId)
    .eq("staff_id", staffId)
    .gte("created_at", from.toISOString())
    .lte("created_at", to.toISOString())
    .is("pay_run_id", null)
    .limit(1)
    .maybeSingle();
  if (openError) throw openError;
  return !open;
}

export async function calculatePayRun(
  supabaseAdmin: SupabaseClient,
  providerId: string,
  periodStartInput: Date | string,
  periodEndInput: Date | string,
  periodType: PayPeriodType = "weekly",
  options?: CalculatePayRunOptions,
): Promise<PayRunItem[]> {
  const periodStart = toPayPeriodDateString(periodStartInput);
  const periodEnd = toPayPeriodDateString(periodEndInput);
  const timezone = await getProviderPayrollTimezone(supabaseAdmin, providerId);
  const payCurrency = (await resolveProviderMoneyLocale(supabaseAdmin, providerId)).currency;
  const { from: periodFrom, to: periodTo } = resolvePayPeriodBounds(
    periodStart,
    periodEnd,
    timezone,
  );

  const staffMembers = await fetchAllPaged<{
    id: string;
    user_id?: string | null;
    is_active?: boolean | null;
    commission_enabled?: boolean | null;
    tips_enabled?: boolean | null;
    hourly_rate?: number | null;
    salary?: number | null;
    employment_start_date?: string | null;
    employment_end_date?: string | null;
    users?: { full_name?: string } | null;
  }>(async (from, to) => {
    const { data, error } = await supabaseAdmin
      .from("provider_staff")
      .select(
        "id, user_id, commission_enabled, hourly_rate, salary, tips_enabled, employment_start_date, employment_end_date, is_active, users(full_name)",
      )
      .eq("provider_id", providerId)
      .is("deleted_at", null)
      .order("id", { ascending: true })
      .range(from, to);
    return { data: data as never, error };
  });

  if (!staffMembers?.length) return [];

  const staffIds = staffMembers.map((s: { id: string }) => s.id);

  const paidTipWindows = await loadPaidPayRunTipWindows(
    supabaseAdmin,
    providerId,
    periodStart,
    periodEnd,
    timezone,
  );
  const timeCards: { staff_id: string; total_hours?: number; date?: string }[] = [];
  for (const slice of chunkIds(staffIds)) {
    const page = await fetchAllPaged<{ staff_id: string; total_hours?: number; date?: string }>(async (from, to) => {
      const { data, error } = await supabaseAdmin
        .from("staff_time_cards")
        .select("id, staff_id, total_hours, date")
        .eq("provider_id", providerId)
        .in("staff_id", slice)
        .gte("date", periodStart)
        .lte("date", periodEnd)
        .not("total_hours", "is", null)
        .order("id", { ascending: true })
        .range(from, to);
      return { data, error };
    });
    timeCards.push(...page);
  }

  const hoursByStaff = new Map<string, number>();
  for (const tc of timeCards) {
    const s = (tc as { staff_id: string }).staff_id;
    const day = String(tc.date ?? "");
    const alreadyPaid = paidTipWindows.some(
      (window) => window.staffId === s && window.startYmd <= day && window.endYmd >= day,
    );
    if (alreadyPaid) continue;
    hoursByStaff.set(s, (hoursByStaff.get(s) || 0) + Number((tc as { total_hours?: number }).total_hours || 0));
  }

  const linesInPeriod = await fetchAllPaged<{ staff_id: string }>(async (from, to) => {
    const { data, error } = await supabaseAdmin
      .from("staff_earnings_lines")
      .select("id, staff_id")
      .eq("provider_id", providerId)
      .gte("created_at", periodFrom.toISOString())
      .lte("created_at", periodTo.toISOString())
      .is("pay_run_id", null)
      .order("id", { ascending: true })
      .range(from, to);
    return { data, error };
  });

  const staffWithActivity = new Set<string>(linesInPeriod.map((r) => r.staff_id));
  for (const [sid, h] of hoursByStaff) {
    if (h > 0) staffWithActivity.add(sid);
  }

  const eligibleStaff = staffMembers.filter((s: { id: string; is_active?: boolean | null }) => {
    if (s.is_active !== false) return true;
    return staffWithActivity.has(s.id);
  });

  const [tipsByStaff, posTipsByStaff] = await Promise.all([
    getTipsByStaff(supabaseAdmin, providerId, periodFrom, periodTo, null, paidTipWindows, payCurrency),
    posSaleTipsByStaff(supabaseAdmin, providerId, periodFrom, periodTo, null, paidTipWindows, payCurrency),
  ]);

  const [payrollV2Resolved, providerCountry] = await Promise.all([
    resolvePayrollV2Enabled(supabaseAdmin, providerId),
    getProviderPayrollCountry(supabaseAdmin, providerId),
  ]);
  const payrollV2 =
    options?.forcePayrollV2 !== undefined ? options.forcePayrollV2 : payrollV2Resolved;

  const eligibleIds = eligibleStaff.map((s: { id: string }) => s.id);
  const [payrollMetaByStaff, carryForwardByStaff] = await Promise.all([
    loadStaffPayrollMetaBatch(
      supabaseAdmin,
      providerId,
      eligibleIds,
      periodEnd,
      providerCountry,
    ),
    loadStaffCarryForwardBalances(supabaseAdmin, providerId, eligibleIds, periodStart),
  ]);

  const results: PayRunItem[] = [];
  const staffMeta = new Map<
    string,
    {
      jurisdictionCode: string;
      employmentType: "employee" | "contractor" | "apprentice";
      statutoryMode: "auto" | "manual" | "none";
      userId?: string | null;
    }
  >();

  for (const staff of eligibleStaff) {
    const meta = payrollMetaByStaff.get(staff.id);
    if (meta?.payPlan?.payModel === "booth_renter") {
      continue;
    }

    const productCalc = await calculateStaffCommission(
      supabaseAdmin,
      providerId,
      staff.id,
      periodFrom,
      periodTo,
      null,
      paidTipWindows
        .filter((window) => window.staffId === staff.id)
        .map((window) => ({ from: window.from, to: window.to })),
      payCurrency,
    );

    const linesSummary = await sumStaffEarningsLines(
      supabaseAdmin,
      staff.id,
      periodFrom,
      periodTo,
      {
        omitCommissionClawbackBookingIds: productCalc.refundsNettedBookingIds,
        keepServiceClawbacks: true,
        adjustedBookingIds: productCalc.serviceAdjustedBookingIds,
        unassignedOnly: true,
        currency: payCurrency,
      },
    );

    const unlockedHasPay =
      (linesSummary.commission ?? 0) !== 0 ||
      (linesSummary.tips ?? 0) !== 0 ||
      (linesSummary.adjustments ?? 0) !== 0 ||
      (linesSummary.cancellationFeeShare ?? 0) !== 0;
    const periodAlreadyPaid = !unlockedHasPay
      && await earningsPeriodFullyOnPaycheck(supabaseAdmin, providerId, staff.id, periodFrom, periodTo);
    const commissionCalc = periodAlreadyPaid
      ? {
          ...productCalc,
          totalCommission: 0,
          serviceCommission: 0,
          productCommission: 0,
          serviceOverrideCommission: 0,
          productOverrideCommission: 0,
          posServiceCommission: 0,
          posServiceOverrideCommission: 0,
          returnCommission: 0,
          returnBaseProductCommission: 0,
          returnBaseServiceCommission: 0,
        }
      : productCalc;

    const assembled = assembleStaffPayRunGross({
      staffId: staff.id,
      staffName: (staff.users as { full_name?: string } | null)?.full_name || "Unknown",
      commissionEnabled: (staff as { commission_enabled?: boolean | null }).commission_enabled !== false,
      tipsEnabled: (staff as { tips_enabled?: boolean | null }).tips_enabled !== false,
      hoursWorked: hoursByStaff.get(staff.id) || 0,
      hourlyRateFallback: Number(staff.hourly_rate ?? 0),
      salaryFallback: Number(staff.salary ?? 0),
      employmentStart: (staff as { employment_start_date?: string | null }).employment_start_date,
      employmentEnd: (staff as { employment_end_date?: string | null }).employment_end_date,
      periodStart,
      periodEnd,
      payPlan: meta?.payPlan ?? null,
      alreadyPaidSalaryDays: paidTipWindows
        .filter((window) => window.staffId === staff.id)
        .map((window) => ({ startYmd: window.startYmd, endYmd: window.endYmd })),
      productCalc: staffCommissionCalcFromResult(commissionCalc),
      linesSummary,
      tipsFromPeriod: periodAlreadyPaid ? 0 : tipsByStaff.get(staff.id) || 0,
      posSaleTips: posTipsByStaff.get(staff.id) || 0,
      carryForwardBalance: carryForwardByStaff.get(staff.id),
      currency: payCurrency,
    });

    const jurisdictionCode = (meta?.jurisdictionCode ?? providerCountry ?? "").trim();
    staffMeta.set(staff.id, {
      jurisdictionCode,
      employmentType: meta?.employmentType ?? "employee",
      statutoryMode:
        meta?.statutoryMode ??
        (jurisdictionCode ? "auto" : "manual"),
      userId: (staff as { user_id?: string | null }).user_id,
    });

    results.push({
      staffId: assembled.staffId,
      staffName: assembled.staffName,
      grossPay: assembled.grossPay,
      commissionAmount: assembled.commissionAmount,
      hourlyAmount: assembled.hourlyAmount,
      salaryAmount: assembled.salaryAmount,
      tipsAmount: assembled.tipsAmount,
      manualDeductions: assembled.manualDeductions,
      taxDeduction: assembled.taxDeduction,
      uifContribution: assembled.uifContribution,
      netPay: assembled.netPay,
      commissionClawback: assembled.commissionClawback,
      carryForwardIn: assembled.carryForwardIn,
      ...(assembled.carryForwardOut != null ? { carryForwardOut: assembled.carryForwardOut } : {}),
    });
  }

  if (payrollV2 && results.length > 0) {
    return applyStatutoryToPayRunItems(
      supabaseAdmin,
      providerId,
      periodEnd,
      periodType,
      results,
      staffMeta,
      payCurrency,
    );
  }

  return results;
}
