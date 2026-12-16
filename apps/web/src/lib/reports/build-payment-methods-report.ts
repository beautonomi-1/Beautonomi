/**
 * Provider "payment methods" report: settlement-window aggregates from payment_transactions,
 * plus booking_payments (till / manual) and split-safe wallet portions from bookings — aligned
 * with payment summary dedupe rules (see payments/summary route).
 */
import type { SupabaseClient } from "@supabase/supabase-js";

import { subtractMoney, addMoney, manualCardReportLabel, sumMoney, multiplyMoney } from "@beautonomi/utils";
import { normalizeRecordedPaymentMethod } from "@/lib/reports/recorded-takings";
import { fetchAllPaged } from "@/lib/provider-ops/postgrest-unbounded";
import { bookingMatchesDashboardLocation, dashboardBookingLocationOrFilter } from "@/lib/server/provider/dashboard-booking-location-filter";

const ID_CHUNK = 150;

export function isGatewayCardCaptureProvider(provider: string | null | undefined): boolean {
  const p = (provider || "").toLowerCase();
  return (
    p === "paystack" ||
    p === "paystack_terminal" ||
    p === "paystack_virtual_terminal" ||
    p === "yoco" ||
    p === "paycloud" ||
    p === "stripe" ||
    p === "flutterwave" ||
    p === "card"
  );
}

function isInternalWalletGiftSettlementProvider(provider: string | null | undefined): boolean {
  const p = (provider || "").toLowerCase();
  return p === "wallet" || p === "gift_card" || p === "wallet_and_gift_card";
}

export function normalizePtProviderKey(provider: string | null | undefined): string {
  const p = (provider || "unknown").trim().toLowerCase();
  return p || "unknown";
}

export function humanizePaymentMethodKey(key: string): string {
  const k = key.toLowerCase();
  const map: Record<string, string> = {
    paystack: "Paystack",
    paystack_terminal: "Paystack Terminal",
    paystack_virtual_terminal: "Paystack Terminal",
    yoco: "Yoco",
    paycloud: "Beautonomi card machine",
    stripe: "Stripe",
    flutterwave: "Flutterwave",
    card: manualCardReportLabel(),
    wallet: "Wallet credit",
    gift_card: "Gift card",
    wallet_and_gift_card: "Wallet & gift card",
    cash: "Cash",
    bank_transfer: "Bank transfer",
    payfast: "PayFast",
    unknown: "Unknown",
    other: "Other",
  };
  if (map[k]) return map[k];
  if (!key) return "Unknown";
  return key.charAt(0).toUpperCase() + key.slice(1).replace(/_/g, " ");
}

type BookingScopeRow = {
  id: string;
  location_id?: string | null;
  location_type?: string | null;
  booking_source?: string | null;
};

async function fetchBookingsForProvider(
  supabase: SupabaseClient,
  providerId: string,
  bookingIds: string[],
  locationId?: string | null,
): Promise<Map<string, BookingScopeRow>> {
  const map = new Map<string, BookingScopeRow>();
  const ids = [...new Set(bookingIds)].filter(Boolean);
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const slice = ids.slice(i, i + ID_CHUNK);
    const { data, error } = await supabase
      .from("bookings")
      .select("id, location_id, location_type, booking_source")
      .eq("provider_id", providerId)
      .in("id", slice);
    if (error) throw error;
    for (const row of (data ?? []) as BookingScopeRow[]) {
      if (!bookingMatchesDashboardLocation(locationId, row)) continue;
      map.set(row.id, row);
    }
  }
  return map;
}

async function fetchPaymentTransactionsForBookings(
  supabase: SupabaseClient,
  bookingIds: string[],
  status: "success" | "failed",
): Promise<Array<{ booking_id: string | null; provider: string; amount: number }>> {
  const out: Array<{ booking_id: string | null; provider: string; amount: number }> = [];
  const ids = [...new Set(bookingIds)].filter(Boolean);
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const slice = ids.slice(i, i + ID_CHUNK);
    const { data, error } = await supabase
      .from("payment_transactions")
      .select("booking_id, provider, amount")
      .in("booking_id", slice)
      .eq("status", status);
    if (error) throw error;
    for (const row of (data ?? []) as Array<{ booking_id: string | null; provider: string; amount?: number }>) {
      out.push({
        booking_id: row.booking_id,
        provider: row.provider,
        amount: Number(row.amount ?? 0),
      });
    }
  }
  return out;
}

type MutableBucket = {
  methodKey: string;
  ptCount: number;
  ptAmount: number;
  bpCount: number;
  bpAmount: number;
  walletAdjCount: number;
  walletAdjAmount: number;
};

export type PaymentMethodsMethodRow = {
  method: string;
  label: string;
  totalCount: number;
  totalAmount: number;
  paymentTransactionCount: number;
  paymentTransactionAmount: number;
  bookingPaymentCount: number;
  bookingPaymentAmount: number;
  walletBookingAdjustmentCount: number;
  walletBookingAdjustmentAmount: number;
  averageAmount: number;
  percentage: number;
};

export type ProviderPaymentMethodsReportResult = {
  timezone: string;
  fromYmd: string;
  toYmd: string;
  reportBasis: string;
  /** Sum of line-item counts (PT rows + BP rows + conditional wallet booking increments). */
  totalLineItems: number;
  totalAmount: number;
  methods: PaymentMethodsMethodRow[];
  diagnostics: {
    failedCaptureAttemptsInRange: number;
    failedCaptureAttemptsAttributed: number;
  };
};

export async function buildProviderPaymentMethodsReport(
  supabase: SupabaseClient,
  params: {
    providerId: string;
    providerTenantId: string | null;
    locationId?: string | null;
    rangeStartIso: string;
    rangeEndIso: string;
    timezone: string;
    fromYmd: string;
    toYmd: string;
  },
): Promise<ProviderPaymentMethodsReportResult> {
  const { providerId, providerTenantId, locationId, rangeStartIso, rangeEndIso, timezone, fromYmd, toYmd } =
    params;

  const bucketMap = new Map<string, MutableBucket>();

  const getBucket = (methodKey: string): MutableBucket => {
    let b = bucketMap.get(methodKey);
    if (!b) {
      b = {
        methodKey,
        ptCount: 0,
        ptAmount: 0,
        bpCount: 0,
        bpAmount: 0,
        walletAdjCount: 0,
        walletAdjAmount: 0,
      };
      bucketMap.set(methodKey, b);
    }
    return b;
  };

  /** ---------- Successful payment_transactions in settlement window ---------- */
  const scopedPtBookingIds = new Set<string>();
  const ptMethodKeysByBooking = new Map<string, Set<string>>();

  const ptPage = await fetchAllPaged<{
    id?: string;
    provider: string;
    amount?: number;
    refund_amount?: number | null;
    booking_id: string | null;
  }>(async (from, to) => {
    const { data, error } = await supabase
      .from("payment_transactions")
      .select("id, provider, amount, refund_amount, booking_id, created_at")
      .in("status", ["success", "partially_refunded", "refunded"])
      .gte("created_at", rangeStartIso)
      .lte("created_at", rangeEndIso)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to);
    return { data, error };
  });

  {
    const rows = ptPage;
    const bookingIds = rows.map((r) => r.booking_id).filter((id): id is string => Boolean(id));
    const bookingScope = await fetchBookingsForProvider(supabase, providerId, bookingIds, locationId);

    for (const pt of rows) {
      if (!pt.booking_id || !bookingScope.has(pt.booking_id)) continue;
      scopedPtBookingIds.add(pt.booking_id);
      const key = normalizePtProviderKey(pt.provider);
      let keys = ptMethodKeysByBooking.get(pt.booking_id);
      if (!keys) {
        keys = new Set<string>();
        ptMethodKeysByBooking.set(pt.booking_id, keys);
      }
      keys.add(key);
      const b = getBucket(key);
      const net =
        Math.max(
          0,
          subtractMoney(Number(pt.amount ?? 0), Number((pt as { refund_amount?: number | null }).refund_amount ?? 0)),
        );
      if (net <= 0) continue;
      b.ptCount += 1;
      b.ptAmount = addMoney(b.ptAmount, net);
    }
  }

  /** ---------- booking_payments (till / manual) completed in window ----------
   * Only add a booking_payment if its booking did NOT already have a successful
   * gateway payment_transaction in this window for the same effective method.
   * This prevents double-counting when a webhook flow creates both a PT row and
   * a completed BP row for the same capture (typical Paystack/Yoco flows).
   * Cash / manual BPs on bookings that happened to also have a gateway PT (partial
   * payments) are kept — they represent a different leg of the same booking.
   */
  let bpQuery = supabase
    .from("booking_payments")
    .select("booking_id, amount, payment_method, payment_provider")
    .eq("status", "completed")
    .gte("created_at", rangeStartIso)
    .lte("created_at", rangeEndIso);

  if (providerTenantId) {
    bpQuery = bpQuery.eq("tenant_id", providerTenantId);
  }

  const { data: bpRowsRaw, error: bpErr } = await bpQuery;
  if (bpErr) throw bpErr;

  type BpRow = {
    booking_id: string;
    amount?: number;
    payment_method?: string;
    payment_provider?: string | null;
  };
  const bpList = (bpRowsRaw ?? []) as BpRow[];
  const bpBookingIds = [...new Set(bpList.map((r) => r.booking_id))];
  const bpScope = await fetchBookingsForProvider(supabase, providerId, bpBookingIds, locationId);

  function resolveBpMethodKey(row: BpRow): string {
    const provider = (row.payment_provider ?? "").toLowerCase();
    if (provider === "paycloud") return "paycloud";
    if (provider === "yoco") return "yoco";
    if (provider === "paystack" || provider === "stripe" || provider === "flutterwave") {
      return provider;
    }
    return normalizeRecordedPaymentMethod(row.payment_method);
  }

  for (const row of bpList) {
    if (!bpScope.has(row.booking_id)) continue;
    const methodKey = resolveBpMethodKey(row);
    const ptKeysForBooking = ptMethodKeysByBooking.get(row.booking_id);
    // Skip only when a gateway PT already covers this same tender leg — not when
    // the booking has an unrelated gateway capture (e.g. Paystack deposit + PayCloud balance).
    if (
      ptKeysForBooking &&
      isGatewayCardCaptureProvider(methodKey) &&
      ptKeysForBooking.has(methodKey)
    ) {
      continue;
    }
    const b = getBucket(methodKey);
    b.bpCount += 1;
    b.bpAmount = addMoney(b.bpAmount, Number(row.amount ?? 0));
  }

  /** ---------- Wallet booking adjustments (same rules as payment summary) ---------- */
  const unionBookingIds = [...new Set([...scopedPtBookingIds, ...[...bpScope.keys()]])];
  const walletCandidates: Array<{
    id: string;
    wallet_amount?: number;
    total_paid?: number;
    total_amount?: number;
    payment_status?: string | null;
  }> = [];

  if (unionBookingIds.length > 0) {
    for (let i = 0; i < unionBookingIds.length; i += ID_CHUNK) {
      const slice = unionBookingIds.slice(i, i + ID_CHUNK);
      let bq = supabase
        .from("bookings")
        .select("id, wallet_amount, total_paid, total_amount, payment_status")
        .eq("provider_id", providerId)
        .in("id", slice)
        .gt("wallet_amount", 0);
      if (locationId) {
        bq = bq.or(dashboardBookingLocationOrFilter(locationId));
      }
      const { data: wb, error: wbErr } = await bq;
      if (wbErr) throw wbErr;
      walletCandidates.push(...((wb ?? []) as typeof walletCandidates));
    }
  }

  const allSuccessPtForDedupe =
    unionBookingIds.length > 0
      ? await fetchPaymentTransactionsForBookings(supabase, unionBookingIds, "success")
      : [];

  const walletBucket = getBucket("wallet");
  for (const b of walletCandidates) {
    const hasGatewayPt = allSuccessPtForDedupe.some(
      (pt) => pt.booking_id === b.id && isGatewayCardCaptureProvider(pt.provider),
    );
    const hasInternalSettlementPt = allSuccessPtForDedupe.some((pt) => {
      if (pt.booking_id !== b.id) return false;
      return isInternalWalletGiftSettlementProvider(pt.provider);
    });
    if (hasInternalSettlementPt && !hasGatewayPt) continue;

    if (Number(b.total_paid ?? 0) === 0) {
      walletBucket.walletAdjCount += 1;
    }
    walletBucket.walletAdjAmount = addMoney(walletBucket.walletAdjAmount, Number(b.wallet_amount ?? 0));
  }

  /** ---------- Failed capture attempts (same settlement window; attributed when booking is in scope) ---------- */
  let failedTotalInRange = 0;
  let failedAttributed = 0;

  const frows = await fetchAllPaged<{ booking_id: string | null }>(async (from, to) => {
    const { data, error } = await supabase
      .from("payment_transactions")
      .select("id, booking_id, provider, amount, created_at")
      .eq("status", "failed")
      .gte("created_at", rangeStartIso)
      .lte("created_at", rangeEndIso)
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to);
    return { data, error };
  });

  failedTotalInRange += frows.length;
  const fbIds = frows.map((r) => r.booking_id).filter((id): id is string => Boolean(id));
  const failScope = await fetchBookingsForProvider(supabase, providerId, fbIds, locationId);
  failedAttributed += frows.filter((r) => r.booking_id && failScope.has(r.booking_id)).length;

  /** ---------- Final rows ---------- */
  const grandTotal = [...bucketMap.values()].reduce(
    (s, m) => addMoney(s, sumMoney(m.ptAmount, m.bpAmount, m.walletAdjAmount)),
    0,
  );

  const methods: PaymentMethodsMethodRow[] = [...bucketMap.entries()]
    .map(([methodKey, m]) => {
      const totalAmount = sumMoney(m.ptAmount, m.bpAmount, m.walletAdjAmount);
      const totalCount = m.ptCount + m.bpCount + m.walletAdjCount;
      return {
        method: methodKey,
        label: humanizePaymentMethodKey(methodKey),
        totalCount,
        totalAmount,
        paymentTransactionCount: m.ptCount,
        paymentTransactionAmount: m.ptAmount,
        bookingPaymentCount: m.bpCount,
        bookingPaymentAmount: m.bpAmount,
        walletBookingAdjustmentCount: m.walletAdjCount,
        walletBookingAdjustmentAmount: m.walletAdjAmount,
        averageAmount: totalCount > 0 ? multiplyMoney(totalAmount, 1 / totalCount) : 0,
        percentage: grandTotal > 0 ? (totalAmount / grandTotal) * 100 : 0,
      };
    })
    .filter((row) => row.totalAmount > 0 || row.totalCount > 0)
    .sort((a, b) => b.totalAmount - a.totalAmount);

  const totalLineItems = methods.reduce((s, m) => s + m.totalCount, 0);

  const reportBasis =
    `Settlement window ${fromYmd}–${toYmd} (${timezone}): amounts are attributed using capture timestamps, not appointment dates. ` +
    `Successful payment_transactions rows count toward the bucket matching their provider (Paystack, Yoco, wallet settlement, etc.). ` +
    `Completed booking_payments in the same window add till- or manually-logged cash, card, bank, and other methods (same normalization as end-of-day recorded takings). ` +
    `Wallet credit from bookings.wallet_amount is added only when it is not already fully represented by an internal wallet/gift_card payment_transaction on the same booking (split Paystack+wallet uses this column for the wallet leg). ` +
    `Failed capture counts are payment_transaction rows with status failed in this window; “attributed” means the row links to a booking at this provider (and location when filtered).`;

  return {
    timezone,
    fromYmd,
    toYmd,
    reportBasis,
    totalLineItems,
    totalAmount: grandTotal,
    methods,
    diagnostics: {
      failedCaptureAttemptsInRange: failedTotalInRange,
      failedCaptureAttemptsAttributed: failedAttributed,
    },
  };
}
