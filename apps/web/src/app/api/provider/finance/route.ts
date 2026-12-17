import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { getProviderIdForUser, successResponse, handleApiError, notFoundResponse } from "@/lib/supabase/api-helpers";
import { requireAnyPermission } from "@/lib/auth/requirePermission";
import { BOOKS_PERMISSIONS } from "@/lib/auth/role-operations";
import { getAvailablePayoutBalance, EMPTY_PAYOUT_BALANCE } from "@/lib/provider/available-payout-balance";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { resolveTenantIdWithZaFallback } from "@/lib/tenant/resolve-tenant-from-db";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import { fetchScopedSingle } from "@/lib/tenant/scoped-overrides";
import { PROVIDER_LEDGER_VISIBLE_TYPES } from "@/lib/provider/provider-ledger-transaction-view";
import { isProviderEarningsRefundComponent } from "@/lib/ledger/refund-components";
import {
  filterLedgerRowsForLocation,
  getProviderPrimaryReportLocationId,
  getProviderReportContext,
  productOrderReportLocationId,
} from "@/lib/reports/provider-report-utils";
import { dashboardBookingLocationOrFilterFallbacks } from "@/lib/server/provider/dashboard-booking-location-filter";
import { chunkIds, fetchAllPaged, fetchInIdChunks, isPostgrestRangeUnsatisfiable } from "@/lib/provider-ops/postgrest-unbounded";
import { resolveProviderFinanceRangeBounds } from "@/lib/dates/provider-finance-range";
import {
  computeProviderRevenueBreakdown,
  filterRowsByCreatedAtRange,
} from "@/lib/reports/provider-revenue-semantics";
import { isFeatureEnabledServer } from "@/lib/server/feature-flags";
import { FEATURE_FLAG_KEYS } from "@/lib/server/feature-flag-keys";
import { addMoney } from "@beautonomi/utils";
import {
  fetchProviderFinanceSummaryRpc,
  shadowCompareFinanceSummary,
} from "@/lib/reports/provider-finance-summary-rpc";
import { MAX_FINANCE_TRANSACTIONS } from "@/lib/reports/constants";

export const maxDuration = 60;

/**
 * GET /api/provider/finance
 *
 * Get provider's financial data (earnings, transactions, etc.)
 *
 * Query params:
 * - `location_id`: scope **aggregates** (earnings, breakdown cards) to that branch when set.
 * - `transaction_feed=all`: when used **with** `location_id`, the returned `transactions` list is still
 *   org-wide for the selected date range (payouts and non-booking rows remain visible). Aggregates stay
 *   branch-scoped. Omit or use any other value to keep the transaction list aligned with the location filter.
 */
export async function GET(request: NextRequest) {
  try {
    const permissionCheck = await requireAnyPermission([...BOOKS_PERMISSIONS], request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;

    const supabase = await getSupabaseServer(request);
    const { searchParams } = new URL(request.url);
    const locationId = searchParams.get("location_id");
    const transactionFeed = searchParams.get("transaction_feed");
    // Caller-controlled size of the returned transaction feed (load-more on the
    // mobile transactions hub / web finance page). Defaults to 50, capped at 200
    // so a single response can never balloon unbounded.
    const txLimit = Math.min(
      Math.max(parseInt(searchParams.get("tx_limit") ?? "50", 10) || 50, 50),
      200,
    );
    const transactionListAllLocations = transactionFeed === "all";
    const providerId = await getProviderIdForUser(user.id, supabase);

    /** Ledger + booking_payment enrichment bypass RLS so rows with null booking_id (payouts, gift cards, etc.) still load. */
    const db = getSupabaseAdmin();
    
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const { data: prow } = await supabase
      .from("providers")
      .select("tenant_id")
      .eq("id", providerId)
      .maybeSingle();
    const effectiveTenantId =
      (prow as { tenant_id?: string | null } | null)?.tenant_id ??
      (await resolveTenantIdWithZaFallback(request));
    const [tenantRegion, reportContext] = await Promise.all([
      getTenantRegionConfig(effectiveTenantId),
      getProviderReportContext(db, providerId),
    ]);
    const lastResortCurrency = tenantRegion?.defaultCurrency ?? LAST_RESORT_CURRENCY;

    // Get date range (provider timezone — aligns with reports and mobile finance)
    const range = searchParams.get("range") || "month";
    const now = new Date();
    const tz = reportContext.timezone;

    const rangeBounds = resolveProviderFinanceRangeBounds(range, tz, now);
    const startDate = rangeBounds.startDate;
    const lastMonthStart = rangeBounds.lastPeriodStart;
    const lastMonthEnd = rangeBounds.lastPeriodEnd;
    const isAllTimeRange = range === "all";

    // Provider earnings are ledger-driven.
    // Provider streams:
    // - provider_earnings (bookings + additional charges)
    // - membership_sale (if provider offers memberships)
    // - gift_card_sale (if provider offers gift cards)
    // - refunds (negative; impacts provider net depending on policy, shown separately)
    const startIso = rangeBounds.startIso;
    const nowIso = now.toISOString();
    const ledgerFetchStartIso =
      rangeBounds.comparable
        ? new Date(
            Math.min(new Date(startIso).getTime(), rangeBounds.lastPeriodStart.getTime()),
          ).toISOString()
        : startIso;

    /** Booking-level discounts (already baked into totals the customer paid; informational). */
    const sumBookingDiscounts = async (fromIsoIn?: string, toIsoIn?: string) => {
      let membership = 0;
      let loyalty = 0;
      let promo = 0;
      const locationFilters = locationId ? dashboardBookingLocationOrFilterFallbacks(locationId) : [];

      const buildDiscountQuery = (orFilter: string | null) => {
        let bq = db
          .from("bookings")
          .select("id, membership_discount_amount, loyalty_discount_amount, promotion_discount_amount")
          .eq("provider_id", providerId)
          .order("created_at", { ascending: true })
          .order("id", { ascending: true });
        if (orFilter) bq = bq.or(orFilter);
        if (fromIsoIn && toIsoIn) {
          bq = bq.gte("created_at", fromIsoIn).lte("created_at", toIsoIn);
        }
        return bq;
      };

      let resolvedLocationFilter: string | null = null;
      if (locationId) {
        let chosen: string | null | undefined;
        for (const filter of locationFilters) {
          const probe = await buildDiscountQuery(filter).range(0, 0);
          if (!probe.error || isPostgrestRangeUnsatisfiable(probe.error)) {
            chosen = filter;
            break;
          }
        }
        if (chosen === undefined) {
          const probe = await buildDiscountQuery(null).range(0, 0);
          if (probe.error && !isPostgrestRangeUnsatisfiable(probe.error)) {
            console.warn("[finance] booking discount aggregate:", probe.error);
            return { membership_discounts_applied: 0, loyalty_discounts_applied: 0, promo_discounts_applied: 0 };
          }
          chosen = null;
        }
        resolvedLocationFilter = chosen;
      }

      const rows = await fetchAllPaged(async (from, to) => {
        const { data, error } = await buildDiscountQuery(resolvedLocationFilter).range(from, to);
        return { data, error };
      });
      for (const r of rows as any[]) {
        membership = addMoney(membership, Number(r.membership_discount_amount ?? 0));
        loyalty = addMoney(loyalty, Number(r.loyalty_discount_amount ?? 0));
        promo = addMoney(promo, Number(r.promotion_discount_amount ?? 0));
      }
      return { membership_discounts_applied: membership, loyalty_discounts_applied: loyalty, promo_discounts_applied: promo };
    };

    const providerTenantId = (prow as { tenant_id?: string | null } | null)?.tenant_id ?? null;
    /** Payout settings + withdrawable balance do not depend on the ledger scan below. */
    const loadPayoutState = async () => {
      // Resolve payout settings tenant-scoped (aligned with payouts POST and dashboard).
      const scopedPayoutSettings = await fetchScopedSingle<Record<string, unknown>>({
        supabase: supabase as any,
        table: "platform_settings",
        tenantId: providerTenantId ?? effectiveTenantId,
        select: "settings",
        apply: (q: any) => q.eq("is_active", true),
        orderBy: { column: "updated_at", ascending: false },
      });
      const payoutSettingsData = ((scopedPayoutSettings.data as { settings?: Record<string, unknown> } | null)?.settings as any)?.payouts ?? {};
      const holdDays = Number(payoutSettingsData.payout_hold_days ?? 0);
      const minimumPayoutAmount = Number(payoutSettingsData.minimum_payout_amount ?? 100);
      // Available balance and pending payouts: use ledger + payouts table (aligned with payouts API validation).
      try {
        const payout = await getAvailablePayoutBalance(db, providerId, {
          holdDays,
          tenantId: providerTenantId,
        });
        return { holdDays, minimumPayoutAmount, payout, payoutBalanceUnavailable: false };
      } catch (payoutError) {
        console.warn("[finance] payout balance failed; returning ledger totals without withdrawable balance:", payoutError);
        return { holdDays, minimumPayoutAmount, payout: EMPTY_PAYOUT_BALANCE, payoutBalanceUnavailable: true };
      }
    };

    // Started before the ledger scan so they overlap with it; settled wrappers keep a
    // failure here from surfacing as an unhandled rejection if the ledger scan throws first.
    const settle = <T,>(p: Promise<T>): Promise<{ value: T } | { failure: unknown }> =>
      p.then(
        (value) => ({ value }),
        (failure: unknown) => ({ failure }),
      );
    const payoutStateP = settle(loadPayoutState());
    // All-time discount totals scanned every booking the provider ever had on each
    // finance load (no client renders them); only compute them when range=all.
    const discountsThisPeriodP = settle(sumBookingDiscounts(startIso, nowIso));

    // Build finance transactions query (service role: full ledger for this provider).
    // IMPORTANT: aggregates below (earnings, fees, tips, refunds, growth, etc.) must scan
    // the complete ledger in the selected range. A page-level LIMIT here was previously
    // capping totals for any provider that had >200 rows — producing understated numbers
    // on the finance page, mobile transactions hub, and payouts screen. Keep the limit
    // only on the rendered transaction list (below).
    let rows = await fetchAllPaged(async (from, to) => {
      const { data, error } = await db
        .from("finance_transactions")
        .select(
          "id, transaction_type, amount, net, fees, commission, created_at, description, booking_id, product_order_id, currency, refund_component",
        )
        .eq("provider_id", providerId)
        .gte("created_at", ledgerFetchStartIso)
        .lte("created_at", nowIso)
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(from, to);
      return { data, error };
    }, MAX_FINANCE_TRANSACTIONS);
    
    // Fetch booking/order information for transactions that have source records.
    // This is needed to check booking_source/payment_provider and to apply location filters.
    const bookingIds = [...new Set(rows.filter((r: any) => r.booking_id).map((r: any) => r.booking_id))];
    let bookingMap: Record<string, { booking_source: string | null; location_id: string | null; payment_provider: string | null }> = {};
    const productOrderIds = [...new Set(rows.filter((r: any) => r.product_order_id).map((r: any) => r.product_order_id))];
    let productOrderMap: Record<string, { report_location_id: string | null; collection_location_id: string | null; fulfillment_type: string | null; order_source: string | null; payment_method: string | null }> = {};
    
    const providerTenantForBp = (prow as { tenant_id?: string | null } | null)?.tenant_id;
    const [bookings, bookingPaymentPages, productOrders, primaryLocationId] = await Promise.all([
      bookingIds.length > 0
        ? fetchInIdChunks<{
            id: string;
            booking_source?: string | null;
            location_id?: string | null;
          }>(bookingIds, (slice) =>
            db.from("bookings").select("id, booking_source, location_id").in("id", slice),
          )
        : Promise.resolve([]),
      Promise.all(
        chunkIds(bookingIds, 150).map(async (slice) => {
          let bookingPaymentsQuery = db
            .from("booking_payments")
            .select("booking_id, payment_provider")
            .in("booking_id", slice)
            .eq("status", "completed")
            .order("created_at", { ascending: false });
          if (providerTenantForBp) {
            bookingPaymentsQuery = bookingPaymentsQuery.eq("tenant_id", providerTenantForBp);
          }
          const { data } = await bookingPaymentsQuery;
          return (data ?? []) as Array<{ booking_id?: string; payment_provider?: string | null }>;
        }),
      ),
      productOrderIds.length > 0
        ? fetchInIdChunks<{
            id: string;
            collection_location_id?: string | null;
            fulfillment_type?: string | null;
            order_source?: string | null;
            payment_method?: string | null;
          }>(productOrderIds, (slice) =>
            db
              .from("product_orders")
              .select("id, collection_location_id, fulfillment_type, order_source, payment_method")
              .in("id", slice),
          )
        : Promise.resolve(null),
      productOrderIds.length > 0 ? getProviderPrimaryReportLocationId(db, providerId) : Promise.resolve(null),
    ]);

    if (bookingIds.length > 0) {
      /** Latest completed payment per booking (rows are ordered newest first). */
      const latestPaymentProvider = new Map<string, string | null>();
      for (const p of bookingPaymentPages.flat()) {
        if (p.booking_id && !latestPaymentProvider.has(p.booking_id)) {
          latestPaymentProvider.set(p.booking_id, p.payment_provider ?? null);
        }
      }

      bookingMap = bookings.reduce((acc: typeof bookingMap, b) => {
        acc[b.id] = {
          booking_source: b.booking_source || null,
          location_id: b.location_id || null,
          payment_provider: latestPaymentProvider.get(b.id) || null,
        };
        return acc;
      }, {});
    }

    if (productOrderIds.length > 0) {
      if (productOrders) {
        productOrderMap = productOrders.reduce((acc: any, order: any) => {
          acc[order.id] = {
            report_location_id: productOrderReportLocationId(order, primaryLocationId),
            collection_location_id: order.collection_location_id || null,
            fulfillment_type: order.fulfillment_type || null,
            order_source: order.order_source || null,
            payment_method: order.payment_method || null,
          };
          return acc;
        }, {});
      }
    }
    
    // Enrich rows with booking information
    rows = rows.map((r: any) => ({
      ...r,
      booking_source: r.booking_id ? (bookingMap[r.booking_id]?.booking_source || null) : null,
      location_id: r.booking_id ? (bookingMap[r.booking_id]?.location_id || null) : null,
      payment_provider: r.booking_id ? (bookingMap[r.booking_id]?.payment_provider || null) : null,
      product_order_location_id: r.product_order_id
        ? (productOrderMap[r.product_order_id]?.report_location_id || null)
        : null,
      product_order_source: r.product_order_id
        ? (productOrderMap[r.product_order_id]?.order_source || null)
        : null,
      product_order_payment_method: r.product_order_id
        ? (productOrderMap[r.product_order_id]?.payment_method || null)
        : null,
    }));

    const enrichedBeforeLocationFilter = rows;

    // Filter by location if location_id is provided (inclusive at-home / walk-in semantics).
    if (locationId && rows.length > 0) {
      rows = await filterLedgerRowsForLocation(db, providerId, rows, locationId, {
        unattributedRows: "include",
      });
    }
    const sumNet = (types: string[], within?: { start: Date; end: Date }, excludeWalkIn: boolean = false) =>
      rows
        .filter((r: any) => types.includes(r.transaction_type))
        .filter((r: any) => {
          // Exclude walk-in bookings if requested (for available balance calculation)
          // BUT: Include walk-in bookings where payment was via Paystack (platform holds the money)
          // Only exclude walk-ins where payment was direct (cash, yoco, etc.)
          if (excludeWalkIn && r.booking_id && r.booking_source === 'walk_in') {
            // If payment_provider is 'paystack', include it (platform holds the money)
            // Otherwise exclude it (provider already received payment directly)
            if (r.payment_provider === 'paystack') {
              // Include - platform holds the money
              return true;
            }
            // Exclude - provider received payment directly (cash, yoco, etc.)
            return false;
          }
          if (!within) return true;
          const d = new Date(r.created_at);
          return d >= within.start && d <= within.end;
        })
        .reduce((s: number, r: any) => addMoney(s, Number(r.net ?? r.amount ?? 0)), 0);

    const sumAmount = (types: string[], within?: { start: Date; end: Date }) =>
      rows
        .filter((r: any) => types.includes(r.transaction_type))
        .filter((r: any) => {
          if (!within) return true;
          const d = new Date(r.created_at);
          return d >= within.start && d <= within.end;
        })
        .reduce((s: number, r: any) => addMoney(s, Number(r.amount || 0)), 0);

    const providerEarningsTotal = sumNet(["provider_earnings"]);
    const providerEarningsThis = sumNet(["provider_earnings"], { start: startDate, end: now });
    const providerEarningsLast = sumNet(["provider_earnings"], { start: lastMonthStart, end: lastMonthEnd });

    // Break down earnings by source: bookings (have booking_id) vs product orders (booking_id is null)
    const bookingEarningsTotal = rows
      .filter((r: any) => r.transaction_type === "provider_earnings" && r.booking_id)
      .reduce((s: number, r: any) => addMoney(s, Number(r.net ?? r.amount ?? 0)), 0);
    const bookingEarningsThisPeriod = rows
      .filter((r: any) => r.transaction_type === "provider_earnings" && r.booking_id)
      .filter((r: any) => { const d = new Date(r.created_at); return d >= startDate && d <= now; })
      .reduce((s: number, r: any) => addMoney(s, Number(r.net ?? r.amount ?? 0)), 0);
    const isProductOrderEarnings = (r: { transaction_type?: string; booking_id?: string | null; product_order_id?: string | null }) =>
      r.transaction_type === "provider_earnings" && !r.booking_id && !!r.product_order_id;
    const isMembershipEarnings = (r: { transaction_type?: string; booking_id?: string | null; product_order_id?: string | null }) =>
      r.transaction_type === "provider_earnings" && !r.booking_id && !r.product_order_id;

    const productSalesEarningsTotal = rows
      .filter((r: any) => isProductOrderEarnings(r))
      .reduce((s: number, r: any) => addMoney(s, Number(r.net ?? r.amount ?? 0)), 0);
    const productSalesEarningsThisPeriod = rows
      .filter((r: any) => isProductOrderEarnings(r))
      .filter((r: any) => { const d = new Date(r.created_at); return d >= startDate && d <= now; })
      .reduce((s: number, r: any) => addMoney(s, Number(r.net ?? r.amount ?? 0)), 0);
    const membershipEarningsTotal = rows
      .filter((r: any) => isMembershipEarnings(r))
      .reduce((s: number, r: any) => addMoney(s, Number(r.net ?? r.amount ?? 0)), 0);
    const membershipEarningsThisPeriod = rows
      .filter((r: any) => isMembershipEarnings(r))
      .filter((r: any) => { const d = new Date(r.created_at); return d >= startDate && d <= now; })
      .reduce((s: number, r: any) => addMoney(s, Number(r.net ?? r.amount ?? 0)), 0);
    /** Booking ledger uses `service_fee`; ecommerce uses `platform_fee` — both are platform-retained customer fees. */
    const sumPlatformRetainedFees = (within?: { start: Date; end: Date }) =>
      rows
        .filter((r: any) => r.transaction_type === "platform_fee" || r.transaction_type === "service_fee")
        .filter((r: any) => {
          if (!within) return true;
          const d = new Date(r.created_at);
          return d >= within.start && d <= within.end;
        })
        .reduce((s: number, r: any) => addMoney(s, Math.abs(Number(r.net ?? r.amount ?? 0))), 0);
    const platformFeesDeducted = sumPlatformRetainedFees();
    const platformFeesDeductedThisPeriod = sumPlatformRetainedFees({ start: startDate, end: now });

    const ledgerRowsForRevenue = rows.map((r: any) => ({
      transaction_type: r.transaction_type,
      amount: r.amount,
      net: r.net,
      created_at: r.created_at,
      refund_component: r.refund_component,
    }));
    const allTimeRevenueBreakdown = computeProviderRevenueBreakdown(ledgerRowsForRevenue);
    const periodRevenueBreakdown = computeProviderRevenueBreakdown(
      filterRowsByCreatedAtRange(ledgerRowsForRevenue, { start: startDate, end: now }),
    );

    if (!locationId) {
      const rpcEnabled = await isFeatureEnabledServer(FEATURE_FLAG_KEYS.PROVIDER_FINANCE_SUMMARY_RPC);
      // Shadow-compare costs an extra round trip, so only pay it off-production; in
      // production the RPC is called solely when the flag has been switched on.
      const shadowCompare = !rpcEnabled && process.env.NODE_ENV !== "production";
      if (rpcEnabled || shadowCompare) {
        const rpcPeriod = await fetchProviderFinanceSummaryRpc(db, providerId, startDate, now);
        if (rpcPeriod && rpcEnabled) {
          Object.assign(periodRevenueBreakdown, rpcPeriod);
        } else if (rpcPeriod) {
          shadowCompareFinanceSummary(periodRevenueBreakdown, rpcPeriod, {
            providerId,
            route: "/api/provider/finance",
          });
        }
      }
    }

    const lastPeriodRevenueBreakdown = rangeBounds.comparable
      ? computeProviderRevenueBreakdown(
          filterRowsByCreatedAtRange(ledgerRowsForRevenue, {
            start: lastMonthStart,
            end: lastMonthEnd,
          }),
        )
      : null;

    // Walk-in additional charges (audit/reporting only; not included in payout balance)
    const walkInAdditionalChargesTotal = allTimeRevenueBreakdown.walkInAdditionalCharges;
    const walkInAdditionalChargesThisPeriod = periodRevenueBreakdown.walkInAdditionalCharges;

    const tipsTotal = allTimeRevenueBreakdown.tips;
    const tipsThisPeriod = periodRevenueBreakdown.tips;
    const cancellationFeesTotal = allTimeRevenueBreakdown.cancellationFees;
    const cancellationFeesThisPeriod = periodRevenueBreakdown.cancellationFees;
    const additionalChargesTotal = sumNet(["additional_charge", "additional_charge_payment"]);
    const additionalChargesThisPeriod = sumNet(["additional_charge", "additional_charge_payment"], { start: startDate, end: now });

    const membershipSalesTotal = sumAmount(["membership_sale"], { start: startDate, end: now });
    const giftCardSalesTotal = sumAmount(["gift_card_sale"], { start: startDate, end: now });
    /**
     * Travel fee rows store the gross travel fee in BOTH `amount` and `net`.
     * Use the canonical revenue breakdown so travel aligns with recognized revenue.
     */
    const travelFeesTotal = allTimeRevenueBreakdown.travelFees;
    const travelFeesThisPeriod = periodRevenueBreakdown.travelFees;
    // Refund rows are split by component; only provider-affecting components reduce
    // the provider's earnings. Platform fee/commission, tax, discount contras and
    // wallet/gift tender legs are excluded (they were never the provider's money).
    const refundsTotal = rows.reduce((s: number, r: any) => {
      if (r.transaction_type === "refund") {
        return isProviderEarningsRefundComponent(r.refund_component)
          ? addMoney(s, Math.abs(Number(r.net ?? 0)))
          : s;
      }
      if (r.transaction_type === "provider_earnings" && Number(r.net ?? 0) < 0) {
        return addMoney(s, Math.abs(Number(r.net ?? 0)));
      }
      return s;
    }, 0);
    const refundsThisPeriod = rows
      .filter((r: any) => {
        const d = new Date(r.created_at);
        return d >= startDate && d <= now;
      })
      .reduce((s: number, r: any) => {
        if (r.transaction_type === "refund") {
          return isProviderEarningsRefundComponent(r.refund_component)
            ? addMoney(s, Math.abs(Number(r.net ?? r.amount ?? 0)))
            : s;
        }
        if (r.transaction_type === "provider_earnings" && Number(r.net ?? 0) < 0) {
          return addMoney(s, Math.abs(Number(r.net ?? 0)));
        }
        return s;
      }, 0);

    const thisMonthTotal = providerEarningsThis;
    const recognizedRevenueTotal = allTimeRevenueBreakdown.recognizedRevenue;
    const recognizedRevenueThisPeriod = periodRevenueBreakdown.recognizedRevenue;
    const recognizedRevenueLastPeriod = lastPeriodRevenueBreakdown?.recognizedRevenue ?? 0;
    const lastMonthTotal = providerEarningsLast;

    const growthPercentage = !rangeBounds.comparable
      ? 0
      : recognizedRevenueLastPeriod !== 0
        ? ((recognizedRevenueThisPeriod - recognizedRevenueLastPeriod) /
            Math.abs(recognizedRevenueLastPeriod)) *
          100
        : recognizedRevenueThisPeriod > 0
          ? 100
          : 0;

    const payoutState = await payoutStateP;
    if ("failure" in payoutState) throw payoutState.failure;
    const { holdDays, minimumPayoutAmount, payout, payoutBalanceUnavailable } = payoutState.value;
    const {
      availableBalance,
      pendingPayoutsSum,
      rawBalance,
      hasNegativeBalance,
      openDisputeReserve,
      breakdown: payoutBreakdown,
    } = payout;

    const ledgerCurrencies = [
      ...new Set(rows.map((r: any) => (r.currency as string | null) || lastResortCurrency).filter(Boolean)),
    ] as string[];
    const ledger_currency_note =
      ledgerCurrencies.length > 1
        ? "Multiple currencies detected in finance_transactions; headline totals mix currencies until rows are fully stamped. Prefer per-currency reporting for reconciliation."
        : null;
    const pendingPayouts = pendingPayoutsSum;

    const discountsSettled = await discountsThisPeriodP;
    if ("failure" in discountsSettled) throw discountsSettled.failure;
    const discountsThisPeriod = discountsSettled.value;
    const discountsAllTime = isAllTimeRange ? discountsThisPeriod : null;

    const rowsForTransactionList =
      locationId && transactionListAllLocations ? enrichedBeforeLocationFilter : rows;

    // The provider finance ledger feed keeps a rich per-row shape (fees/commission/net/date)
    // because the web finance page renders those columns. Sign/visible-type/refund-component
    // semantics are kept aligned with the shared mapper (PROVIDER_LEDGER_VISIBLE_TYPES +
    // isProviderEarningsRefundComponent + ledgerRowDisplaySign) so totals reconcile with
    // GET /api/provider/transactions.
    // Keep the activity list inside the selected range even though the ledger fetch may
    // start earlier to power like-for-like growth comparison.
    const visibleTransactionRows = rowsForTransactionList
      .filter((r: any) => {
        const d = new Date(r.created_at);
        return d >= startDate && d <= now;
      })
      .filter((r: any) => PROVIDER_LEDGER_VISIBLE_TYPES.has(r.transaction_type))
      // A refund posts one row per component (migration 654). Show only the provider's
      // own refund legs in the feed; the platform-fee/tax/commission legs and parallel
      // discount/tender/liability reversals are not provider cash events and would render
      // with the wrong sign. This matches refundsTotal and the shared mapper.
      .filter(
        (r: any) =>
          r.transaction_type !== "refund" || isProviderEarningsRefundComponent(r.refund_component),
      );
    const transactionsTotal = visibleTransactionRows.length;
    const transactions = visibleTransactionRows
      .slice(0, txLimit)
      .map((r: any) => ({
        id: r.id,
        booking_id: r.booking_id || null,
        product_order_id: r.product_order_id || null,
        transaction_type: r.transaction_type,
        type:
          r.transaction_type === "refund"
            ? ("refund" as const)
            : r.transaction_type === "payout"
            ? ("payout" as const)
            : r.transaction_type === "service_fee" || r.transaction_type === "platform_fee"
            ? ("platform_fee" as const)
            : ("booking" as const),
        date: r.created_at,
        amount: Number(r.amount || 0),
        net: Number(r.net ?? r.amount ?? 0),
        fees: Number(r.fees || 0),
        commission: Number(r.commission || 0),
        currency: (r.currency as string | null) || lastResortCurrency,
        status: "completed" as const,
        description:
          r.transaction_type === "service_fee"
            ? (typeof r.description === "string"
                ? r.description.replace(/^Service fee/i, "Platform fee")
                : "Platform fee")
            : r.description || r.transaction_type,
      }));

    return successResponse({
      earnings: {
        /**
         * Sum of `provider_earnings` net only. **Not additive** with `gift_card_sales_this_period` /
         * `membership_sales_this_period` (those are separate liability / deferred-revenue flows — F19).
         */
        total_earnings: providerEarningsThis,
        /** Sum of RECOGNIZED_REVENUE_TYPES in the selected date range (matches dashboard total earned). */
        recognized_revenue_total: recognizedRevenueThisPeriod,
        /** Same as recognized_revenue_total when range=all; null when a bounded range is selected. */
        recognized_revenue_all_time: isAllTimeRange ? recognizedRevenueTotal : null,
        recognized_revenue_last_period: recognizedRevenueLastPeriod,
        /** Alias: provider_earnings net for the selected range (not calendar month unless range=month). */
        period_provider_earnings: thisMonthTotal,
        pending_payouts: pendingPayouts,
        available_balance: availableBalance,
        payout_balance_unavailable: payoutBalanceUnavailable,
        raw_payout_balance: rawBalance,
        has_negative_payout_balance: hasNegativeBalance,
        /**
         * Bridge from recognized payoutable earnings to the withdrawable figure so the UI can
         * explain why "available to withdraw" differs from headline recognized-revenue reports:
         *   recognized_payoutable_earnings − on_hold − pending_payouts − already_paid_out = available_balance
         * `excluded_provider_collected` is informational — cash/Yoco/EFT never platform-held.
         */
        payout_reconciliation: {
          recognized_payoutable_earnings: payoutBreakdown.recognizedPayoutableEarnings,
          on_hold: payoutBreakdown.onHold,
          excluded_provider_collected: payoutBreakdown.excludedProviderCollected,
          already_paid_out: payoutBreakdown.completedPayouts,
          pending_payouts: payoutBreakdown.pendingPayouts,
          open_dispute_reserve: openDisputeReserve,
          vat_held_for_provider: payoutBreakdown.vatHeldForProvider,
          available_balance: payoutBreakdown.availableBalance,
        },
        balance_owed_to_platform: hasNegativeBalance ? Math.abs(rawBalance) : 0,
        ledger_currencies: ledgerCurrencies,
        ledger_currency_note,
        payout_hold_days: holdDays,
        minimum_payout_amount: minimumPayoutAmount,
        this_month: thisMonthTotal,
        last_month: lastMonthTotal,
        growth_percentage: Math.round(growthPercentage * 10) / 10,
        travel_fees_total: travelFeesThisPeriod,
        travel_fees_this_period: travelFeesThisPeriod,
        refunds_total: refundsThisPeriod,
        refunds_this_period: refundsThisPeriod,
        walk_in_additional_charges_total: walkInAdditionalChargesThisPeriod,
        walk_in_additional_charges_this_period: walkInAdditionalChargesThisPeriod,
        tips_total: tipsThisPeriod,
        tips_this_period: tipsThisPeriod,
        cancellation_fees_total: cancellationFeesThisPeriod,
        cancellation_fees_this_period: cancellationFeesThisPeriod,
        additional_charges_total: additionalChargesThisPeriod,
        additional_charges_this_period: additionalChargesThisPeriod,
        platform_fees_deducted: platformFeesDeductedThisPeriod,
        platform_fees_deducted_this_period: platformFeesDeductedThisPeriod,
        bookings_earnings_total: bookingEarningsThisPeriod,
        bookings_earnings_this_period: bookingEarningsThisPeriod,
        product_sales_earnings_total: productSalesEarningsThisPeriod,
        product_sales_earnings_this_period: productSalesEarningsThisPeriod,
        membership_earnings_total: membershipEarningsThisPeriod,
        membership_earnings_this_period: membershipEarningsThisPeriod,
        gift_card_sales_this_period: giftCardSalesTotal,
        membership_sales_this_period: membershipSalesTotal,
        membership_discounts_this_period: discountsThisPeriod.membership_discounts_applied,
        loyalty_discounts_this_period: discountsThisPeriod.loyalty_discounts_applied,
        promo_discounts_this_period: discountsThisPeriod.promo_discounts_applied,
        /** All-time discount totals; null when a bounded range is selected (same as recognized_revenue_all_time). */
        membership_discounts_total: discountsAllTime?.membership_discounts_applied ?? null,
        loyalty_discounts_total: discountsAllTime?.loyalty_discounts_applied ?? null,
        promo_discounts_total: discountsAllTime?.promo_discounts_applied ?? null,
      },
      transactions: transactions,
      transactions_total: transactionsTotal,
      transactions_returned: transactions.length,
      language_context: {
        audience: "provider",
        metric_labels: {
          available_balance: "platform-held payoutable balance",
          total_earnings: "provider earnings (provider_earnings ledger rows only) in selected range",
          tips_total: "deprecated alias — same as tips_this_period for the selected range",
          recognized_revenue_total:
            "recognized provider revenue in selected range (services, tips, travel, cancellation fees, walk-in add-ons)",
          period_provider_earnings:
            "provider_earnings net for the selected range — same value as this_month field",
          product_sales_earnings_total: "platform-held ecommerce provider earnings",
          walk_in_additional_charges_total:
            "walk-in add-on ledger (audit/reporting only — not in payout balance or EOD till)",
          gift_card_sales_this_period:
            "liability movement — do not add to total_earnings (gift card cash is not provider service income)",
          membership_sales_this_period:
            "liability or deferred revenue movement — do not add to total_earnings (not the same as booked service earnings)",
          platform_fees_deducted: "platform revenue and fees",
        },
        glossary: {
          available_balance: "Amount currently available for payout after hold period and prior payouts.",
          payout_reconciliation:
            "Bridge from recognized payoutable earnings to what you can withdraw. Headline revenue reports include cash/Yoco/EFT you collected directly (excluded_provider_collected) and ignore the hold period, pending requests, and amounts already paid out — so they will read higher than available_balance. This is expected, not an error.",
          pending_payouts: "Payout requests created but not yet completed.",
          refunds_total: "Total refund-related deductions affecting your earnings in the selected range.",
          platform_fees_deducted:
            "Customer-paid platform fees retained by Beautonomi (includes booking platform fee and ecommerce platform fee lines in the ledger).",
        },
      },
    });
  } catch (error) {
    return handleApiError(error, "Failed to fetch finance data");
  }
}
