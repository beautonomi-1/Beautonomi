import { NextRequest } from "next/server";
import {
  requireRoleInApi,
  getProviderIdForUser,
  notFoundResponse,
  successResponse,
  handleApiError,
} from "@/lib/supabase/api-helpers";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { isProviderOwner, hasPermission } from "@/lib/auth/permissions";
import {
  sumStaffEarningsLines,
  liveEarningsTotals,
  summarizeStaffEarningsLines,
  splitStaffEarningsLinesBySettlement,
  describeEarningsAdjustment,
  isAdjustmentLine,
  applyTillTips,
  displayStaffEarnings,
  liveEarningsFromPayRun,
  type StaffEarningsLineLite,
  type PayRunPeriod,
} from "@/lib/payroll/staff-earnings-from-lines";
import { getProviderPayrollTimezone } from "@/lib/payroll/provider-payroll-context";
import { resolveProviderMoneyLocale } from "@/lib/invoices/provider-money-locale";
import { salonEarningsWindows } from "@/lib/payroll/period-bounds";
import { payrollDisabledMessage } from "@/lib/payroll/payroll-access";
import { calculateStaffCommission } from "@/lib/payroll/commission-calculator";
import { assembleStaffPayRunGross, staffCommissionCalcFromResult } from "@/lib/payroll/assemble-staff-pay-run-gross";
import { loadStaffPayrollMetaBatch } from "@/lib/payroll/resolve-staff-payroll-meta";
import { getTipsByStaff, loadPaidPayRunTipWindows, posSaleTipsByStaff } from "@/lib/payroll/tips-helper";
import { chunkIds, fetchAllPaged } from "@/lib/provider-ops/postgrest-unbounded";
const SETTLEMENT_LOOKBACK_DAYS = 120;

/**
 * GET /api/provider/pay-runs/my-earnings
 * Staff: pay stubs + live commission/tips from staff_earnings_lines, plus a
 * pending / approved / paid split (by pay-run period) and recent adjustments
 * with a human-readable reason (reversal, reassignment, refund clawback…).
 *
 * Scope: always the caller's own provider_staff row — never another member's lines.
 */
export async function GET(request: NextRequest) {
  try {
    const { user } = await requireRoleInApi(["provider_owner", "provider_staff", "superadmin"], request);

    const supabaseAdmin = getSupabaseAdmin();
    const providerId = await getProviderIdForUser(user.id, supabaseAdmin, { request });
    if (!providerId) return notFoundResponse("Provider not found");
    const payrollBlocked = await payrollDisabledMessage(supabaseAdmin, providerId);
    if (payrollBlocked) {
      return handleApiError(new Error(payrollBlocked), "PAYROLL_UNAVAILABLE", 403);
    }

    const owner = await isProviderOwner(user.id, request);
    if (!owner) {
      const allowed = await hasPermission(user.id, "view_own_earnings", undefined, request);
      if (!allowed) {
        return successResponse({ pay_stubs: [], live: null, settlement: null, adjustments: [] });
      }
    }

    const { data: staffRows } = await supabaseAdmin
      .from("provider_staff")
      .select("id, is_active, deleted_at, tips_enabled, commission_enabled")
      .eq("user_id", user.id)
      .eq("provider_id", providerId)
      .order("created_at", { ascending: false });
    const rows = (staffRows ?? []) as Array<{
      id: string;
      is_active?: boolean | null;
      deleted_at?: string | null;
      tips_enabled?: boolean | null;
      commission_enabled?: boolean | null;
    }>;
    const staff =
      rows.find((row) => row.is_active !== false && !row.deleted_at) ??
      rows.find((row) => !row.deleted_at) ??
      rows[0];

    if (!staff) {
      return successResponse({ pay_stubs: [], live: null, settlement: null, adjustments: [] });
    }

    const now = new Date();
    const payrollTimezone = await getProviderPayrollTimezone(supabaseAdmin, providerId);
    const payCurrency = (await resolveProviderMoneyLocale(supabaseAdmin, providerId)).currency;
    const { todayYmd, lookbackYmd, lookbackFrom, periods } = salonEarningsWindows(
      now,
      payrollTimezone,
      SETTLEMENT_LOOKBACK_DAYS,
    );

    const payrollMeta = await loadStaffPayrollMetaBatch(
      supabaseAdmin,
      providerId,
      [staff.id],
      todayYmd,
      null,
    );
    const payPlan = payrollMeta.get(staff.id)?.payPlan ?? null;
    const live: Record<string, Awaited<ReturnType<typeof sumStaffEarningsLines>>> = {};
    for (const [key, range] of Object.entries(periods)) {
      const paidTipWindows = await loadPaidPayRunTipWindows(
        supabaseAdmin,
        providerId,
        range.startYmd,
        range.endYmd,
        payrollTimezone,
      );
      const staffPaidWindows = paidTipWindows.filter((window) => window.staffId === staff.id);
      const calculated = await calculateStaffCommission(
        supabaseAdmin,
        providerId,
        staff.id,
        range.from,
        range.to,
        null,
        staffPaidWindows,
        payCurrency,
      );
      const lines = await sumStaffEarningsLines(
        supabaseAdmin,
        staff.id,
        range.from,
        range.to,
        {
          omitCommissionClawbackBookingIds: calculated?.refundsNettedBookingIds,
          keepServiceClawbacks: true,
          adjustedBookingIds: calculated?.serviceAdjustedBookingIds,
          currency: payCurrency,
        },
      );
      const recordedTipAdjustment = lines.adjustment_breakdown?.tips ?? 0;
      const paidTips =
        lines.tips === 0 && recordedTipAdjustment === 0
          ? await getTipsByStaff(
              supabaseAdmin,
              providerId,
              range.from,
              range.to,
              null,
              staffPaidWindows,
              payCurrency,
            )
              .then((tips) => tips.get(staff.id) ?? 0)
          : null;
      const tillTips = await posSaleTipsByStaff(
        supabaseAdmin,
        providerId,
        range.from,
        range.to,
        null,
        staffPaidWindows,
        payCurrency,
      ).then((tips) => tips.get(staff.id) ?? 0);
      if (calculated) {
        const assembled = assembleStaffPayRunGross({
          staffId: staff.id,
          staffName: "Staff",
          commissionEnabled: staff.commission_enabled !== false,
          tipsEnabled: staff.tips_enabled !== false,
          hoursWorked: 0,
          hourlyRateFallback: 0,
          salaryFallback: 0,
          periodStart: range.startYmd,
          periodEnd: range.endYmd,
          payPlan,
          productCalc: staffCommissionCalcFromResult(calculated),
          linesSummary: lines,
          tipsFromPeriod: paidTips ?? 0,
          posSaleTips: tillTips,
          ignoreBasePay: true,
          currency: payCurrency,
        });
        live[key] = liveEarningsFromPayRun({
          commissionAmount: assembled.commissionAmount,
          tipsAmount: assembled.tipsAmount,
          commissionAdjustments: assembled.includedAdjustments,
        });
      } else {
        live[key] = displayStaffEarnings(
          applyTillTips(liveEarningsTotals(lines, null, paidTips), tillTips, staff.tips_enabled !== false),
        );
      }
    }

    // Lines in the lookback window → pending / approved / paid split + adjustments.
    const recentLines = await fetchAllPaged<StaffEarningsLineLite>(async (from, to) => {
      const { data, error } = await supabaseAdmin
        .from("staff_earnings_lines")
        .select("id, kind, amount, created_at, reason, metadata, booking_id, rate_source, pay_run_id")
        .eq("staff_id", staff.id)
        .eq("provider_id", providerId)
        .gte("created_at", lookbackFrom.toISOString())
        .order("id", { ascending: true })
        .range(from, to);
      return { data, error };
    });

    const { data: items, error: itemsError } = await supabaseAdmin
      .from("provider_pay_run_items")
      .select("id, pay_run_id, gross_pay, commission_amount, hourly_amount, salary_amount, tips_amount, manual_deductions, tax_deduction, uif_contribution, taxable_income, commission_clawback, carry_forward_in, carry_forward_out, net_pay, notes")
      .eq("staff_id", staff.id)
      .order("created_at", { ascending: false })
      .order("id", { ascending: true })
      .limit(50);
    if (itemsError) throw itemsError;

    const payRunIds = [...new Set((items || []).map((i: { pay_run_id: string }) => i.pay_run_id).filter(Boolean))];
    const payRunMap = new Map<string, Record<string, unknown>>();
    if (payRunIds.length > 0) {
      const { data: payRuns, error: payRunsError } = await supabaseAdmin
        .from("provider_pay_runs")
        .select("id, pay_period_start, pay_period_end, status, created_at, approved_at, paid_at, payment_reference")
        .eq("provider_id", providerId)
        .in("id", payRunIds);
      if (payRunsError) throw payRunsError;
      for (const pr of payRuns || []) {
        payRunMap.set((pr as { id: string }).id, pr as Record<string, unknown>);
      }
    }

    const overlappingRuns = await fetchAllPaged<{
      id: string;
      pay_period_start: string;
      pay_period_end: string;
      status: string;
      approved_at?: string | null;
    }>(async (from, to) => {
      const { data, error } = await supabaseAdmin
        .from("provider_pay_runs")
        .select("id, pay_period_start, pay_period_end, status, approved_at")
        .eq("provider_id", providerId)
        .in("status", ["approved", "paid"])
        .lte("pay_period_start", todayYmd)
        .gte("pay_period_end", lookbackYmd)
        .order("id", { ascending: true })
        .range(from, to);
      return { data, error };
    });
    const runsForStaff = new Set<string>();
    for (const slice of chunkIds(overlappingRuns.map((run) => run.id))) {
      const rows = await fetchAllPaged<{ pay_run_id: string }>(async (from, to) => {
        const { data, error } = await supabaseAdmin
          .from("provider_pay_run_items")
          .select("id, pay_run_id")
          .eq("staff_id", staff.id)
          .in("pay_run_id", slice)
          .order("id", { ascending: true })
          .range(from, to);
        return { data, error };
      });
      for (const row of rows) runsForStaff.add(row.pay_run_id);
    }
    const payRunPeriods: PayRunPeriod[] = overlappingRuns
      .filter((run) => runsForStaff.has(run.id))
      .map((run) => ({
        id: run.id,
        status: run.status,
        pay_period_start: run.pay_period_start,
        pay_period_end: run.pay_period_end,
        approved_at: run.approved_at ?? null,
      }));
    const loadedRunIds = new Set(payRunPeriods.map((run) => run.id));
    const attachedIds = [
      ...new Set(
        recentLines
          .map((line) => line.pay_run_id)
          .filter((id): id is string => Boolean(id) && !loadedRunIds.has(id)),
      ),
    ];
    for (const slice of chunkIds(attachedIds)) {
      const { data: attachedRuns, error: attachedError } = await supabaseAdmin
        .from("provider_pay_runs")
        .select("id, pay_period_start, pay_period_end, status, approved_at")
        .eq("provider_id", providerId)
        .in("id", slice);
      if (attachedError) throw attachedError;
      for (const run of attachedRuns || []) {
        const row = run as {
          id: string;
          status: string;
          pay_period_start: string;
          pay_period_end: string;
          approved_at?: string | null;
        };
        payRunPeriods.push({
          id: row.id,
          status: row.status,
          pay_period_start: row.pay_period_start,
          pay_period_end: row.pay_period_end,
          approved_at: row.approved_at ?? null,
        });
      }
    }

    const settlement = {
      ...splitStaffEarningsLinesBySettlement(recentLines, payRunPeriods, payrollTimezone, payCurrency),
      lookback_days: SETTLEMENT_LOOKBACK_DAYS,
      all: summarizeStaffEarningsLines(recentLines),
    };

    const adjustments = recentLines
      .filter(isAdjustmentLine)
      .sort((a, b) => new Date(b.created_at ?? 0).getTime() - new Date(a.created_at ?? 0).getTime())
      .slice(0, 50)
      .map((line) => ({
        id: line.id,
        kind: line.kind,
        amount: Number(line.amount ?? 0),
        created_at: line.created_at,
        booking_id: line.booking_id ?? null,
        reason: describeEarningsAdjustment(line),
      }));

    const payStubs = (items || [])
      .map((i: Record<string, unknown>) => {
        const pr = payRunMap.get(i.pay_run_id as string);
        if (!pr) return null;
        return {
          item_id: i.id,
          pay_run_id: pr.id,
          pay_period_start: pr.pay_period_start,
          pay_period_end: pr.pay_period_end,
          status: pr.status,
          created_at: pr.created_at,
          paid_at: pr.paid_at ?? null,
          payment_reference: pr.payment_reference ?? null,
          gross_pay: i.gross_pay,
          commission_amount: i.commission_amount,
          hourly_amount: i.hourly_amount,
          salary_amount: i.salary_amount,
          tips_amount: i.tips_amount,
          manual_deductions: i.manual_deductions,
          tax_deduction: i.tax_deduction,
          uif_contribution: i.uif_contribution,
          net_pay: i.net_pay,
          notes: i.notes,
          commission_clawback: i.commission_clawback,
          carry_forward_in: i.carry_forward_in,
          carry_forward_out: i.carry_forward_out,
        };
      })
      .filter(Boolean)
      .sort(
        (a: any, b: any) =>
          new Date(b.pay_period_end).getTime() - new Date(a.pay_period_end).getTime(),
      )
      .slice(0, 24);

    return successResponse({ pay_stubs: payStubs, live, settlement, adjustments });
  } catch (error) {
    return handleApiError(error, "Failed to load my earnings");
  }
}
