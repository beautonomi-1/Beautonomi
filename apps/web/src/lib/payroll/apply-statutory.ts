import { addMoney, roundCurrency } from "@beautonomi/utils";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  loadPublishedRuleSets,
  resolveJurisdictionStatutory,
} from "./jurisdictions/resolve-statutory";
import type { PayRunItem, PayPeriodType } from "./pay-run-engine";
import { computeNetPay } from "./net-pay";
import { periodsPerYearFromPeriodType } from "./periods-per-year";
import { zaTaxYearBounds } from "./jurisdictions/packs/za";
import { chunkIds, fetchAllPaged } from "@/lib/provider-ops/postgrest-unbounded";

function ageFromDob(dob: string | null | undefined, payDate: string): number | undefined {
  if (!dob) return undefined;
  const birth = new Date(dob);
  const pay = new Date(payDate);
  if (!Number.isFinite(birth.getTime()) || !Number.isFinite(pay.getTime())) return undefined;
  let age = pay.getFullYear() - birth.getFullYear();
  const m = pay.getMonth() - birth.getMonth();
  if (m < 0 || (m === 0 && pay.getDate() < birth.getDate())) age -= 1;
  return age;
}

async function loadYtdTaxableByStaff(
  admin: SupabaseClient,
  providerId: string,
  staffIds: string[],
  payDate: string,
  taxYearStart: string,
  currency?: string | null,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!staffIds.length) return out;

  const runs = await fetchAllPaged<{ id: string }>(async (from, to) => {
    const { data, error } = await admin
      .from("provider_pay_runs")
      .select("id")
      .eq("provider_id", providerId)
      .in("status", ["approved", "paid"])
      .gte("pay_period_end", taxYearStart)
      .lt("pay_period_end", payDate)
      .order("id", { ascending: true })
      .range(from, to);
    return { data, error };
  });

  const runIds = runs.map((r) => r.id);
  if (!runIds.length) return out;

  const rows: { staff_id: string; taxable_income?: number | null; gross_pay?: number }[] = [];
  for (const staffSlice of chunkIds(staffIds, 80)) {
    for (const runSlice of chunkIds(runIds, 80)) {
      rows.push(
        ...(await fetchAllPaged<{ staff_id: string; taxable_income?: number | null; gross_pay?: number }>(
          async (from, to) => {
            const { data, error } = await admin
              .from("provider_pay_run_items")
              .select("id, staff_id, taxable_income, gross_pay")
              .in("pay_run_id", runSlice)
              .in("staff_id", staffSlice)
              .order("id", { ascending: true })
              .range(from, to);
            return { data, error };
          },
        )),
      );
    }
  }

  for (const row of rows) {
    const sid = (row as { staff_id: string }).staff_id;
    const taxable =
      (row as { taxable_income?: number | null }).taxable_income != null
        ? Number((row as { taxable_income?: number }).taxable_income)
        : Math.max(0, Number((row as { gross_pay?: number }).gross_pay ?? 0));
    out.set(sid, addMoney(out.get(sid) ?? 0, taxable, currency ?? undefined));
  }
  return out;
}

export async function applyStatutoryToPayRunItems(
  admin: SupabaseClient,
  providerId: string,
  payDate: string,
  periodType: PayPeriodType,
  items: PayRunItem[],
  staffMeta: Map<
    string,
    {
      jurisdictionCode: string;
      employmentType: "employee" | "contractor" | "apprentice";
      statutoryMode: "auto" | "manual" | "none";
      userId?: string | null;
    }
  >,
  currency?: string | null,
): Promise<PayRunItem[]> {
  const jurisdictionCodes = [...new Set([...staffMeta.values()].map((m) => m.jurisdictionCode))];
  const rulesByJurisdiction = new Map<string, Awaited<ReturnType<typeof loadPublishedRuleSets>>>();
  for (const code of jurisdictionCodes) {
    if (!code) continue;
    rulesByJurisdiction.set(code, await loadPublishedRuleSets(admin, code, payDate));
  }

  const staffIds = items.map((i) => i.staffId);
  const taxYear = zaTaxYearBounds(payDate);
  const ytdByStaff = await loadYtdTaxableByStaff(
    admin,
    providerId,
    staffIds,
    payDate,
    taxYear.start,
    currency,
  );

  const userIds = [...staffMeta.values()]
    .map((m) => m.userId)
    .filter((id): id is string => Boolean(id));
  const dobByUser = new Map<string, string>();
  if (userIds.length) {
    const { data: users } = await admin.from("users").select("id, date_of_birth").in("id", userIds);
    for (const u of users ?? []) {
      const row = u as { id: string; date_of_birth?: string | null };
      if (row.date_of_birth) dobByUser.set(row.id, row.date_of_birth);
    }
  }

  const periodOverride = periodsPerYearFromPeriodType(periodType);

  return items.map((item) => {
    const meta = staffMeta.get(item.staffId);
    if (!meta?.jurisdictionCode || meta.statutoryMode === "none") return item;

    const rules = rulesByJurisdiction.get(meta.jurisdictionCode) ?? [];
    // Age rebates apply by age on the last day of the year of assessment.
    const ageYears = meta.userId ? ageFromDob(dobByUser.get(meta.userId), taxYear.end) : undefined;
    const ytdTaxable = ytdByStaff.get(item.staffId) ?? 0;

    const statutory = resolveJurisdictionStatutory(
      {
        jurisdictionCode: meta.jurisdictionCode,
        payDate,
        periodGross: item.grossPay,
        ytdTaxable,
        employmentType: meta.employmentType,
        statutoryMode: meta.statutoryMode,
        ageYears,
        periodsPerYearOverride: periodOverride,
      },
      rules,
    );

    if (statutory.mode === "manual") {
      return item;
    }

    let tax = 0;
    let uif = 0;
    let taxableIncome: number | undefined;
    for (const line of statutory.lines) {
      if (line.code.startsWith("paye")) tax = addMoney(tax, line.amount, currency ?? undefined);
      if (line.code.startsWith("uif")) uif = addMoney(uif, line.amount, currency ?? undefined);
      if (line.code === "taxable_income") taxableIncome = roundCurrency(line.amount, currency ?? undefined);
    }
    if (taxableIncome == null) {
      taxableIncome = Math.max(0, item.grossPay);
    }

    const net = computeNetPay({
      grossPay: item.grossPay,
      manualDeductions: item.manualDeductions,
      taxDeduction: tax,
      uifContribution: uif,
      carryForwardBalance:
        item.carryForwardIn != null && item.carryForwardIn > 0
          ? -item.carryForwardIn
          : undefined,
      currency: currency ?? undefined,
    });

    return {
      ...item,
      taxDeduction: roundCurrency(tax, currency ?? undefined),
      uifContribution: roundCurrency(uif, currency ?? undefined),
      taxableIncome,
      netPay: net.netPay,
      carryForwardOut:
        net.nextCarryForward !== 0 ? Math.abs(net.nextCarryForward) : 0,
    };
  });
}
