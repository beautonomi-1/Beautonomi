import { addMoney } from "@beautonomi/utils";
import { resolveProviderMoneyLocale } from "@/lib/invoices/provider-money-locale";
import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllLedgerPagesWithMeta } from "@/lib/reports/fetch-all-ledger-pages";
import { chunkIds, fetchAllPaged } from "@/lib/provider-ops/postgrest-unbounded";
import { dashboardBookingLocationOrFilter } from "@/lib/server/provider/dashboard-booking-location-filter";
import { posSaleTipInPeriod, pooledShare } from "./commission-calculator";
import { resolvePayPeriodBounds } from "./period-bounds";

export type TipLedgerRow = {
  booking_id?: string | null;
  transaction_type?: string | null;
  amount?: number | string | null;
  net?: number | string | null;
  refund_component?: string | null;
  created_at?: string | null;
};

export type TipAllocationShare = {
  booking_id: string;
  staff_id: string;
  amount: number;
};

/**
 * A tip counts on the day it is paid, split the way the appointment allocated it.
 * Only a tip refund comes off. A service or fee refund does not.
 */
export function tipsByStaffFromLedger(
  rows: readonly TipLedgerRow[],
  allocations: readonly TipAllocationShare[],
  alreadyPaid?: readonly PaidTipWindow[],
  currency?: string | null,
): Map<string, number> {
  const sharesByBooking = new Map<string, Array<{ staffId: string; amount: number }>>();
  for (const share of allocations) {
    if (!share.booking_id || !share.staff_id || !(share.amount > 0)) continue;
    const list = sharesByBooking.get(share.booking_id) ?? [];
    list.push({ staffId: share.staff_id, amount: share.amount });
    sharesByBooking.set(share.booking_id, list);
  }

  const attributed: Array<{ staff_id: string; amount: number }> = [];
  for (const row of rows) {
    const bookingId = row.booking_id?.trim() ?? "";
    const shares = bookingId ? sharesByBooking.get(bookingId) : undefined;
    if (!shares || shares.length === 0) continue;
    const shareTotal = shares.reduce((sum, share) => addMoney(sum, share.amount, currency ?? undefined), 0);
    if (shareTotal <= 0) continue;

    let signed = 0;
    if (row.transaction_type === "tip") {
      signed = Math.max(0, Number(row.net ?? row.amount) || 0);
    } else if (row.transaction_type === "refund" && row.refund_component === "tip") {
      signed = -Math.abs(Number(row.net ?? row.amount) || 0);
    }
    if (signed === 0) continue;

    const staffIds = [...new Set(shares.map((share) => share.staffId))];
    for (const staffId of staffIds) {
      const portion = pooledShare({
        amount: Math.abs(signed),
        parts: shares.map((share) => ({ id: share.staffId, weight: share.amount })),
        id: staffId,
        currency,
      });
      if (portion === 0) continue;
      const paidAlready = alreadyPaid?.some(
        (window) =>
          window.staffId === staffId && saleInstantInWindow(row.created_at, window.from, window.to),
      );
      if (paidAlready) continue;
      attributed.push({ staff_id: staffId, amount: signed < 0 ? -portion : portion });
    }
  }

  const result = new Map<string, number>();
  for (const a of attributed) {
    const amt = a.amount;
    if (!a.staff_id || amt === 0) continue;
    result.set(a.staff_id, addMoney(result.get(a.staff_id) || 0, amt, currency ?? undefined));
  }
  return result;
}

/**
 * Tips received in the pay period. The date is the payment, not the appointment.
 */
export async function getTipsByStaff(
  supabaseAdmin: SupabaseClient,
  providerId: string,
  periodStart: Date,
  periodEnd: Date,
  locationId?: string | null,
  alreadyPaid?: readonly PaidTipWindow[],
  currency?: string | null,
): Promise<Map<string, number>> {
  const moneyCurrency =
    currency ?? (await resolveProviderMoneyLocale(supabaseAdmin, providerId)).currency;
  const empty = new Map<string, number>();
  const query = supabaseAdmin
    .from("finance_transactions")
    .select("id, booking_id, transaction_type, amount, net, refund_component, created_at")
    .eq("provider_id", providerId)
    .in("transaction_type", ["tip", "refund"])
    .gte("created_at", periodStart.toISOString())
    .lte("created_at", periodEnd.toISOString())
    .order("created_at", { ascending: true })
    .order("id", { ascending: true });
  const loaded = await fetchAllLedgerPagesWithMeta<TipLedgerRow>(
    query as unknown as Parameters<typeof fetchAllLedgerPagesWithMeta>[0],
  );
  if (loaded.truncated) {
    throw new Error("Tip ledger is larger than the payroll read can include");
  }
  let rows = loaded.rows;

  let bookingIds = [
    ...new Set(rows.map((row) => row.booking_id?.trim() ?? "").filter(Boolean)),
  ];
  if (bookingIds.length === 0) return empty;

  if (locationId) {
    const allowed = new Set<string>();
    for (const slice of chunkIds(bookingIds)) {
      const { data: bookings, error } = await supabaseAdmin
        .from("bookings")
        .select("id")
        .eq("provider_id", providerId)
        .or(dashboardBookingLocationOrFilter(locationId))
        .in("id", slice);
      if (error) throw error;
      for (const row of bookings ?? []) allowed.add((row as { id: string }).id);
    }
    rows = rows.filter((row) => row.booking_id && allowed.has(row.booking_id));
    bookingIds = bookingIds.filter((id) => allowed.has(id));
    if (bookingIds.length === 0) return empty;
  }

  const allocations: TipAllocationShare[] = [];
  for (const slice of chunkIds(bookingIds)) {
    const data = await fetchAllPaged<{
      booking_id?: string;
      staff_id?: string;
      amount?: number | string | null;
    }>(async (from, to) => {
      const { data: rows, error } = await supabaseAdmin
        .from("booking_tip_allocations")
        .select("id, booking_id, staff_id, amount")
        .in("booking_id", slice)
        .order("id", { ascending: true })
        .range(from, to);
      return { data: rows, error };
    });
    for (const row of data) {
      const allocation = row as { booking_id?: string; staff_id?: string; amount?: number | string | null };
      if (!allocation.booking_id || !allocation.staff_id) continue;
      allocations.push({
        booking_id: allocation.booking_id,
        staff_id: allocation.staff_id,
        amount: Number(allocation.amount) || 0,
      });
    }
  }

  return tipsByStaffFromLedger(rows, allocations, alreadyPaid, moneyCurrency);
}

export type PaidTipWindow = {
  staffId: string;
  from: Date;
  to: Date;
  startYmd: string;
  endYmd: string;
};

function saleInstantInWindow(value: string | null | undefined, from: Date, to: Date): boolean {
  if (!value) return false;
  const time = new Date(value).getTime();
  return Number.isFinite(time) && time >= from.getTime() && time <= to.getTime();
}

/** Approved and paid paychecks that overlap this period, per person. */
export async function loadPaidPayRunTipWindows(
  admin: SupabaseClient,
  providerId: string,
  periodStartYmd: string,
  periodEndYmd: string,
  timezone: string,
): Promise<PaidTipWindow[]> {
  const runs = await fetchAllPaged<{ id: string; pay_period_start: string; pay_period_end: string }>(
    async (from, to) => {
      const { data, error } = await admin
        .from("provider_pay_runs")
        .select("id, pay_period_start, pay_period_end")
        .eq("provider_id", providerId)
        .in("status", ["approved", "paid"])
        .lte("pay_period_start", periodEndYmd)
        .gte("pay_period_end", periodStartYmd)
        .order("id", { ascending: true })
        .range(from, to);
      return { data, error };
    },
  );
  const windows: PaidTipWindow[] = [];
  for (const run of runs) {
    const bounds = resolvePayPeriodBounds(run.pay_period_start, run.pay_period_end, timezone);
    const items = await fetchAllPaged<{ staff_id: string }>(async (from, to) => {
      const { data, error } = await admin
        .from("provider_pay_run_items")
        .select("id, staff_id")
        .eq("pay_run_id", run.id)
        .order("id", { ascending: true })
        .range(from, to);
      return { data, error };
    });
    for (const item of items) {
      if (!item.staff_id) continue;
      windows.push({
        staffId: item.staff_id,
        from: bounds.from,
        to: bounds.to,
        startYmd: run.pay_period_start,
        endYmd: run.pay_period_end,
      });
    }
  }
  return windows;
}

/** Tips typed on a till sale. Separate from appointment tips, so both can be paid in the same week. */
export async function posSaleTipsByStaff(
  supabaseAdmin: SupabaseClient,
  providerId: string,
  periodStart: Date,
  periodEnd: Date,
  locationId?: string | null,
  alreadyPaid?: readonly PaidTipWindow[],
  currency?: string | null,
): Promise<Map<string, number>> {
  const moneyCurrency =
    currency ?? (await resolveProviderMoneyLocale(supabaseAdmin, providerId)).currency;
  const saleSelect = "id, staff_id, payment_status, notes, sale_date, updated_at";
  const loadSales = (mode: "paid" | "returned") =>
    fetchAllPaged<Record<string, unknown>>(async (from, to) => {
      let query = supabaseAdmin
        .from("sales")
        .select(saleSelect)
        .eq("provider_id", providerId)
        .order("id", { ascending: true });
      if (mode === "paid") {
        query = query
          .gte("sale_date", periodStart.toISOString())
          .lte("sale_date", periodEnd.toISOString())
          .in("payment_status", ["completed", "refunded"]);
      } else {
        query = query
          .eq("payment_status", "refunded")
          .gte("updated_at", periodStart.toISOString())
          .lte("updated_at", periodEnd.toISOString())
          .lt("sale_date", periodStart.toISOString());
      }
      if (locationId) query = query.eq("location_id", locationId);
      const { data, error } = await query.range(from, to);
      return { data, error };
    });
  const [paidSales, returnedSales] = await Promise.all([loadSales("paid"), loadSales("returned")]);
  const sales = [...paidSales, ...returnedSales].filter(
    (sale, index, list) =>
      list.findIndex((row) => (row as { id: string }).id === (sale as { id: string }).id) === index,
  );
  const result = new Map<string, number>();
  for (const sale of sales) {
    const row = sale as {
      staff_id?: string | null;
      payment_status?: string | null;
      notes?: string | null;
      sale_date?: string | null;
      updated_at?: string | null;
    };
    if (!row.staff_id) continue;
    const amount = posSaleTipInPeriod({
      notes: row.notes,
      paymentStatus: row.payment_status,
      saleDate: row.sale_date,
      updatedAt: row.updated_at,
      periodFrom: periodStart,
      periodTo: periodEnd,
    });
    if (amount === 0) continue;
    if (
      amount > 0 &&
      alreadyPaid?.some(
        (window) => window.staffId === row.staff_id && saleInstantInWindow(row.sale_date, window.from, window.to),
      )
    ) {
      continue;
    }
    if (
      amount < 0 &&
      alreadyPaid?.some(
        (window) => window.staffId === row.staff_id && saleInstantInWindow(row.updated_at, window.from, window.to),
      )
    ) {
      continue;
    }
    result.set(row.staff_id, addMoney(result.get(row.staff_id) || 0, amount, moneyCurrency));
  }
  return result;
}
