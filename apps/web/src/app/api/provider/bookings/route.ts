import { isChargeOutstanding } from "@/lib/bookings/charge-outstanding";
import { NextRequest, NextResponse } from "next/server";
import * as Sentry from "@sentry/nextjs";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import {
  getProviderIdForUser,
  successResponse,
  notFoundResponse,
  handleApiError,
  errorResponse,
  normalizePhoneToE164,
} from "@/lib/supabase/api-helpers";
import { requirePermission } from "@/lib/auth/requirePermission";
import { hasPermission } from "@/lib/auth/permissions";
import { getCalendarScopeForUser, filterBookingsByCalendarScope, visibleGroupBookingIdsForStaff, emptyCalendarScopeId } from "@/lib/auth/calendar-scope";
import { chunkIds, fetchAllPaged, fetchInIdChunks } from "@/lib/provider-ops/postgrest-unbounded";
import { checkBookingLimitsFeatureAccess } from "@/lib/subscriptions/feature-access";
import { formatLimitUpgradeMessage } from "@/lib/subscriptions/subscription-upgrade-copy";
import type { Booking } from "@/types/beautonomi";
import { determineAppointmentStatusFromDB } from "@/lib/provider-portal/appointment-settings";
import { withRouteMetrics } from "@/lib/monitoring/route-metrics";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { resolveTenantIdWithZaFallback } from "@/lib/tenant/resolve-tenant-from-db";
import { dateRangeBoundsUtc, fromBusinessTime, nowInTz, resolveTz } from "@/lib/dates/provider-tz";
import { getProviderReportContext } from "@/lib/reports/provider-report-utils";
import { startOfDay, startOfMonth } from "date-fns";
import { isFeatureEnabledServer } from "@/lib/server/feature-flags";
import { FEATURE_FLAG_KEYS } from "@/lib/server/feature-flag-keys";
import { providerVatSnapshotColumns, resolveProviderVat } from "@/lib/tax/resolve-provider-vat";

import {
  dashboardBookingLocationOrFilter,
  dashboardGroupBookingLocationOrFilter,
} from "@/lib/server/provider/dashboard-booking-location-filter";
import { mapStatusToProvider } from "@/lib/utils/booking-status";
import { checkActiveHoldOverlap, canOverrideDoubleBooking } from "@/lib/bookings/conflict-check";
import { missingBookingStatusTimestamp } from "@/lib/bookings/booking-status-timestamps";
import { evaluateProviderSlotAgainstGrid } from "@/lib/provider-booking/compute-provider-slot-grid";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import {
  findCustomerIdsByContactSearchAmongIds,
  findGroupBookingIdsByParticipantContactSearch,
  loadDistinctBookingCustomerIdsForProvider,
  MAX_INLINE_MATCH_IDS,
} from "@/lib/provider/client-contact-search";
import {
  BOOKING_ADDONS_SELECT,
  mapBookingAddonsForApi,
  type BookingAddonJoinRow,
} from "@/lib/provider/bookings/map-booking-addons-for-api";
import { syncAppointmentProductOrder } from "@/lib/orders/sync-appointment-product-order";
import {
  createBookingsReadCacheKey,
  getCachedProviderBookingsList,
  invalidateProviderBookingsReadCache,
  setCachedProviderBookingsList,
} from "@/lib/bookings/provider-bookings-read-cache";
import { redactBookingCustomerContacts } from "@/lib/provider/redact-booking-customer-contact";
import {
  subtractMoney,
  multiplyMoney,
  addMoney,
  computeCatalogPackageServiceDiscount,
  computeVat,
  getMissingRequiredProviderFormField,
  roundCurrency,
  TILL_PAYMENT_LABEL_EN,
  sumMoney,
  computeDepositDueAt,
} from "@beautonomi/utils";
import { applyDepositHold } from "@/lib/bookings/deposit-hold";
import { bookingDepositTravelFields } from "@/lib/bookings/booking-deposit-travel-fields";
import { validateProviderCatalogPackageMatch } from "@/lib/bookings/validate-provider-package-booking";
import { resolveMembershipDiscount } from "@/lib/provider/salon-membership-entitlement";
import { resolveCheckoutPromotionDiscount } from "@/lib/pricing/checkout-promotion-discount";
import { shouldRejectProductOnlyProviderBooking } from "@/lib/provider-booking/booking-request-policy";
import {
  computeProviderCreateTaxableAmount,
  normalizeProviderCreateDiscounts,
  resolveProviderBookingDeposit,
  sumExplicitProviderAddonsSubtotal,
} from "@/lib/bookings/provider-booking-finance";
import { computeBookingOutstandingDisplay } from "@/lib/bookings/display-invariants";
import { sumPendingWalletGiftByBookingIds } from "@/lib/bookings/ensure-wallet-gift-booking-payments";
import { sendBookingPaymentLink } from "@/lib/bookings/send-booking-payment-link";
import { validateProviderBookingProducts } from "@/lib/bookings/validate-provider-booking-products";
import {
  deductBookingRetailStock,
  restoreBookingRetailStock,
} from "@/lib/bookings/deduct-booking-retail-stock";
import { resolveCustomServicesInBookingBody } from "@/lib/bookings/resolve-custom-services-in-booking-body";
import { mapProviderBookingServiceLineForApi } from "@/lib/bookings/walk-in-custom-service";
import { createOrResolveShadowCustomer } from "@/lib/users/create-shadow-customer";
import { resolveProviderAtHomeTravel } from "@/lib/travel/resolve-provider-at-home-travel";
import { resolveUserIdByPhoneCandidates } from "@/lib/users/resolve-user-id-by-phone";

function sumUnpaidAdditionalCharges(charges: unknown): number {
  if (!Array.isArray(charges)) return 0;
  return charges
    .filter((charge: any) => isChargeOutstanding(charge?.status))
    .reduce((sum: number, charge: any) => addMoney(sum, Number(charge?.amount ?? 0)), 0);
}

/**
 * Booking ids (non-group) where the staff member is the booking-level staff or on
 * any service line, within the optional scheduled_at window. Pages every match.
 * Returns null when the lookup fails, so callers keep post-filtering.
 */
async function loadScopedStaffBookingIds(
  admin: ReturnType<typeof getSupabaseAdmin>,
  opts: { providerId: string; staffId: string; fromIso: string | null; toIso: string | null },
): Promise<string[] | null> {
  try {
    const lines = await fetchAllPaged<{ booking_id?: string | null }>(async (from, to) => {
      let lineQuery = admin
        .from("booking_services")
        .select("booking_id, booking:bookings!inner(id)")
        .eq("staff_id", opts.staffId)
        .eq("booking.provider_id", opts.providerId)
        .is("booking.group_booking_id", null)
        .order("id", { ascending: true });
      if (opts.fromIso) lineQuery = lineQuery.gte("booking.scheduled_at", opts.fromIso);
      if (opts.toIso) lineQuery = lineQuery.lte("booking.scheduled_at", opts.toIso);
      const { data, error } = await lineQuery.range(from, to);
      return { data, error };
    });
    const ids = new Set<string>();
    for (const row of lines) {
      if (row.booking_id) ids.add(String(row.booking_id));
    }
    try {
      const headers = await fetchAllPaged<{ id?: string | null }>(async (from, to) => {
        let headerQuery = admin
          .from("bookings")
          .select("id")
          .eq("provider_id", opts.providerId)
          .eq("staff_id", opts.staffId)
          .is("group_booking_id", null)
          .order("id", { ascending: true });
        if (opts.fromIso) headerQuery = headerQuery.gte("scheduled_at", opts.fromIso);
        if (opts.toIso) headerQuery = headerQuery.lte("scheduled_at", opts.toIso);
        const { data, error } = await headerQuery.range(from, to);
        return { data, error };
      });
      for (const row of headers) {
        if (row.id) ids.add(String(row.id));
      }
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code !== "42703") return null;
    }
    return [...ids];
  } catch {
    return null;
  }
}

// Map frontend status to database enum values
// Frontend: booked, started, completed, cancelled, no_show
// Database: pending, confirmed, in_progress, completed, cancelled, no_show
function mapStatusToDatabase(frontendStatus: string): string | null {
  const mapping: Record<string, string> = {
    booked: "confirmed",
    started: "in_progress",
    completed: "completed",
    cancelled: "cancelled",
    no_show: "no_show",
    pending: "pending",
    pending_payment: "pending_payment",
    confirmed: "confirmed",
    in_progress: "in_progress",
    waiting: "waiting",
    checked_in: "checked_in",
  };
  return mapping[frontendStatus] ?? null;
}

// Map database status to frontend status
function mapStatusFromDatabase(dbStatus: string): string {
  return mapStatusToProvider(dbStatus as any);
}

const MAX_PROVIDER_FORM_RESPONSES_BYTES = 120_000;

/** Optional JSON map: form_id -> field values (same shape as checkout). */
function parseProviderFormResponses(raw: unknown): Record<string, unknown> | null {
  if (raw == null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  try {
    const s = JSON.stringify(raw);
    if (s.length > MAX_PROVIDER_FORM_RESPONSES_BYTES) {
      console.warn("provider_form_responses exceeded max size, ignoring");
      return null;
    }
  } catch {
    return null;
  }
  return raw as Record<string, unknown>;
}

/**
 * GET /api/provider/bookings
 *
 * Get provider's bookings with filters
 */
async function handleGetProviderBookings(request: NextRequest) {
  try {
    const permissionCheck = await requirePermission("view_calendar", request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const canViewClients =
      user.role === "superadmin" ||
      (await hasPermission(user.id, "view_clients", undefined, request));

    // NOTE: We use the admin client for provider booking reads.
    // RLS for bookings is intentionally strict and depends on provider<->user links.
    // In the provider portal we already scope by provider_id (resolved server-side)
    // and enforce roles, so using admin here avoids "saved but not visible" issues.
    const supabase = await getSupabaseServer(request);
    const supabaseAdmin = getSupabaseAdmin();
    const { searchParams } = new URL(request.url);

    // Get provider ID
    const providerId = await getProviderIdForUser(user.id, supabase, { request });
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const { scope: calendarScope, staffId: scopeStaffId } = await getCalendarScopeForUser(user.id, request);
    // Server-side calendar_scope=own: keep only bookings where the caller is the
    // booking-level staff or appears on any booking_services line.
    type ScopedBookingShape = {
      staff_id?: string | null;
      booking_services?: Array<{ staff_id?: string | null }> | null;
    };
    const applyCalendarScope = <T,>(rows: T[]): T[] => {
      if (calendarScope === "all" || !scopeStaffId) return rows;
      return rows.filter((row) => {
        const shaped = row as unknown as ScopedBookingShape;
        if (shaped.staff_id === scopeStaffId) return true;
        return filterBookingsByCalendarScope([shaped], calendarScope, scopeStaffId).length > 0;
      });
    };

    const tenantId = await resolveTenantIdWithZaFallback(request);
    const tenantRegion = await getTenantRegionConfig(tenantId);
    const lastResortCurrency = tenantRegion?.defaultCurrency ?? LAST_RESORT_CURRENCY;

    const cacheKey = createBookingsReadCacheKey(
      providerId,
      calendarScope !== "all" && scopeStaffId
        ? `${new URL(request.url).search}#own:${scopeStaffId}`
        : new URL(request.url).search,
    );
    const cachedList = getCachedProviderBookingsList(cacheKey);
    if (cachedList) {
      const scopedCached = redactBookingCustomerContacts(
        applyCalendarScope(cachedList as Booking[]),
        canViewClients,
      );
      const cachedResponse = successResponse(scopedCached as Booking[]);
      cachedResponse.headers.set("Cache-Control", "private, max-age=5, stale-while-revalidate=10");
      return cachedResponse;
    }

    const { timezone: tz } = await getProviderReportContext(supabaseAdmin, providerId);
    const ymdParam = /^\d{4}-\d{2}-\d{2}$/;

    const bookingListSelect = `
        *,
        version,
        customers:users!bookings_customer_id_fkey(id, full_name, email, phone, identity_verified, identity_verification_status),
        locations:provider_locations(id, name, address_line1, city),
        group_bookings!bookings_group_booking_id_fkey(ref_number),
        recurring_appointments!bookings_recurring_series_id_fkey(id, recurrence_rule, start_date, end_date, start_time, frequency, last_booking_date, occurrences, is_active),
        service_packages!bookings_package_id_fkey(id, name),
        booking_services(
          id,
          offering_id,
          staff_id,
          duration_minutes,
          price,
          currency,
          scheduled_start_at,
          scheduled_end_at,
          guest_name,
          customization,
          offering:offerings(
            id,
            title,
            duration_minutes,
            price
          ),
          staff:provider_staff(
            id,
            name,
            role
          )
        ),
        booking_products(
          id,
          product_id,
          product_variant_id,
          quantity,
          unit_price,
          total_price,
          products:products!booking_products_product_id_fkey(id, name, retail_price),
          product_variant:product_variants(id, option_values)
        ),
        custom_offer:custom_offers!bookings_custom_offer_id_fkey(
          id,
          notes,
          request:custom_requests(
            id,
            description
          )
        ),
        additional_charges:additional_charges(
          id,
          amount,
          status
        ),
        ${BOOKING_ADDONS_SELECT}
      `;
    let query = supabaseAdmin
      .from("bookings")
      .select(bookingListSelect)
      .eq("provider_id", providerId)
      // Participant bookings linked to a group are represented by the synthetic
      // group:uuid row built from group_bookings below. Excluding them here
      // prevents each participant from appearing twice in the merged list.
      .is("group_booking_id", null);

    // Apply filters. The same helper is reused when an own-calendar id list
    // has to be loaded in several requests, so each request keeps the same rows.
    const customerId = searchParams.get("customer_id");
    const status = searchParams.get("status");
    const paymentStatus = searchParams.get("payment_status");
    const startDate = searchParams.get("start_date");
    const endDate = searchParams.get("end_date");
    const fromNow = searchParams.get("from_now") === "1";
    const locationId = searchParams.get("location_id");
    const locationTypeFilter = searchParams.get("location_type");
    const searchRaw = searchParams.get("search");
    let listSearchOr: string | null = null;
    if (searchRaw && searchRaw.trim().length > 0) {
      const trimmed = searchRaw.trim();
      const safe = trimmed.replace(/[%_,()]/g, "");
      const bookingCustomerIds = await loadDistinctBookingCustomerIdsForProvider(
        supabaseAdmin,
        providerId,
      );
      const customerIds = await findCustomerIdsByContactSearchAmongIds(
        supabaseAdmin,
        bookingCustomerIds,
        trimmed,
        [],
        { nameOnly: !canViewClients },
      );
      const orClauses: string[] = [`booking_number.ilike.%${safe}%`];
      if (customerIds.length > 0) {
        orClauses.push(
          `customer_id.in.(${customerIds.slice(0, MAX_INLINE_MATCH_IDS).join(",")})`,
        );
      }
      listSearchOr = orClauses.join(",");
    }

    const applyBookingListFilters = <Q extends {
      eq: (column: string, value: string) => Q;
      in: (column: string, values: string[]) => Q;
      gte: (column: string, value: string) => Q;
      lte: (column: string, value: string) => Q;
      or: (filters: string) => Q;
    }>(source: Q): Q => {
      let next = source;
      if (customerId) next = next.eq("customer_id", customerId);
      if (status && status !== "all") {
        if (status.includes(",")) {
          const statuses = [
            ...new Set(
              status
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
                .map(mapStatusToDatabase)
                .filter((s): s is string => s !== null),
            ),
          ];
          if (statuses.length) next = next.in("status", statuses);
        } else {
          const dbStatus = mapStatusToDatabase(status);
          if (dbStatus) next = next.eq("status", dbStatus);
        }
      }
      if (paymentStatus && paymentStatus !== "all") next = next.eq("payment_status", paymentStatus);
      if (startDate && ymdParam.test(startDate.slice(0, 10))) {
        next = next.gte(
          "scheduled_at",
          dateRangeBoundsUtc(startDate.slice(0, 10), startDate.slice(0, 10), tz).fromIso,
        );
      }
      if (endDate && ymdParam.test(endDate.slice(0, 10))) {
        const endYmd = endDate.slice(0, 10);
        next = next.lte("scheduled_at", dateRangeBoundsUtc(endYmd, endYmd, tz).toIso);
      }
      if (fromNow) next = next.gte("scheduled_at", new Date().toISOString());
      if (locationTypeFilter === "at_home") next = next.eq("location_type", "at_home");
      else if (locationId) next = next.or(dashboardBookingLocationOrFilter(locationId));
      if (listSearchOr) next = next.or(listSearchOr);
      return next;
    };
    query = applyBookingListFilters(query);

    let ownBookingIdSlices: string[][] | null = null;
    // calendar_scope=own must narrow rows before the page is cut: clients stop
    // walking pages on a short page, so post-filtering a full page dropped bookings.
    if (calendarScope !== "all" && scopeStaffId) {
      const scopedIds = await loadScopedStaffBookingIds(supabaseAdmin, {
        providerId,
        staffId: scopeStaffId,
        fromIso:
          startDate && ymdParam.test(startDate.slice(0, 10))
            ? dateRangeBoundsUtc(startDate.slice(0, 10), startDate.slice(0, 10), tz).fromIso
            : fromNow
              ? new Date().toISOString()
              : null,
        toIso:
          endDate && ymdParam.test(endDate.slice(0, 10))
            ? dateRangeBoundsUtc(endDate.slice(0, 10), endDate.slice(0, 10), tz).toIso
            : null,
      });
      if (scopedIds) {
        const slices = chunkIds(scopedIds.length > 0 ? scopedIds : ["00000000-0000-0000-0000-000000000000"]);
        if (slices.length === 1) query = query.in("id", slices[0]);
        else ownBookingIdSlices = slices;
      }
    }

    // Pagination: `limit` (max 1000 per request) + `offset` for stable server-side pages.
    // Mobile/provider apps merge multiple pages for the same date/sort filters when needed.
    const limitParam = searchParams.get("limit");
    const offsetParam = searchParams.get("offset");
    let pageOffset = 0;
    let pageLimit: number | null = null;
    if (limitParam) {
      const parsedLimit = Number(limitParam);
      if (Number.isFinite(parsedLimit) && parsedLimit > 0) {
        pageLimit = Math.min(parsedLimit, 1000);
        const parsedOffset = Number(offsetParam ?? NaN);
        if (Number.isFinite(parsedOffset) && parsedOffset >= 0) {
          pageOffset = Math.floor(parsedOffset);
          if (!ownBookingIdSlices) query = query.range(pageOffset, pageOffset + pageLimit - 1);
        } else if (!ownBookingIdSlices) {
          query = query.limit(pageLimit);
        }
      }
    }
    // Group rows are not offset-paginated; merging them into every page duplicated
    // each group across the client's page walk and repeated the payment rollup.
    const includeGroupRows = pageOffset === 0;

    // Note: team_member_id filtering is done client-side in the API client
    // because staff_id is stored in booking_services (child table), not directly in bookings

    const sortParam = (searchParams.get("sort") ?? "").trim();
    const orderParam = (searchParams.get("order") ?? "").trim().toLowerCase();

    let orderColumn: "scheduled_at" | "created_at" = "scheduled_at";
    let ascending = false;

    if (sortParam.toLowerCase().startsWith("created_at")) {
      orderColumn = "created_at";
      if (sortParam.endsWith(":asc") || orderParam === "asc") ascending = true;
      else if (sortParam.endsWith(":desc") || orderParam === "desc") ascending = false;
      else ascending = false; // newest first
    } else {
      orderColumn = "scheduled_at";
      // Legacy: `sort=scheduled_at` alone meant chronological (ascending),
      // matching the provider mobile list default.
      if (
        sortParam === "scheduled_at" ||
        sortParam === "scheduled_at:asc" ||
        orderParam === "asc"
      ) {
        ascending = true;
      } else if (sortParam === "scheduled_at:desc" || orderParam === "desc") {
        ascending = false;
      } else if (!sortParam && !orderParam) {
        ascending = false;
      } else {
        ascending = false;
      }
    }

    let bookings: Array<Record<string, unknown>> | null = null;
    let error: { code?: string; message?: string } | null = null;
    if (ownBookingIdSlices) {
      const indexed: Array<{ id?: string; scheduled_at?: string; created_at?: string }> = [];
      for (const slice of ownBookingIdSlices) {
        const indexedQuery = applyBookingListFilters(
          (supabaseAdmin.from("bookings") as any)
            .select("id, scheduled_at, created_at")
            .eq("provider_id", providerId)
            .is("group_booking_id", null)
            .in("id", slice),
        );
        const indexedResult = await indexedQuery;
        if (indexedResult.error) throw indexedResult.error;
        indexed.push(...((indexedResult.data ?? []) as typeof indexed));
      }
      indexed.sort((a, b) => {
        const left = new Date(String((orderColumn === "created_at" ? a.created_at : a.scheduled_at) ?? 0)).getTime();
        const right = new Date(String((orderColumn === "created_at" ? b.created_at : b.scheduled_at) ?? 0)).getTime();
        if (left !== right) return ascending ? left - right : right - left;
        return String(a.id ?? "").localeCompare(String(b.id ?? ""));
      });
      const pageRows = pageLimit == null ? indexed.slice(pageOffset) : indexed.slice(pageOffset, pageOffset + pageLimit);
      const pageIds = pageRows.map((row) => row.id).filter((id): id is string => Boolean(id));
      const fullRows = pageIds.length
        ? await fetchInIdChunks<Record<string, unknown>>(
            pageIds,
            (slice) =>
              applyBookingListFilters(
                supabaseAdmin
                  .from("bookings")
                  .select(bookingListSelect)
                  .eq("provider_id", providerId)
                  .is("group_booking_id", null)
                  .in("id", slice),
              ),
            { throwOnError: true },
          )
        : [];
      const byId = new Map(fullRows.map((row) => [String(row.id ?? ""), row]));
      bookings = pageIds.map((id) => byId.get(id)).filter((row): row is Record<string, unknown> => Boolean(row));
      error = null;
    } else {
      const pageResult = await query.order(orderColumn, { ascending }).order("id", { ascending });
      bookings = (pageResult.data ?? null) as Array<Record<string, unknown>> | null;
      error = pageResult.error;
    }

    if (error) {
      throw error;
    }

    const pageBookingIds = (bookings || []).map((row: { id?: string }) => String(row.id ?? ""));
    const { fetchTillPaymentKindsByBookingId } = await import("@/lib/payments/till-labels-for-bookings");
    const [pendingWalletGiftByBooking, tillKindsByBooking] = await Promise.all([
      sumPendingWalletGiftByBookingIds(supabaseAdmin, pageBookingIds),
      fetchTillPaymentKindsByBookingId(supabaseAdmin, pageBookingIds),
    ]);

    // Transform to match Booking type
    const transformedBookings = (bookings || []).map((booking: any) => {
      // Transform booking_services to include staff info and guest_name for group bookings
      const services = (booking.booking_services || []).map((bs: any) => {
        const line = mapProviderBookingServiceLineForApi(bs, { listIdFallback: true });
        return {
          ...line,
          duration_minutes: bs.duration_minutes || bs.offering?.duration_minutes || line.duration_minutes,
          price: bs.price || bs.offering?.price || line.price,
          currency: bs.currency || lastResortCurrency,
          staff_name: bs.staff?.name || line.staff_name,
        };
      });

      // Transform booking_products for front desk and calendar display
      const products = (booking.booking_products || []).map((bp: any) => ({
        id: bp.id,
        product_id: bp.product_id,
        product_variant_id: bp.product_variant_id,
        product_variant: bp.product_variant,
        product_name: bp.products?.name || "Product",
        quantity: bp.quantity || 1,
        unit_price: bp.unit_price || bp.products?.retail_price || 0,
        total_price:
          bp.total_price || multiplyMoney(bp.unit_price || bp.products?.retail_price || 0, bp.quantity || 1),
      }));
      const recurringSeries = Array.isArray(booking.recurring_appointments)
        ? booking.recurring_appointments[0]
        : booking.recurring_appointments;
      const unpaidAdditionalCharges = sumUnpaidAdditionalCharges(booking.additional_charges);
      const pendingWalletGift = pendingWalletGiftByBooking.get(String(booking.id ?? "")) ?? 0;
      const outstandingBalance = computeBookingOutstandingDisplay({
        totalAmount: Number(booking.total_amount ?? 0),
        totalPaid: Number(booking.total_paid ?? 0),
        totalRefunded: Number(booking.total_refunded ?? 0),
        walletAmount: Number(booking.wallet_amount ?? 0),
        giftCardAmount: Number(booking.gift_card_amount ?? 0),
        unpaidAdditionalCharges,
        paymentStatus: booking.payment_status,
        pendingWalletGiftAmount: pendingWalletGift,
      });

      // If a booking is stuck in pending_payment but payment is confirmed, normalise
      // the status for this response. This mirrors the detail-endpoint repair so the
      // list card and detail page always agree.
      const _listRawStatus = booking.status as string | undefined;
      const _listPaymentStatus = (booking as Record<string, unknown>).payment_status as
        | string
        | undefined;
      const _listNormalizedStatus =
        _listRawStatus === "pending_payment" &&
        (_listPaymentStatus === "paid" || _listPaymentStatus === "partially_paid")
          ? "pending"
          : (_listRawStatus ?? "pending");

      return {
        id: booking.id,
        booking_number: booking.booking_number,
        customer_id: booking.customer_id,
        version: booking.version || 0,
        provider_id: booking.provider_id,
        status: mapStatusFromDatabase(_listNormalizedStatus),
        /** DB enum so clients can style pending vs confirmed even when `status` is mapped to `booked`. */
        db_status: _listNormalizedStatus,
        location_type: booking.location_type,
        location_id: booking.location_id,
        // Construct address object (include at-home / house-call detail fields for calendar + list UIs)
        address: booking.address_line1
          ? {
              line1: booking.address_line1,
              line2: booking.address_line2,
              city: booking.address_city,
              state: booking.address_state,
              country: booking.address_country,
              postal_code: booking.address_postal_code,
              latitude: booking.address_latitude,
              longitude: booking.address_longitude,
              apartment_unit: booking.apartment_unit,
              building_name: booking.building_name,
              floor_number: booking.floor_number,
              access_codes: booking.access_codes
                ? typeof booking.access_codes === "string"
                  ? JSON.parse(booking.access_codes)
                  : booking.access_codes
                : null,
              parking_instructions: booking.parking_instructions,
              location_landmarks: booking.location_landmarks,
            }
          : null,
        house_call_instructions: booking.house_call_instructions || null,
        scheduled_at: booking.scheduled_at,
        provider_timezone: tz,
        completed_at: booking.completed_at || null,
        cancelled_at: booking.cancelled_at || null,
        cancellation_reason: booking.cancellation_reason || null,
        services: services,
        products: products,
        addons: mapBookingAddonsForApi(
          (booking as { booking_addons?: BookingAddonJoinRow[] }).booking_addons,
        ),
        package_id: booking.package_id || null,
        package_name: (() => {
          const sp = (
            booking as { service_packages?: { name?: string } | Array<{ name?: string }> }
          ).service_packages;
          const one = Array.isArray(sp) ? sp[0] : sp;
          return typeof one?.name === "string" ? one.name : null;
        })(),
        subtotal: booking.subtotal || 0,
        discount_amount: booking.discount_amount || 0,
        discount_code: booking.discount_code || null,
        discount_reason: booking.discount_reason || null,
        tax_amount: booking.tax_amount || 0,
        tax_rate: booking.tax_rate || 0,
        platform_fee_percentage: Number(
          booking.platform_fee_percentage ?? booking.service_fee_percentage ?? 0
        ),
        platform_fee_amount: Number(booking.platform_fee_amount ?? booking.service_fee_amount ?? 0),
        service_fee_percentage: Number(
          booking.service_fee_percentage ?? booking.platform_fee_percentage ?? 0
        ),
        service_fee_amount: Number(booking.service_fee_amount ?? booking.platform_fee_amount ?? 0),
        platform_fee_paid_by: booking.platform_fee_paid_by ?? booking.service_fee_paid_by ?? null,
        service_fee_paid_by: booking.service_fee_paid_by ?? booking.platform_fee_paid_by ?? null,
        tip_amount: booking.tip_amount || 0,
        travel_fee: booking.travel_fee || 0,
        travel_fee_amount: booking.travel_fee || 0,
        ...bookingDepositTravelFields(booking as Record<string, unknown>),
        total_amount: booking.total_amount || 0,
        total_paid: booking.total_paid || 0,
        total_refunded: booking.total_refunded || 0,
        wallet_amount: Number(booking.wallet_amount ?? 0),
        gift_card_amount: Number(booking.gift_card_amount ?? 0),
        loyalty_points_used: Number(
          booking.loyalty_points_used ?? booking.loyalty_points_redeemed ?? 0
        ),
        loyalty_discount_amount: Number(booking.loyalty_discount_amount ?? 0),
        promotion_discount_amount: Number(booking.promotion_discount_amount ?? 0),
        membership_discount_amount: Number(booking.membership_discount_amount ?? 0),
        currency: booking.currency || lastResortCurrency,
        payment_status: booking.payment_status,
        payment_method: null, // payment_method_id is the actual column
        till_payment_kind: tillKindsByBooking.get(String(booking.id ?? "")) ?? null,
        till_payment_label: (() => {
          const kind = tillKindsByBooking.get(String(booking.id ?? ""));
          return kind ? TILL_PAYMENT_LABEL_EN[kind] : null;
        })(),
        outstanding_balance: outstandingBalance,
        pending_wallet_gift_amount: pendingWalletGift,
        additional_charges: booking.additional_charges || [],
        special_requests: booking.special_requests || null,
        loyalty_points_earned: booking.loyalty_points_earned || 0,
        // The appointment sidebar opens straight off this list and writes back
        // whatever it holds — omitting the source here wipes it on the next save.
        referral_source_id: booking.referral_source_id || null,
        custom_offer: booking.custom_offer || null,
        created_at: booking.created_at,
        updated_at: booking.updated_at,
        // Include current_stage for Mangomint-style status/color (client_arrived → WAITING, etc.)
        current_stage: booking.current_stage || null,
        estimated_arrival: (booking as { estimated_arrival?: string | null }).estimated_arrival ?? null,
        customer_running_late_at:
          (booking as { customer_running_late_at?: string | null }).customer_running_late_at ?? null,
        customer_running_late_minutes:
          (booking as { customer_running_late_minutes?: number | null }).customer_running_late_minutes ??
          null,
        provider_late_ack_at:
          (booking as { provider_late_ack_at?: string | null }).provider_late_ack_at ?? null,
        provider_eta_minutes:
          (booking as { provider_eta_minutes?: number | null }).provider_eta_minutes ?? null,
        arrival_otp_pending: Boolean((booking as any).arrival_otp_pending),
        qr_arrival_pending: Boolean((booking as any).qr_arrival_pending),
        arrival_otp_verified: Boolean((booking as any).arrival_otp_verified),
        qr_code_verified: Boolean((booking as any).qr_code_verified),
        // Include joined data for UI convenience (provider portal calendar uses these)
        customers: booking.customers || null,
        locations: booking.locations || null,
        // Flattened convenience fields for the bookings list page
        customer_name: booking.customers?.full_name || null,
        customer_identity_verified: Boolean((booking.customers as any)?.identity_verified),
        location_name: booking.locations?.name || null,
        staff_name: services[0]?.staff_name || null,
        recurring_series_id: booking.recurring_series_id || null,
        is_recurring: Boolean(booking.recurring_series_id || recurringSeries?.id),
        recurring_series: recurringSeries || null,
        recurrence_rule: recurringSeries?.recurrence_rule || null,
        recurrence_start_date: recurringSeries?.start_date || null,
        recurrence_end_date: recurringSeries?.end_date || null,
        recurrence_frequency: recurringSeries?.frequency || null,
        recurrence_last_booking_date: recurringSeries?.last_booking_date || null,
        recurrence_occurrences: recurringSeries?.occurrences || null,
        // Group booking: show on calendar and list
        is_group_booking: Boolean(booking.is_group_booking),
        group_booking_id: booking.group_booking_id || null,
        group_booking_ref: (() => {
          const gb = (
            booking as { group_bookings?: { ref_number?: string } | Array<{ ref_number?: string }> }
          ).group_bookings;
          return Array.isArray(gb) ? (gb[0]?.ref_number ?? null) : (gb?.ref_number ?? null);
        })(),
        provider_form_responses: booking.provider_form_responses ?? null,
        // Booking channel — used for Walk-in / Provider / Online / Custom labeling in UI
        booking_source: (booking as { booking_source?: string | null }).booking_source || null,
      };
    });

    let groupQuery = supabaseAdmin
      .from("group_bookings")
      .select(
        "*, booking_participants(id, participant_name, participant_email, participant_phone, is_primary_contact, service_id, service_name, price, duration_minutes, addons)"
      )
      .eq("provider_id", providerId);

    if (status && status !== "all") {
      const rawStatuses = status.includes(",")
        ? status
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : [status];
      const groupStatuses = [
        ...new Set(
          rawStatuses.flatMap((s) => {
            const db = mapStatusToDatabase(s);
            if (s === "booked" || db === "confirmed") return ["booked", "confirmed"];
            if (s === "started" || db === "in_progress") return ["started", "in_progress"];
            return [s, db].filter((v): v is string => Boolean(v));
          })
        ),
      ];
      if (groupStatuses.length) groupQuery = groupQuery.in("status", groupStatuses);
    }
    if (startDate && ymdParam.test(startDate.slice(0, 10))) {
      const fromIso = dateRangeBoundsUtc(
        startDate.slice(0, 10),
        startDate.slice(0, 10),
        tz
      ).fromIso;
      groupQuery = groupQuery.gte("scheduled_at", fromIso);
    }
    if (endDate && ymdParam.test(endDate.slice(0, 10))) {
      const endYmd = endDate.slice(0, 10);
      groupQuery = groupQuery.lte("scheduled_at", dateRangeBoundsUtc(endYmd, endYmd, tz).toIso);
    }
    if (fromNow) {
      groupQuery = groupQuery.gte("scheduled_at", new Date().toISOString());
    }
    let groupIdSlices: string[][] | null = null;
    if (includeGroupRows && calendarScope !== "all" && scopeStaffId) {
      const groupWindow = {
        fromIso:
          startDate && ymdParam.test(startDate.slice(0, 10))
            ? dateRangeBoundsUtc(startDate.slice(0, 10), startDate.slice(0, 10), tz).fromIso
            : fromNow
              ? new Date().toISOString()
              : null,
        toIso:
          endDate && ymdParam.test(endDate.slice(0, 10))
            ? dateRangeBoundsUtc(endDate.slice(0, 10), endDate.slice(0, 10), tz).toIso
            : null,
      };
      const visibleGroupIds = await visibleGroupBookingIdsForStaff(
        supabaseAdmin,
        providerId,
        scopeStaffId,
        groupWindow,
      );
      const groupSlices = chunkIds(
        visibleGroupIds.length > 0 ? visibleGroupIds : [emptyCalendarScopeId()],
      );
      if (groupSlices.length === 1) groupQuery = groupQuery.in("id", groupSlices[0]);
      else groupIdSlices = groupSlices;
    }
    let groupSearchOr: string | null = null;
    if (locationId) groupQuery = groupQuery.or(dashboardGroupBookingLocationOrFilter(locationId));
    if (includeGroupRows && searchRaw && searchRaw.trim().length > 0) {
      const safe = searchRaw.trim().replace(/[%_,()]/g, "");
      const participantGroupIds = await findGroupBookingIdsByParticipantContactSearch(
        supabaseAdmin,
        providerId,
        searchRaw,
      );
      const orParts = [`ref_number.ilike.%${safe}%`, `title.ilike.%${safe}%`];
      if (participantGroupIds.length > 0) {
        orParts.push(
          `id.in.(${participantGroupIds.slice(0, MAX_INLINE_MATCH_IDS).join(",")})`,
        );
      }
      groupSearchOr = orParts.join(",");
      groupQuery = groupQuery.or(groupSearchOr);
    }
    let groupRows: any[] = [];
    let groupErr: { code?: string; message?: string } | null = null;
    if (includeGroupRows && groupIdSlices) {
      const merged: Array<{ id?: string; scheduled_at?: string; created_at?: string }> = [];
      for (const slice of groupIdSlices) {
        let sliceQuery = supabaseAdmin
          .from("group_bookings")
          .select("id, scheduled_at, created_at")
          .eq("provider_id", providerId)
          .in("id", slice);
        if (status && status !== "all") {
          const rawStatuses = status.includes(",")
            ? status.split(",").map((s) => s.trim()).filter(Boolean)
            : [status];
          const groupStatuses = [
            ...new Set(
              rawStatuses.flatMap((s) => {
                const db = mapStatusToDatabase(s);
                if (s === "booked" || db === "confirmed") return ["booked", "confirmed"];
                if (s === "started" || db === "in_progress") return ["started", "in_progress"];
                return [s, db].filter((v): v is string => Boolean(v));
              }),
            ),
          ];
          if (groupStatuses.length) sliceQuery = sliceQuery.in("status", groupStatuses);
        }
        if (startDate && ymdParam.test(startDate.slice(0, 10))) {
          sliceQuery = sliceQuery.gte(
            "scheduled_at",
            dateRangeBoundsUtc(startDate.slice(0, 10), startDate.slice(0, 10), tz).fromIso,
          );
        }
        if (endDate && ymdParam.test(endDate.slice(0, 10))) {
          const endYmd = endDate.slice(0, 10);
          sliceQuery = sliceQuery.lte("scheduled_at", dateRangeBoundsUtc(endYmd, endYmd, tz).toIso);
        }
        if (fromNow) sliceQuery = sliceQuery.gte("scheduled_at", new Date().toISOString());
        if (locationId) sliceQuery = sliceQuery.or(dashboardGroupBookingLocationOrFilter(locationId));
        if (groupSearchOr) sliceQuery = sliceQuery.or(groupSearchOr);
        const sliceResult = await sliceQuery;
        if (sliceResult.error) {
          groupErr = sliceResult.error;
          break;
        }
        merged.push(...(sliceResult.data ?? []));
      }
      merged.sort((a, b) => {
        const left = new Date(String(a?.[orderColumn] ?? 0)).getTime();
        const right = new Date(String(b?.[orderColumn] ?? 0)).getTime();
        if (left !== right) return ascending ? left - right : right - left;
        return String(a.id ?? "").localeCompare(String(b.id ?? ""));
      });
      const pageIds = merged
        .slice(0, 500)
        .map((row) => row.id)
        .filter((id): id is string => Boolean(id));
      let fullRows: Record<string, unknown>[] = [];
      if (pageIds.length) {
        try {
          fullRows = await fetchInIdChunks<Record<string, unknown>>(
            pageIds,
            (slice) =>
              supabaseAdmin
                .from("group_bookings")
                .select(
                  "*, booking_participants(id, participant_name, participant_email, participant_phone, is_primary_contact, service_id, service_name, price, duration_minutes, addons)",
                )
                .eq("provider_id", providerId)
                .in("id", slice),
            { throwOnError: true },
          );
        } catch (err) {
          groupErr = { message: err instanceof Error ? err.message : "Failed to load group rows" };
          fullRows = [];
        }
      }
      const order = new Map(pageIds.map((id, index) => [id, index]));
      fullRows.sort((a, b) => (order.get(String(a.id ?? "")) ?? 0) - (order.get(String(b.id ?? "")) ?? 0));
      groupRows = fullRows;
    } else if (includeGroupRows) {
      const groupResult = await groupQuery.order(orderColumn, { ascending }).order("id", { ascending: true }).limit(500);
      groupRows = groupResult.data ?? [];
      groupErr = groupResult.error;
    }
    if (groupErr && !["42P01", "42703"].includes(groupErr.code ?? "")) {
      console.warn("[GET /api/provider/bookings] Failed to merge group bookings:", groupErr);
    }

    const groupStaffIds = [
      ...new Set((groupRows ?? []).map((g: any) => g.staff_id).filter(Boolean)),
    ];
    const groupLocationIds = [
      ...new Set((groupRows ?? []).map((g: any) => g.location_id).filter(Boolean)),
    ];
    const groupIds = (groupRows ?? []).map((g: any) => g.id).filter(Boolean);
    if (groupIds.length > 0) {
      const { repairUnpaidProviderGroupChildTotals } = await import(
        "@/lib/bookings/create-group-participant-booking"
      );
      await Promise.all(
        groupIds.map((groupId: string) =>
          repairUnpaidProviderGroupChildTotals(supabaseAdmin, groupId).catch((repairErr) => {
            console.warn("[provider bookings] group total repair failed", repairErr);
          }),
        ),
      );
    }
    const [groupStaffRes, groupLocRes, groupChildBookingsRes] = await Promise.all([
      groupStaffIds.length
        ? supabaseAdmin.from("provider_staff").select("id, name").in("id", groupStaffIds)
        : Promise.resolve({ data: [] as any[] }),
      groupLocationIds.length
        ? supabaseAdmin
            .from("provider_locations")
            .select("id, name, address_line1, city")
            .in("id", groupLocationIds)
        : Promise.resolve({ data: [] as any[] }),
      groupIds.length
        ? fetchInIdChunks<any>(groupIds, (slice) =>
            supabaseAdmin
              .from("bookings")
              .select(
                "id, group_booking_id, total_amount, total_paid, total_refunded, wallet_amount, gift_card_amount, payment_status, tip_amount, status, booking_services(staff_id), additional_charges(amount,status)"
              )
              .eq("provider_id", providerId)
              .in("group_booking_id", slice),
          ).then((data) => ({ data }))
        : Promise.resolve({ data: [] as any[] }),
    ]);
    const groupStaffName = new Map((groupStaffRes.data ?? []).map((s: any) => [s.id, s.name]));
    const groupLocation = new Map((groupLocRes.data ?? []).map((l: any) => [l.id, l]));
    const groupPaymentById = new Map<
      string,
      {
        totalAmount: number;
        totalPaid: number;
        totalRefunded: number;
        walletGiftCoverage: number;
        coverage: number;
        balanceDue: number;
        tipAmount: number;
        paymentStatus: string;
        hasRefundStatus: boolean;
      }
    >();
    const pendingWalletGiftByChild = await sumPendingWalletGiftByBookingIds(
      supabaseAdmin,
      (groupChildBookingsRes.data ?? []).map((row: { id?: string }) => String(row.id ?? "")),
    );
    for (const child of groupChildBookingsRes.data ?? []) {
      if (!child.group_booking_id || ["cancelled", "no_show"].includes(String(child.status ?? "")))
        continue;
      const prev = groupPaymentById.get(child.group_booking_id) ?? {
        totalAmount: 0,
        totalPaid: 0,
        totalRefunded: 0,
        walletGiftCoverage: 0,
        coverage: 0,
        balanceDue: 0,
        tipAmount: 0,
        paymentStatus: "pending",
        hasRefundStatus: false,
      };
      const childPaymentStatus = String(child.payment_status ?? "");
      const paidAfterRefunds = Math.max(
        0,
        subtractMoney(Number(child.total_paid ?? 0), Number(child.total_refunded ?? 0))
      );
      const walletGiftCoverage =
        addMoney(Number(child.wallet_amount ?? 0), Number(child.gift_card_amount ?? 0));
      const childCoverage = Math.max(paidAfterRefunds, walletGiftCoverage);
      const childUnpaidCharges = sumUnpaidAdditionalCharges(child.additional_charges);
      const childTotal = Number(child.total_amount ?? 0);
      const childBalanceDue = computeBookingOutstandingDisplay({
        totalAmount: childTotal,
        totalPaid: Number(child.total_paid ?? 0),
        totalRefunded: Number(child.total_refunded ?? 0),
        walletAmount: Number(child.wallet_amount ?? 0),
        giftCardAmount: Number(child.gift_card_amount ?? 0),
        unpaidAdditionalCharges: childUnpaidCharges,
        paymentStatus: child.payment_status ?? null,
        pendingWalletGiftAmount: pendingWalletGiftByChild.get(String(child.id ?? "")) ?? 0,
      });
      groupPaymentById.set(child.group_booking_id, {
        totalAmount: addMoney(addMoney(prev.totalAmount, childTotal), childUnpaidCharges),
        totalPaid: addMoney(prev.totalPaid, Number(child.total_paid ?? 0)),
        totalRefunded: addMoney(prev.totalRefunded, Number(child.total_refunded ?? 0)),
        walletGiftCoverage: addMoney(prev.walletGiftCoverage, walletGiftCoverage),
        coverage: addMoney(prev.coverage, childCoverage),
        balanceDue: addMoney(prev.balanceDue, childBalanceDue),
        tipAmount: addMoney(prev.tipAmount, Math.max(0, Number(child.tip_amount ?? 0))),
        paymentStatus: prev.paymentStatus,
        hasRefundStatus:
          prev.hasRefundStatus ||
          childPaymentStatus === "partially_refunded" ||
          childPaymentStatus === "refunded" ||
          Number(child.total_refunded ?? 0) > 0,
      });
    }

    const transformedGroups = (groupRows ?? []).map((group: any) => {
      const participants = Array.isArray(group.booking_participants)
        ? group.booking_participants
        : [];
      const primary = participants.find((p: any) => p.is_primary_contact) ?? participants[0] ?? {};
      const firstParticipantService =
        participants.find((p: any) => p.service_id || p.service_name) ?? {};
      const serviceId = firstParticipantService.service_id || group.service_id || "";
      const serviceName =
        firstParticipantService.service_name ||
        group.service_name ||
        group.title ||
        "Group booking";
      const participantTotal = participants.reduce(
        (sum: number, p: any) => addMoney(sum, Number(p.price) || 0),
        0
      );
      const productRows = Array.isArray(group.products) ? group.products : [];
      const products = productRows.map((p: any, idx: number) => ({
        id: p.id ?? `${group.id}-product-${idx}`,
        product_id: p.product_id ?? p.productId ?? null,
        product_variant_id: p.product_variant_id ?? p.productVariantId ?? null,
        product_variant:
          p.product_variant_id || p.productVariantId
            ? {
                option_values:
                  p.product_variant_name || p.productVariantName
                    ? { option: p.product_variant_name ?? p.productVariantName }
                    : {},
              }
            : null,
        product_name: p.product_name ?? p.productName ?? "Product",
        quantity: Number(p.quantity ?? 1) || 1,
        unit_price: Number(p.unit_price ?? p.unitPrice ?? 0) || 0,
        total_price:
          Number(p.total_price ?? p.totalPrice ?? 0) ||
          multiplyMoney(Number(p.unit_price ?? p.unitPrice ?? 0) || 0, Number(p.quantity ?? 1) || 1),
      }));
      const productTotal = products.reduce(
        (sum: number, p: any) => addMoney(sum, Number(p.total_price) || 0),
        0
      );
      const total =
        Number(group.total_price ?? 0) ||
        addMoney(addMoney(participantTotal, productTotal), Number(group.travel_fee) || 0);
      const payment = groupPaymentById.get(group.id) ?? {
        totalAmount: 0,
        totalPaid: 0,
        totalRefunded: 0,
        walletGiftCoverage: 0,
        coverage: 0,
        balanceDue: 0,
        tipAmount: 0,
        paymentStatus: "pending",
        hasRefundStatus: false,
      };
      const balanceDue = Math.max(
        0,
        payment.totalAmount > 0 ? payment.balanceDue : subtractMoney(total, payment.coverage)
      );
      const displayTotal = payment.totalAmount > 0 ? Math.max(total, payment.totalAmount) : total;
      const groupPaymentStatus =
        payment.hasRefundStatus &&
        payment.totalPaid > 0 &&
        payment.totalRefunded >= payment.totalPaid - 0.01
          ? "refunded"
          : payment.hasRefundStatus
            ? "partially_refunded"
            : displayTotal > 0 && balanceDue <= 0
              ? "paid"
              : payment.totalPaid > 0 || payment.walletGiftCoverage > 0
                ? "partially_paid"
                : "pending";
      const staffName = group.staff_id ? (groupStaffName.get(group.staff_id) ?? null) : null;
      const loc = group.location_id ? (groupLocation.get(group.location_id) ?? null) : null;
      const childRows = (groupChildBookingsRes.data ?? []).filter(
        (child: { group_booking_id?: string | null }) => child.group_booking_id === group.id,
      );
      const childServiceStaff = childRows.flatMap(
        (child: {
          staff_id?: string | null;
          booking_services?: Array<{ staff_id?: string | null }> | null;
        }) => [
          ...(child.staff_id ? [{ staff_id: child.staff_id }] : []),
          ...((child.booking_services ?? []).map((line) => ({ staff_id: line.staff_id ?? null }))),
        ],
      );
      return {
        id: `group:${group.id}`,
        staff_id: group.staff_id || null,
        booking_services: [
          ...(group.staff_id ? [{ staff_id: group.staff_id }] : []),
          ...childServiceStaff,
        ],
        group_booking_id: group.id,
        booking_number: group.ref_number || group.id,
        customer_id: null,
        version: 0,
        provider_id: group.provider_id,
        status: mapStatusFromDatabase(
          group.status === "started"
            ? "in_progress"
            : group.status === "booked"
              ? "confirmed"
              : group.status
        ),
        db_status:
          group.status === "started"
            ? "in_progress"
            : group.status === "booked"
              ? "confirmed"
              : group.status,
        location_type: group.location_type || "at_salon",
        location_id: group.location_id,
        address: group.address_line1
          ? {
              line1: group.address_line1,
              city: group.address_city,
              state: group.address_state,
              country: group.address_country,
              postal_code: group.address_postal_code,
              latitude: group.address_latitude,
              longitude: group.address_longitude,
            }
          : null,
        scheduled_at: group.scheduled_at,
        provider_timezone: tz,
        completed_at: null,
        cancelled_at: null,
        cancellation_reason: null,
        services: [
          {
            id: serviceId || group.id,
            offering_id: serviceId || null,
            staff_id: group.staff_id || null,
            staff_name: staffName,
            name: serviceName,
            offering_name: serviceName,
            service_name: serviceName,
            duration_minutes: Number(group.duration_minutes) || 60,
            price: participantTotal || total,
            currency: lastResortCurrency,
            scheduled_start_at: group.scheduled_at,
            scheduled_end_at: null,
            guest_name: primary.participant_name || null,
          },
        ],
        products,
        addons: [],
        package_id: group.package_id || null,
        package_name: null,
        subtotal: Math.max(0, subtractMoney(displayTotal, Number(group.travel_fee) || 0)),
        discount_amount: 0,
        discount_code: null,
        discount_reason: null,
        tax_amount: 0,
        tax_rate: 0,
        service_fee_percentage: 0,
        service_fee_amount: 0,
        tip_amount: Math.max(0, Number(payment.tipAmount ?? 0)),
        total_amount: displayTotal,
        total_paid: payment.totalPaid,
        total_refunded: payment.totalRefunded,
        wallet_amount: Math.max(0, payment.walletGiftCoverage),
        gift_card_amount: 0,
        balance_due: balanceDue,
        currency: lastResortCurrency,
        payment_status: groupPaymentStatus,
        outstanding_balance: balanceDue,
        payment_method: null,
        special_requests: group.notes || null,
        loyalty_points_earned: 0,
        travel_fee: Number(group.travel_fee) || 0,
        created_at: group.created_at,
        updated_at: group.updated_at,
        current_stage: null,
        customers: {
          id: null,
          full_name: primary.participant_name || group.title || "Group booking",
          email: primary.participant_email || null,
          phone: primary.participant_phone || null,
        },
        locations: loc,
        customer_name: primary.participant_name || group.title || "Group booking",
        location_name: loc?.name || null,
        staff_name: staffName,
        is_group_booking: true,
        group_booking_ref: group.ref_number || null,
        provider_form_responses: null,
        participant_phones: [
          ...new Set(
            participants
              .map((p: { participant_phone?: string | null }) =>
                typeof p.participant_phone === "string" ? p.participant_phone.trim() : "",
              )
              .filter(Boolean),
          ),
        ],
        // Channel tag so UI can render a "Group" chip without guessing
        booking_source: "group_booking",
      };
    });

    const mergedBookings = [...transformedBookings, ...transformedGroups].sort((a: any, b: any) => {
      const aTime = new Date(a.scheduled_at ?? 0).getTime();
      const bTime = new Date(b.scheduled_at ?? 0).getTime();
      return ascending ? aTime - bTime : bTime - aTime;
    });

    const scopedBookings = applyCalendarScope(mergedBookings);

    setCachedProviderBookingsList(cacheKey, mergedBookings as unknown as Booking[]);

    const response = successResponse(
      redactBookingCustomerContacts(scopedBookings, canViewClients) as unknown as Booking[],
    );

    // Add cache headers for faster subsequent requests (5 seconds)
    response.headers.set("Cache-Control", "private, max-age=5, stale-while-revalidate=10");

    return response;
  } catch (error) {
    console.error("[GET /api/provider/bookings]", error);
    return handleApiError(error, "Failed to fetch bookings");
  }
}

/**
 * POST /api/provider/bookings
 *
 * Create a new booking/appointment
 */
async function handleCreateProviderBooking(request: NextRequest) {
  try {
    // Check permission to create appointments
    const permissionCheck = await requirePermission("create_appointments", request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;

    const supabase = await getSupabaseServer(request);
    const supabaseAdmin = getSupabaseAdmin(); // Use admin client to bypass RLS
    const body = await request.json();
    const providerFormResponses = parseProviderFormResponses(
      (body as { provider_form_responses?: unknown }).provider_form_responses
    );

    // Get provider ID
    const providerId = await getProviderIdForUser(user.id, supabase, { request });
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const tenantId = await resolveTenantIdWithZaFallback(request);
    const tenantRegion = await getTenantRegionConfig(tenantId);
    const lastResortCurrency = tenantRegion?.defaultCurrency ?? LAST_RESORT_CURRENCY;

    if (body.payment_method === "card") {
      const manualCardEnabled = await isFeatureEnabledServer(
        FEATURE_FLAG_KEYS.PAYMENT_MANUAL_CARD,
        tenantId,
      );
      if (!manualCardEnabled) {
        body.payment_method = "cash";
      }
    }

    const { timezone: providerTimezone } = await getProviderReportContext(supabaseAdmin, providerId);

    if (Array.isArray(body.services) && body.services.length > 0) {
      body.services = await resolveCustomServicesInBookingBody(
        supabaseAdmin,
        providerId,
        lastResortCurrency,
        body.services,
      );
    }

    invalidateProviderBookingsReadCache(providerId);

    // Check booking limits
    const bookingAccess = await checkBookingLimitsFeatureAccess(providerId, supabase);
    if (bookingAccess.enabled && bookingAccess.maxBookingsPerMonth) {
      const { data: tzRow } = await supabaseAdmin
        .from("providers")
        .select("timezone")
        .eq("id", providerId)
        .maybeSingle();
      const tz = resolveTz((tzRow as { timezone?: string | null } | null)?.timezone);
      const monthStartUtc = fromBusinessTime(startOfDay(startOfMonth(nowInTz(tz))), tz);

      const { data: bookingsThisMonth } = await supabaseAdmin
        .from("bookings")
        .select("id")
        .eq("provider_id", providerId)
        .gte("created_at", monthStartUtc.toISOString());

      if ((bookingsThisMonth?.length || 0) >= bookingAccess.maxBookingsPerMonth) {
        const used = bookingsThisMonth?.length || 0;
        const cap = bookingAccess.maxBookingsPerMonth;
        return errorResponse(
          formatLimitUpgradeMessage(
            {
              canProceed: false,
              reason: "Monthly booking limit reached",
              currentCount: used,
              limitValue: cap,
              planName: "",
              isUnlimited: false,
            },
            "bookings",
          ),
          "LIMIT_REACHED",
          403
        );
      }
    }

    // Validate required provider forms when responses are provided.
    // Provider-created walk-ins may legitimately omit forms, so we only
    // validate when at least one response was actually submitted — matching
    // the same rule enforced for customer-facing paths.
    if (providerFormResponses && Object.keys(providerFormResponses).length > 0) {
      const { data: activeForms } = await supabaseAdmin
        .from("provider_forms")
        .select("id, title, is_required, provider_form_fields(id, name, field_type, is_required)")
        .eq("provider_id", providerId)
        .eq("is_active", true);

      const formsWithFields = ((activeForms as Array<{
        id: string; title: string; is_required: boolean;
        provider_form_fields: Array<{ id: string; name: string; field_type: string; is_required: boolean }>;
      }> | null) ?? []).map((f) => ({ ...f, fields: f.provider_form_fields }));

      const missing = getMissingRequiredProviderFormField(formsWithFields, providerFormResponses as Record<string, Record<string, string | number | boolean | null>>);
      if (missing) {
        return errorResponse(
          `Please complete the required form: "${missing.formTitle}" (${missing.fieldName}).`,
          "PROVIDER_FORM_REQUIRED",
          400,
        );
      }
    }

    // Determine booking source. Only actual walk-ins should be 'walk_in';
    // other provider-created bookings should be 'provider' so payout/reporting
    // logic can distinguish platform-mediated from in-person revenue correctly.
    const bookingSource = body.booking_source || "provider";

    // Determine appointment status based on provider settings and booking source.
    const finalStatus = await determineAppointmentStatusFromDB(
      supabaseAdmin,
      providerId,
      body.status,
      { bookingSource },
    );

    // customer_id is REQUIRED, so we must always have one
    let customerId = body.customer_id;

    if (!customerId) {
      // Check if customer exists by email or phone (use admin client to bypass RLS)
      if (body.customer_email) {
        const { data: existingCustomer } = await supabaseAdmin
          .from("users")
          .select("id")
          .eq("email", body.customer_email)
          .maybeSingle();

        if (existingCustomer) {
          customerId = existingCustomer.id;
        }
      }

      if (!customerId && body.customer_phone) {
        const byPhone = await resolveUserIdByPhoneCandidates(
          supabaseAdmin,
          body.customer_phone,
          tenantRegion?.phoneCountryCode ?? "+27",
        );
        if (byPhone) customerId = byPhone;
      }

      if (!customerId) {
        if (!body.customer_name) {
          return errorResponse(
            "Customer name is required for walk-in appointments",
            "WALK_IN_NAME_REQUIRED",
            422
          );
        }

        const shadowResult = await createOrResolveShadowCustomer({
          supabaseAdmin,
          fullName: body.customer_name,
          email: body.customer_email,
          phone: body.customer_phone,
          phoneCountryCode: (tenantRegion?.phoneCountryCode ?? "+27").replace(/^\+/, ""),
          providerId,
          shadowSource: "provider_booking",
          createdByUserId: user.id,
        });

        if (shadowResult.ok === false) {
          return errorResponse(
            shadowResult.message,
            shadowResult.code === "USER_CREATE_ERROR" ? "WALK_IN_AUTH_FAILED" : shadowResult.code,
            422
          );
        }

        customerId = shadowResult.customerId;
      }
    }

    if (!customerId) {
      return errorResponse(
        "Customer ID is required but could not be determined. Please select an existing customer or provide a name for a walk-in.",
        "CUSTOMER_ID_REQUIRED",
        422
      );
    }

    if (body.location_type === "at_home") {
      const addrLine = body.address?.line1 || body.address_line1;
      if (!addrLine || !String(addrLine).trim()) {
        return NextResponse.json(
          { error: "A service address is required for at-home bookings" },
          { status: 400 }
        );
      }
    }

    // Booking numbers are assigned by DB trigger `set_booking_number` →
    // `generate_booking_number()` (BTN-… format). Do **not** generate
    // client-side BK#### sequences here: they race under concurrent group
    // participant creates and break once any booking uses BTN-… (parseInt
    // on legacy BK logic → NaN → duplicate `bookings_tenant_id_booking_number_key`).

    const { data: providerTaxRow } = await supabaseAdmin
      .from("providers")
      .select("tenant_id, tax_rate_percent, tax_inclusive, is_vat_registered, vat_number")
      .eq("id", providerId)
      .maybeSingle();
    const resolvedVat = await resolveProviderVat(supabaseAdmin, {
      tax_rate_percent: providerTaxRow?.tax_rate_percent ?? null,
      tax_inclusive: providerTaxRow?.tax_inclusive ?? null,
      is_vat_registered: providerTaxRow?.is_vat_registered ?? null,
      vat_number: providerTaxRow?.vat_number ?? null,
      tenant_id: providerTaxRow?.tenant_id ?? null,
      tax_rate_override_percent: null,
    });
    if (resolvedVat.registered && resolvedVat.source === "none") {
      return errorResponse(
        "This provider is VAT registered but no country VAT rate is configured.",
        "VAT_RATE_UNAVAILABLE",
        503,
      );
    }
    const effectiveTaxRate = resolvedVat.ratePercent;
    const taxInclusive = resolvedVat.inclusive;

    // Determine location_id: use provided value, or default to provider's first salon location for at_salon bookings
    // Only salon locations (location_type = 'salon') accept at_salon/walk-in; base-only is for distance/travel.
    let locationId = body.location_id || null;
    if (body.location_type === "at_salon" || !body.location_type) {
      const { data: salonLocations } = await supabaseAdmin
        .from("provider_locations")
        .select("id, location_type")
        .eq("provider_id", providerId)
        .eq("is_active", true)
        .order("is_primary", { ascending: false })
        .order("created_at", { ascending: true });

      const firstSalon = salonLocations?.find(
        (l: { location_type?: string }) => (l.location_type || "salon") === "salon"
      );
      if (!locationId) {
        if (firstSalon) locationId = firstSalon.id;
      } else {
        // If client (e.g. provider app) sent a location_id that is base-only, use first salon instead
        const chosen = salonLocations?.find((l: { id: string }) => l.id === locationId);
        if (chosen && (chosen as { location_type?: string }).location_type === "base") {
          locationId = firstSalon?.id ?? locationId;
        }
      }
    }
    if (body.location_type === "at_home") {
      locationId = null;
    }

    // Referral source (where did this client come from?) — must belong to this provider
    const referralWarnings: string[] = [];
    let referralSourceId: string | null = body.referral_source_id ?? null;
    if (referralSourceId) {
      const { data: src } = await supabaseAdmin
        .from("referral_sources")
        .select("id")
        .eq("id", referralSourceId)
        .eq("provider_id", providerId)
        .eq("is_active", true)
        .maybeSingle();
      if (!src) {
        // Don't fail the booking over an attribution field (the source may have
        // been deactivated mid-session), but say so — silently dropping it makes
        // the provider believe a source was captured when it wasn't.
        referralSourceId = null;
        referralWarnings.push(
          "The selected client source is no longer available, so the booking was saved without it.",
        );
      }
    }

    const isWalkIn = bookingSource === "walk_in";

    const numOrNull = (v: unknown): number | null => {
      if (v == null || v === "") return null;
      const n = typeof v === "number" ? v : Number(v);
      return Number.isFinite(n) ? n : null;
    };
    const bodyLat = numOrNull(
      (body as { address_latitude?: unknown }).address_latitude ??
        (body as { address?: { latitude?: unknown; lat?: unknown } }).address?.latitude ??
        (body as { address?: { lat?: unknown } }).address?.lat
    );
    const bodyLng = numOrNull(
      (body as { address_longitude?: unknown }).address_longitude ??
        (body as { address?: { longitude?: unknown; lng?: unknown } }).address?.longitude ??
        (body as { address?: { lng?: unknown } }).address?.lng
    );

    // Server-side pricing recomputation to prevent client-trusted totals from causing incorrect records.
    // Handles both tax-inclusive (SA VAT model: prices already include tax) and tax-exclusive modes.
    const servicesSubtotal = Array.isArray(body.services)
      ? body.services.reduce((sum: number, svc: any) => addMoney(sum, Number(svc.price) || 0), 0)
      : 0;
    const explicitAddonsSubtotal = sumExplicitProviderAddonsSubtotal(body.addons);
    const addOnIdsFromServices = Array.isArray(body.services)
      ? [
          ...new Set(
            body.services
              .flatMap((svc: any) => (Array.isArray(svc.add_on_ids) ? svc.add_on_ids : []))
              .filter((id: unknown): id is string => typeof id === "string" && id.trim().length > 0)
              .map((id: string) => id.trim())
          ),
        ]
      : [];
    // An empty `addons: []` is "no explicit add-on lines", not "add-ons are free":
    // clients that send both shapes would otherwise zero out add-ons that
    // `services[].add_on_ids` still books and charges for.
    const hasExplicitAddonLines = Array.isArray(body.addons) && body.addons.length > 0;
    let serviceAddOnsSubtotal = 0;
    if (!hasExplicitAddonLines && addOnIdsFromServices.length > 0) {
      const { data: addOnPriceRows, error: addOnPriceError } = await supabaseAdmin
        .from("offerings")
        .select("id, price")
        .in("id", addOnIdsFromServices);
      if (addOnPriceError) {
        console.warn(
          "[provider/bookings] Could not resolve add-on prices for subtotal recomputation:",
          addOnPriceError
        );
      }
      serviceAddOnsSubtotal = (addOnPriceRows ?? []).reduce(
        (sum: number, row: any) => addMoney(sum, Number(row.price) || 0),
        0
      );
    }
    const addonsSubtotal = hasExplicitAddonLines
      ? explicitAddonsSubtotal
      : serviceAddOnsSubtotal;
    if (shouldRejectProductOnlyProviderBooking(body as Record<string, unknown>)) {
      return errorResponse(
        "Product-only sales are not appointment bookings. Use the product sale checkout so stock, receipts, and end-of-day reporting stay consistent.",
        "UNSUPPORTED_PRODUCT_ONLY_BOOKING",
        422
      );
    }
    const productValidation = await validateProviderBookingProducts(
      supabaseAdmin,
      providerId,
      Array.isArray(body.products) ? body.products : []
    );
    if (productValidation.ok === false) {
      return errorResponse(
        productValidation.message,
        productValidation.code,
        productValidation.code === "PRODUCT_VALIDATION_FAILED" ? 503 : 400
      );
    }
    const validatedProducts = productValidation.products;
    const productsSubtotal = validatedProducts.reduce(
      (sum, product) => addMoney(sum, product.totalPrice),
      0
    );
    const computedLineSubtotal = addMoney(addMoney(servicesSubtotal, addonsSubtotal), productsSubtotal);
    const serverSubtotal =
      computedLineSubtotal > 0 ? computedLineSubtotal : Number(body.subtotal) || 0;
    const explicitMembershipDiscount = Math.max(
      0,
      Number((body as { membership_discount_amount?: unknown }).membership_discount_amount) || 0
    );
    const normalizedDiscounts = normalizeProviderCreateDiscounts({
      discountAmount: Number(body.discount_amount) || 0,
      promotionDiscountAmount: Number(body.promotion_discount_amount) || 0,
      membershipDiscountAmount: explicitMembershipDiscount,
      discountCode: typeof body.discount_code === "string" ? body.discount_code : null,
    });
    let serverDiscountAmount = normalizedDiscounts.discountAmount;
    // §Provider-promo (audit 2026-06): the code-based promotion discount is
    // re-resolved server-side below (never trusted from the client). The manual
    // provider discount (`discount_amount` + reason) remains a staff-authorized
    // input.
    let serverPromotionDiscountAmount = 0;
    let serverPromotionId: string | null = null;
    // Catalog package: validate lines against `service_package_items`, then discount SERVICES-only
    // subtotal (matches public `validate-booking.ts`).
    const bookingLocationTypeForPkg = body.location_type || "at_salon";
    if (body.package_id) {
      const svcForPkg = Array.isArray(body.services)
        ? (
            body.services as Array<{
              offering_id?: string;
              service_id?: string;
              serviceId?: string;
            }>
          )
            .map((s) => ({
              offering_id: s.offering_id ?? s.service_id ?? s.serviceId ?? "",
            }))
            .filter((s) => s.offering_id.length > 0)
        : [];
      const prodForPkg = Array.isArray(body.products)
        ? (body.products as Array<Record<string, unknown>>)
            .map((p) => ({
              product_id: String(p.product_id ?? p.productId ?? ""),
              product_variant_id: (p.product_variant_id ?? p.productVariantId ?? null) as
                | string
                | null,
              quantity: Math.max(1, Math.floor(Number(p.quantity) || 1)),
            }))
            .filter((p) => p.product_id.length > 0)
        : [];

      const pv = await validateProviderCatalogPackageMatch({
        supabaseAdmin,
        providerId,
        packageId: body.package_id as string,
        locationType: bookingLocationTypeForPkg,
        locationId,
        services: svcForPkg,
        products: prodForPkg,
      });
      if (pv.ok === false) {
        return errorResponse(pv.message, pv.code, 400);
      }
      const packageDiscount = computeCatalogPackageServiceDiscount(pv.pkg, servicesSubtotal);
      serverDiscountAmount = Math.max(serverDiscountAmount, packageDiscount);
    }

    // §Provider-audit 2026-05: auto-apply membership benefits so a provider
    // booking a service for a salon member gets the same discount the public
    // checkout would. Without this, members were being silently overcharged
    // when their stylist created the booking from the provider app.
    const bookingLocationType = body.location_type || "at_salon";
    let serverTravelFee = 0;
    let serverTravelBufferMinutes: number | null = null;
    let travelFeeQuoted = 0;
    let travelFeeOverrideReason = "";
    let serviceAreaOverrideApplied = false;
    let serviceAreaOverrideReason = "";
    if (bookingLocationType === "at_home") {
      const serviceAreaOverride =
        (body as { service_area_override?: boolean }).service_area_override === true;
      const overrideReason =
      typeof (body as { service_area_override_reason?: unknown }).service_area_override_reason ===
      "string"
        ? String((body as { service_area_override_reason?: string }).service_area_override_reason).trim()
        : "";
    if (serviceAreaOverride) {
      const canOverride = await hasPermission(user.id, "edit_appointments", undefined, request);
      if (!canOverride) {
        return errorResponse(
          "You do not have permission to override the service area.",
          "FORBIDDEN",
          403,
        );
      }
      if (!overrideReason) {
        return errorResponse("A reason is required to override the service area.", "VALIDATION_ERROR", 400);
      }
    }
    const travelResolved = await resolveProviderAtHomeTravel(
      supabaseAdmin,
      providerId,
      {
        line1: String(body.address?.line1 || body.address_line1 || ""),
        city: body.address?.city || body.address_city,
        state: body.address?.state || body.address_state,
        country: body.address?.country || body.address_country,
        postal_code: body.address?.postal_code || body.address_postal_code,
        latitude: bodyLat,
        longitude: bodyLng,
      },
      { serviceAreaOverride, overrideReason },
    );
    if (travelResolved.ok === false) {
      return errorResponse(
        travelResolved.reason,
        travelResolved.errorCode,
        travelResolved.errorCode === "SERVICE_UNAVAILABLE" ? 503 : 400,
      );
    }
      travelFeeQuoted = travelResolved.quote.travelFee;
      serverTravelFee = travelFeeQuoted;
      serverTravelBufferMinutes = travelResolved.quote.bufferMinutes ?? null;
      serviceAreaOverrideApplied = travelResolved.overrideApplied;
      serviceAreaOverrideReason = overrideReason;

      const feeOverride = (body as { travel_fee_override?: unknown }).travel_fee_override as
        | { amount?: unknown; reason?: unknown }
        | undefined;
      if (feeOverride) {
        const amount = Number(feeOverride.amount);
        if (!Number.isFinite(amount) || amount < 0) {
          return errorResponse("Enter a valid travel fee.", "VALIDATION_ERROR", 400);
        }
        if (!(await hasPermission(user.id, "edit_appointments", undefined, request))) {
          return errorResponse(
            "You do not have permission to change the travel fee.",
            "FORBIDDEN",
            403,
          );
        }
        const reason =
          typeof feeOverride.reason === "string" ? feeOverride.reason.trim() : "";
        if (!reason) {
          return errorResponse(
            "A reason is required to change the travel fee.",
            "VALIDATION_ERROR",
            400,
          );
        }
        serverTravelFee = roundCurrency(amount, travelResolved.quote.currency);
        travelFeeOverrideReason = reason;
      }
      // A group visit is one trip. The session fee stays on the group and on
      // the first child that carries it. Later participants keep the address
      // check and the travel buffer, without a second travel charge.
      const rawGroupId = (body as { group_booking_id?: unknown }).group_booking_id;
      const groupIdForFee =
        typeof rawGroupId === "string" && /^[0-9a-f-]{36}$/i.test(rawGroupId.trim())
          ? rawGroupId.trim()
          : null;
      if (groupIdForFee) {
        const { data: groupFeeRow } = await supabaseAdmin
          .from("group_bookings")
          .select("travel_fee")
          .eq("id", groupIdForFee)
          .eq("provider_id", providerId)
          .maybeSingle();
        if (groupFeeRow) {
          const { data: siblingFees } = await supabaseAdmin
            .from("bookings")
            .select("travel_fee, status")
            .eq("group_booking_id", groupIdForFee);
          const siblingHasFee = (siblingFees ?? []).some((row) => {
            const status = String((row as { status?: string }).status ?? "");
            if (status === "cancelled" || status === "no_show") return false;
            return Number((row as { travel_fee?: unknown }).travel_fee) > 0.009;
          });
          serverTravelFee = siblingHasFee
            ? 0
            : Math.max(0, Number((groupFeeRow as { travel_fee?: unknown }).travel_fee) || 0);
        }
      }
    }

    // §Provider-promo (audit 2026-06): re-resolve the promotion code on the server
    // using the same logic as public checkout, so staff (or a modified client)
    // cannot persist an arbitrary `promotion_discount_amount`.
    const providerPromoCode = (typeof body.discount_code === "string" ? body.discount_code : "")
      .trim()
      .toUpperCase();
    if (providerPromoCode) {
      const prePromoBase = addMoney(Math.max(0, subtractMoney(serverSubtotal, serverDiscountAmount)), serverTravelFee);
      const promoResolved = await resolveCheckoutPromotionDiscount(supabaseAdmin, {
        promoCode: providerPromoCode,
        providerId,
        promoTenantId: tenantId ?? "",
        prePromoSubtotal: prePromoBase,
        locationType: bookingLocationType === "at_home" ? "at_home" : "at_salon",
        locationId,
        customerId,
      });
      if (promoResolved.blockedReason) {
        return errorResponse(promoResolved.blockedReason, "PROMO_NOT_ALLOWED", 400);
      }
      serverPromotionDiscountAmount = promoResolved.promotionDiscountAmount;
      serverPromotionId = promoResolved.promotionId;
    }

    const subtotalForMembership = Math.max(
      0,
      subtractMoney(addMoney(serverSubtotal, serverTravelFee), serverDiscountAmount)
    );
    const membershipResult = await resolveMembershipDiscount({
      supabase: supabaseAdmin,
      customerId,
      providerId,
      subtotal: subtotalForMembership,
    });
    // F2-34: membership discount is always recomputed server-side.
    // `membership_discount_amount` from the client is only used to un-fold a
    // legacy combined `discount_amount`; it never becomes the applied discount.
    const membershipDiscountAmount = membershipResult.membershipDiscountAmount;
    const serverTipAmount = Number(body.tip_amount) || 0;
    const groupBookingIdRaw = (body as { group_booking_id?: unknown }).group_booking_id;
    const normalizedGroupBookingId =
      typeof groupBookingIdRaw === "string" && /^[0-9a-f-]{36}$/i.test(groupBookingIdRaw.trim())
        ? groupBookingIdRaw.trim()
        : null;

    if (normalizedGroupBookingId) {
      const { data: groupRow, error: groupLookupError } = await supabaseAdmin
        .from("group_bookings")
        .select("id, status")
        .eq("id", normalizedGroupBookingId)
        .eq("provider_id", providerId)
        .maybeSingle();
      if (groupLookupError || !groupRow) {
        return errorResponse("Group booking not found for this provider", "INVALID_GROUP_BOOKING", 400);
      }
      if (String(groupRow.status ?? "") === "cancelled") {
        return errorResponse("Cannot add bookings to a cancelled group", "INVALID_GROUP_BOOKING", 400);
      }
    }

    const platformFeeAmount = 0;
    const platformFeePercentage = 0;
    const serverPlatformFeeAmount = 0;
    const taxableAmount = computeProviderCreateTaxableAmount({
      subtotal: serverSubtotal,
      discountAmount: serverDiscountAmount,
      promotionDiscountAmount: serverPromotionDiscountAmount,
      membershipDiscountAmount,
    });
    const bookingCurrency =
      (typeof body.currency === "string" && body.currency.trim()) || lastResortCurrency;
    const vatSplit = computeVat({
      baseAmount: taxableAmount,
      ratePercent: effectiveTaxRate,
      inclusive: taxInclusive,
      currency: bookingCurrency,
    });
    const recomputedTaxAmount = vatSplit.taxAmount;
    const recomputedTotalAmount = taxInclusive
      ? sumMoney(bookingCurrency, taxableAmount, serverTipAmount, serverTravelFee, serverPlatformFeeAmount)
      : sumMoney(
          bookingCurrency,
          taxableAmount,
          recomputedTaxAmount,
          serverTipAmount,
          serverTravelFee,
          serverPlatformFeeAmount,
        );

    const finalTaxAmount = recomputedTaxAmount;
    const finalTotalAmount = recomputedTotalAmount;

    // The client computes its deposit off its own total, which we just
    // recomputed — re-derive it here so what we mark collected can never
    // exceed what is owed.
    const {
      paymentOption: resolvedPaymentOption,
      depositRequired: resolvedDepositRequired,
      depositPercentage: resolvedDepositPercentage,
      depositAmount: resolvedDepositAmount,
      warnings: depositWarnings,
    } = resolveProviderBookingDeposit({
      paymentOption: body.payment_option,
      depositRequired: body.deposit_required,
      depositPercentage: body.deposit_percentage,
      depositAmount: body.deposit_amount,
      totalAmount: finalTotalAmount,
      currency: bookingCurrency,
    });
    const isDepositOption = resolvedPaymentOption === "deposit";

    // Pre-validate status mapping before building bookingData so a bad status
    // returns a structured 422 instead of throwing inside an object literal.
    const mappedBookingStatus = mapStatusToDatabase(finalStatus);
    if (!mappedBookingStatus) {
      return errorResponse(
        `Unknown booking status: "${finalStatus}". Accepted values: pending, confirmed, cancelled, completed.`,
        "INVALID_STATUS",
        422
      );
    }

    // Prepare booking data - only include columns that exist in the bookings table
    // Note: services and addons are stored in separate tables (booking_services, booking_addons)
    const bookingData: any = {
      provider_id: providerId,
      customer_id: customerId,
      // Empty string matches `create_booking_with_locking` and fires BEFORE INSERT trigger.
      booking_number: "",
      ...(tenantId ? { tenant_id: tenantId } : {}),
      scheduled_at: body.scheduled_at,
      location_type: bookingLocationType,
      location_id: locationId,
      booking_source: bookingSource,
      address_line1: body.address?.line1 || body.address_line1 || null,
      address_line2: body.address?.line2 || body.address_line2 || null,
      address_city: body.address?.city || body.address_city || null,
      address_state: body.address?.state || body.address_state || null,
      address_country: body.address?.country || body.address_country || null,
      address_postal_code: body.address?.postal_code || body.address_postal_code || null,
      address_latitude: bodyLat,
      address_longitude: bodyLng,
      package_id: body.package_id || null,
      subtotal: serverSubtotal,
      discount_amount: serverDiscountAmount,
      discount_code: body.discount_code || null,
      discount_reason: body.discount_reason || null,
      promotion_discount_amount: serverPromotionDiscountAmount,
      ...(serverPromotionId ? { promotion_id: serverPromotionId } : {}),
      // §Provider-audit 2026-05: persist the membership benefit applied so
      // the bookings list, receipts, and reporting reflect the same numbers
      // as the public checkout flow.
      membership_plan_id: membershipResult.membershipPlanId,
      membership_id: membershipResult.membershipId,
      membership_discount_amount: membershipDiscountAmount,
      tax_amount: finalTaxAmount,
      tax_rate: effectiveTaxRate,
      ...providerVatSnapshotColumns(resolvedVat),
      tip_amount: serverTipAmount,
      total_amount: finalTotalAmount,
      currency: body.currency || lastResortCurrency,
      status: mappedBookingStatus,
      ...missingBookingStatusTimestamp(mappedBookingStatus, {}, new Date().toISOString()),
      payment_status: (() => {
        if (isDepositOption) {
          // Deposit booking: if an in-person payment was collected now, partially_paid; otherwise pending.
          return body.payment_method === "cash" || body.payment_method === "card"
            ? "partially_paid"
            : "pending";
        }
        // Full payment: manual cash/card means the provider already collected it; terminal/link stay pending.
        return body.payment_method === "cash" || body.payment_method === "card"
          ? "paid"
          : "pending";
      })(),
      special_requests: body.special_requests || null,
      // Deposit metadata
      deposit_required: resolvedDepositRequired,
      deposit_percentage: resolvedDepositPercentage,
      deposit_amount: resolvedDepositAmount,
      payment_option: resolvedPaymentOption,
      loyalty_points_earned: 0,
      travel_fee: serverTravelFee,
      ...(bookingLocationType === "at_home"
        ? {
            travel_fee_quoted: travelFeeQuoted,
            travel_fee_override_reason: travelFeeOverrideReason || null,
            service_area_override: serviceAreaOverrideApplied,
            service_area_override_reason: serviceAreaOverrideApplied ? serviceAreaOverrideReason : null,
          }
        : {}),
      platform_fee_percentage: platformFeePercentage,
      platform_fee_amount: platformFeeAmount,
      platform_fee_paid_by: null,
      service_fee_percentage: platformFeePercentage,
      service_fee_amount: platformFeeAmount,
      service_fee_paid_by: null,
      referral_source_id: referralSourceId,
      ...(normalizedGroupBookingId
        ? { group_booking_id: normalizedGroupBookingId, is_group_booking: true }
        : {}),
      ...(providerFormResponses ? { provider_form_responses: providerFormResponses } : {}),
    };

    // Validate required fields
    if (!bookingData.scheduled_at) {
      return errorResponse(
        "Appointment date/time (scheduled_at) is required.",
        "MISSING_SCHEDULED_AT",
        422
      );
    }
    if (!bookingData.provider_id) {
      return errorResponse("Provider ID is required.", "MISSING_PROVIDER_ID", 422);
    }
    if (!bookingData.customer_id) {
      return errorResponse("Customer ID is required.", "MISSING_CUSTOMER_ID", 422);
    }

    {
      const { resolveProviderAnyStaffOnBookingBody } = await import(
        "@/lib/provider-booking/resolve-provider-any-staff-on-create"
      );
      const anyStaff = await resolveProviderAnyStaffOnBookingBody({
        supabaseAdmin,
        providerId,
        locationId,
        providerTimeZone: providerTimezone,
        scheduledAt: bookingData.scheduled_at,
        locationType: bookingLocationType,
        body,
      });
      if (anyStaff.ok === false) {
        return errorResponse(
          anyStaff.message,
          anyStaff.code,
          anyStaff.code === "INVALID_STAFF" ? 400 : 409,
        );
      }
    }

    // Resolve staff and time range for conflict check / RPC path
    const staffId =
      body.services?.[0]?.staffId ||
      body.services?.[0]?.staff_id ||
      body.team_member_id ||
      body.staff_id ||
      null;
    let startAt: Date;
    let endAt: Date;
    const defaultBuffer = 15;
    if (body.services && Array.isArray(body.services) && body.services.length > 0) {
      const firstStart = body.services[0].scheduled_start_at || bookingData.scheduled_at;
      startAt = new Date(firstStart);
      let cursor = new Date(firstStart);
      for (const s of body.services) {
        const duration = s.duration ?? s.duration_minutes ?? 60;
        const svcBuffer = s.buffer_minutes ?? 0;
        cursor = new Date(cursor.getTime() + (duration + svcBuffer) * 60 * 1000);
      }
      endAt = cursor;
    } else {
      const start = new Date(bookingData.scheduled_at);
      const duration = body.duration_minutes ?? 60;
      startAt = start;
      endAt = new Date(start.getTime() + (duration + defaultBuffer) * 60 * 1000);
    }

    // Provider-portal bookings can request an explicit override via the request
    // body (same pattern as the group-bookings route). This lets providers book
    // intentionally outside the availability grid without changing their global
    // "allow double booking" setting.
    const bodyOverride = body.allow_override === true || body.allow_override_slot === true;
    const salonAllowsOverlap = await canOverrideDoubleBooking(supabaseAdmin, providerId);
    const allowOverride = bodyOverride || salonAllowsOverlap;
    // When a participant booking is created for an existing group booking, the
    // group itself now occupies the slot in the availability grid. Callers can
    // pass exclude_group_booking_id so the grid ignores the parent group and
    // doesn't falsely block participant bookings at the same time.
    const excludeGroupBookingId: string | undefined =
      typeof body.exclude_group_booking_id === "string" && body.exclude_group_booking_id.length > 0
        ? body.exclude_group_booking_id
        : undefined;
    const useRpcPath = staffId != null && !allowOverride;

    // Active customer holds block the window (same as public validate-booking).
    const holdIdForExclude =
      typeof (body as { hold_id?: unknown }).hold_id === "string" &&
      String((body as { hold_id: string }).hold_id).trim().length > 0
        ? String((body as { hold_id: string }).hold_id).trim()
        : undefined;
    const holdOverlap = await checkActiveHoldOverlap(
      supabaseAdmin as any,
      providerId,
      startAt,
      endAt,
      { dbStaffId: staffId, ...(holdIdForExclude ? { excludeHoldId: holdIdForExclude } : {}) }
    );
    if (holdOverlap && !allowOverride) {
      return errorResponse(
        "This time slot is no longer available. Please select another time.",
        "CONFLICT",
        409
      );
    }

    // Hours and time off still apply when the salon allows a second client.
    // An explicit override is the only way to save outside that grid.
    if (!bodyOverride) {
      // gridDur must match what the slot picker shows — exclude the generic defaultBuffer
      // (15 min) that was added to endAt for the hold-overlap window only.
      // Using duration+buffer caused end-of-day slots that the picker marked as
      // available to be rejected at commit time (e.g. 60 min service near closing
      // → grid check uses 75 min → slot appears unavailable).
      const gridDur = Math.max(
        15,
        Math.min(
          480,
          body.services && Array.isArray(body.services) && body.services.length > 0
            ? // Multi-service: sum of per-service (duration + svcBuffer) — already correct
              Math.round((endAt.getTime() - startAt.getTime()) / 60000)
            : // Simple booking: use the raw duration only, no defaultBuffer
              Math.round(Number(body.duration_minutes ?? 60))
        )
      );
      const staffSet =
        body.services && Array.isArray(body.services) && body.services.length > 0
          ? [
              ...new Set(
                (body.services as { staffId?: string; staff_id?: string }[])
                  .map((s) => s.staffId || s.staff_id)
                  .filter(
                    (x): x is string =>
                      !!x && x !== "any",
                  )
              ),
            ]
          : staffId
            ? [staffId]
            : [];
      const staffIdsCsvForGrid = staffSet.length > 0 ? staffSet.join(",") : null;

      const offeringIdsForGrid: string[] =
        body.services && Array.isArray(body.services) && body.services.length > 0
          ? [
              ...new Set(
                (
                  body.services as {
                    serviceId?: string;
                    service_id?: string;
                    offering_id?: string;
                  }[]
                )
                  .map((s) => s.serviceId || s.service_id || s.offering_id)
                  .filter((x): x is string => !!x)
              ),
            ]
          : [body.offering_id, body.service_id].filter((x): x is string => !!x);

      const locType = (bookingData.location_type as string) || "at_salon";
      const mode = locType === "at_home" ? "mobile" : "salon";
      const travelBufferRaw =
        mode === "mobile"
          ? serverTravelBufferMinutes != null
            ? String(serverTravelBufferMinutes)
            : null
          : "0";

      const slotEval = await evaluateProviderSlotAgainstGrid(supabaseAdmin as any, {
        providerId,
        scheduledAt: startAt,
        durationMinutes: gridDur,
        staffIdsCsv: staffIdsCsvForGrid,
        locationId,
        excludeBookingId: undefined,
        excludeGroupBookingId,
        mode,
        travelBufferRaw,
        minNoticeMinutes: 0,
        maxAdvanceDays: 365,
        resourceOfferingIds: offeringIdsForGrid,
      });
      if (!slotEval.ok) {
        return errorResponse(
          slotEval.conflicts[0] ?? "This time slot is not available for this provider calendar.",
          "SLOT_NOT_AVAILABLE",
          409
        );
      }
    }

    // Pre-compute required resource IDs for atomic allocation inside the RPC
    let requiredResourceIds: string[] = [];
    if (body.services && Array.isArray(body.services) && body.services.length > 0) {
      try {
        const { getRequiredResourcesForOffering } = await import("@/lib/resources/assignment");
        const allResourceIds = new Set<string>();
        for (const svc of body.services) {
          const offeringId = svc.serviceId || svc.service_id || svc.offering_id;
          if (!offeringId) continue;
          const required = await getRequiredResourcesForOffering(
            supabaseAdmin as any,
            offeringId,
            bookingLocationType,
          );
          required.forEach((rid: string) => allResourceIds.add(rid));
        }
        requiredResourceIds = Array.from(allResourceIds);
      } catch (resErr) {
        console.warn("Could not pre-compute required resources:", resErr);
      }
    }

    let booking: any;

    if (useRpcPath) {
      // Build RPC payload (booking_services shape for create_booking_with_locking)
      const pBookingServices =
        body.services && Array.isArray(body.services) && body.services.length > 0
          ? (() => {
              let cursor = new Date(
                body.services[0].scheduled_start_at || bookingData.scheduled_at
              );
              return body.services.map((service: any) => {
                const duration = service.duration ?? service.duration_minutes ?? 60;
                const start = new Date(cursor);
                const end = new Date(cursor.getTime() + duration * 60 * 1000);
                cursor = new Date(end.getTime() + (service.buffer_minutes ?? 0) * 60 * 1000);
                return {
                  offering_id: service.serviceId || service.service_id || service.offering_id,
                  staff_id: service.staffId || service.staff_id || staffId,
                  duration_minutes: duration,
                  price: service.price ?? 0,
                  currency: service.currency || lastResortCurrency,
                  scheduled_start_at: start.toISOString(),
                  scheduled_end_at: end.toISOString(),
                };
              });
            })()
          : (() => {
              const start = new Date(bookingData.scheduled_at);
              const duration = body.duration_minutes ?? 60;
              const end = new Date(start.getTime() + duration * 60 * 1000);
              return [
                {
                  offering_id: body.offering_id || body.service_id,
                  staff_id: staffId,
                  duration_minutes: duration,
                  price: body.price ?? 0,
                  currency: body.currency || lastResortCurrency,
                  scheduled_start_at: start.toISOString(),
                  scheduled_end_at: end.toISOString(),
                },
              ];
            })();

      const pEndAt =
        body.services?.length > 0
          ? (() => {
              let c = new Date(body.services[0].scheduled_start_at || bookingData.scheduled_at);
              for (const s of body.services) {
                const dur = s.duration ?? s.duration_minutes ?? 60;
                const buf = s.buffer_minutes ?? 0;
                c = new Date(c.getTime() + (dur + buf) * 60 * 1000);
              }
              return c.toISOString();
            })()
          : endAt.toISOString();

      // Inserts run in SECURITY DEFINER `create_booking_with_locking` (not user-JWT insert).
      const { data: bookingId, error: rpcError } = await supabaseAdmin.rpc(
        "create_booking_with_locking",
        {
          p_booking_data: bookingData,
          p_booking_services: pBookingServices,
          p_staff_id: staffId,
          p_start_at: startAt.toISOString(),
          p_end_at: pEndAt,
          p_entitlement_id: null,
          p_entitlement_customer_id: null,
          p_resource_ids: requiredResourceIds.length > 0 ? requiredResourceIds : null,
          p_resource_start_at: requiredResourceIds.length > 0 ? startAt.toISOString() : null,
          p_resource_end_at: requiredResourceIds.length > 0 ? endAt.toISOString() : null,
        }
      );

      if (rpcError) {
        const msg = (rpcError as { message?: string }).message ?? "";
        if (msg.includes("BOOKING_SLOT_CONFLICT")) {
          return errorResponse(
            "This time slot is no longer available. Please select another time.",
            "CONFLICT",
            409
          );
        }
        if (msg.includes("RESOURCE_CONFLICT")) {
          return errorResponse(
            "A required resource (room/equipment) is not available at this time. Please select another time or remove the resource requirement.",
            "RESOURCE_CONFLICT",
            409
          );
        }
        console.error("RPC create_booking_with_locking error:", rpcError);
        return errorResponse(
          "A database error occurred while saving the booking. Please try again.",
          "DB_ERROR",
          500
        );
      }
      if (!bookingId) {
        console.error("RPC create_booking_with_locking returned no booking ID");
        return errorResponse(
          "The booking could not be created: the database did not return a booking ID. Please try again.",
          "DB_NO_RESULT",
          500
        );
      }

      const createdBookingId = String(bookingId);

      // Set provider-only fields not handled by the locking RPC. Keep this
      // separate from the reload so an embedded-select/schema issue cannot
      // turn a successfully-created booking into a partial failure.
      // 10143 persists tax_inclusive / tax_rate / VAT snapshot / platform_fee /
      // booking_source on insert. Patch remaining provider-only columns
      // (referral, membership_id, discount_reason, group_booking_id, forms).
      const { error: postRpcUpdateErr } = await supabaseAdmin
        .from("bookings")
        .update({
          booking_source: bookingSource,
          referral_source_id: referralSourceId,
          discount_reason: body.discount_reason ?? null,
          discount_code: bookingData.discount_code,
          membership_id: bookingData.membership_id,
          tax_rate: bookingData.tax_rate,
          ...providerVatSnapshotColumns(resolvedVat),
          platform_fee_percentage: bookingData.platform_fee_percentage,
          platform_fee_amount: bookingData.platform_fee_amount,
          platform_fee_paid_by: bookingData.platform_fee_paid_by,
          // The RPC coalesces this to 'customer', which mislabels walk-ins.
          service_fee_paid_by: bookingData.service_fee_paid_by,
          ...(normalizedGroupBookingId ? { group_booking_id: normalizedGroupBookingId } : {}),
          ...(providerFormResponses ? { provider_form_responses: providerFormResponses } : {}),
        })
        .eq("id", createdBookingId);

      if (postRpcUpdateErr) {
        console.warn("Booking created, but provider-only post-RPC fields could not be patched:", {
          bookingId: createdBookingId,
          error: postRpcUpdateErr,
        });
      }

      const { data: createdBooking, error: fetchErr } = await supabaseAdmin
        .from("bookings")
        .select("*")
        .eq("id", createdBookingId)
        .maybeSingle();

      if (fetchErr) {
        console.warn(
          "Booking created, but post-RPC reload failed; using request payload fallback:",
          {
            bookingId: createdBookingId,
            error: fetchErr,
          }
        );
      }

      booking = createdBooking;
      if (!booking) {
        booking = {
          ...bookingData,
          id: createdBookingId,
          booking_number: null,
          booking_source: bookingSource,
          referral_source_id: referralSourceId,
          discount_reason: body.discount_reason ?? null,
          provider_form_responses: providerFormResponses ?? null,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
      }
      console.log("Booking created successfully via RPC:", booking.id);

      // §Provider-audit 2026-04: RPC `create_booking_with_locking` does not
      // carry per-service customization through its jsonb payload; patch it
      // in after creation for any services that had a non-empty value.
      if (body.services && Array.isArray(body.services)) {
        for (const s of body.services as any[]) {
          const offeringId = s?.serviceId || s?.service_id || s?.offering_id;
          const cust = typeof s?.customization === "string" ? s.customization.trim() : "";
          if (!offeringId || !cust.length) continue;

          const { data: targetRow } = await supabaseAdmin
            .from("booking_services")
            .select("id")
            .eq("booking_id", booking.id)
            .eq("offering_id", offeringId)
            .or("customization.is.null,customization.eq.")
            .order("created_at", { ascending: true })
            .limit(1)
            .maybeSingle();

          if (!targetRow?.id) continue;

          const { error: custErr } = await supabaseAdmin
            .from("booking_services")
            .update({ customization: cust })
            .eq("id", targetRow.id);
          if (custErr) {
            console.warn(
              `[provider/bookings] customization patch failed for booking ${booking.id}, row ${targetRow.id}:`,
              custErr,
            );
          }
        }
      }
    } else {
      // Direct insert (no staff, or the salon allows a second client).
      // A full room is still refused. The locking RPC is not used here, so check before saving.
      if (requiredResourceIds.length > 0) {
        try {
          const { checkResourceAvailability } = await import("@/lib/resources/assignment");
          const resourceCheck = await checkResourceAvailability(
            supabaseAdmin as any,
            requiredResourceIds,
            startAt,
            endAt,
          );
          if (!resourceCheck.available) {
            return errorResponse(
              "A required resource (room/equipment) is not available at this time. Please select another time or remove the resource requirement.",
              "RESOURCE_CONFLICT",
              409,
            );
          }
        } catch (resourceErr) {
          console.warn("Resource pre-check skipped:", resourceErr);
        }
      }
      console.log("Inserting booking with data:", JSON.stringify(bookingData, null, 2));
      const { data: insertedBooking, error } = await supabaseAdmin
        .from("bookings")
        .insert(bookingData)
        .select("*")
        .single();

      if (error) {
        console.error("Error inserting booking:", error);
        console.error("Error details:", JSON.stringify(error, null, 2));
        Sentry.captureException(error, {
          extra: {
            area: "provider.bookings.insert",
            provider_id: providerId,
          },
        });
        // §Group-booking-audit 2026-05: surface the real Postgres message
        // (validate_booking_total CHECK violation, FK violation, etc.) so
        // provider clients — especially the mobile group-creation flow —
        // can report exactly which constraint blocked the booking instead
        // of just "database error". Strip stack/internal hints by limiting
        // to the well-known PostgresError-style fields.
        const dbCode = (error as { code?: string }).code ?? null;
        const dbMessage = (error as { message?: string }).message ?? "";
        const dbHint = (error as { hint?: string }).hint ?? null;
        const dbDetail = (error as { details?: string }).details ?? null;
        const bookingNumberUniqueViolation =
          dbCode === "23505" &&
          (dbMessage.includes("bookings_tenant_id_booking_number_key") ||
            dbMessage.includes("tenant_id_booking_number"));
        const friendlyMessage = bookingNumberUniqueViolation
          ? "Could not save the booking: duplicate booking reference for this business. Please try again; the system will assign a new reference."
          : dbMessage
            ? `Could not save the booking: ${dbMessage}`
            : "A database error prevented the booking from being saved. Please try again.";
        return errorResponse(
          friendlyMessage,
          bookingNumberUniqueViolation
            ? "BOOKING_NUMBER_CONFLICT"
            : dbCode === "23514"
              ? "CHECK_VIOLATION"
              : dbCode === "23503"
                ? "FK_VIOLATION"
                : dbCode === "23505"
                  ? "UNIQUE_VIOLATION"
                  : "DB_ERROR",
          500,
          { db_code: dbCode, hint: dbHint, detail: dbDetail }
        );
      }
      if (!insertedBooking) {
        console.error("No booking returned from insert");
        return errorResponse(
          "The booking could not be created: the database did not return a record. Please try again.",
          "DB_NO_RESULT",
          500
        );
      }
      booking = insertedBooking;
      console.log("Booking created successfully:", booking.id);

      // Create booking_services records when not using RPC.
      // §Provider-audit 2026-04: previously a failed booking_services insert
      // only logged; the booking row would exist with no line items (orphan).
      // Now: on failure we compensate by deleting the booking and surface a
      // real error so the client can retry cleanly. We also persist the
      // per-service `customization` string (DB column exists — see
      // migration 464_booking_services_customization.sql).
      if (body.services && Array.isArray(body.services) && body.services.length > 0) {
        let serviceCursor = new Date(body.services[0]?.scheduled_start_at || booking.scheduled_at);
        const bookingServicesData = body.services.map((service: any) => {
          const duration = service.duration || service.duration_minutes || 60;
          const start = service.scheduled_start_at
            ? new Date(service.scheduled_start_at)
            : new Date(serviceCursor);
          const end = new Date(start.getTime() + duration * 60 * 1000);
          serviceCursor = new Date(end.getTime() + (service.buffer_minutes ?? 0) * 60 * 1000);
          const customization =
            typeof service.customization === "string" && service.customization.trim().length > 0
              ? service.customization.trim()
              : null;
          return {
            booking_id: booking.id,
            offering_id: service.serviceId || service.service_id || service.offering_id,
            staff_id:
              service.staffId || service.staff_id || body.team_member_id || body.staff_id || null,
            duration_minutes: duration,
            price: service.price || 0,
            currency: service.currency || lastResortCurrency,
            scheduled_start_at: start.toISOString(),
            scheduled_end_at: end.toISOString(),
            ...(customization ? { customization } : {}),
          };
        });
        const { error: bsError } = await supabaseAdmin
          .from("booking_services")
          .insert(bookingServicesData);
        if (bsError) {
          console.error("Error creating booking_services — rolling back booking:", bsError);
          await supabaseAdmin.from("bookings").delete().eq("id", booking.id);
          return errorResponse(
            "The booking could not be saved because the service items failed to save. The booking has been rolled back — please try again.",
            "SERVICES_FAILED",
            500
          );
        }
        console.log("Booking services created:", bookingServicesData.length);
      } else if (body.service_id || body.offering_id) {
        const offeringId = body.offering_id || body.service_id;
        const duration = body.duration_minutes || 60;
        const start = new Date(booking.scheduled_at);
        const end = new Date(start.getTime() + duration * 60 * 1000);
        const bookingServiceData = {
          booking_id: booking.id,
          offering_id: offeringId,
          staff_id: body.team_member_id || body.staff_id || null,
          duration_minutes: duration,
          price: body.price || 0,
          currency: body.currency || lastResortCurrency,
          scheduled_start_at: start.toISOString(),
          scheduled_end_at: end.toISOString(),
        };
        const { error: bsError } = await supabaseAdmin
          .from("booking_services")
          .insert(bookingServiceData);
        if (bsError) {
          console.error("Error creating booking_services — rolling back booking:", bsError);
          await supabaseAdmin.from("bookings").delete().eq("id", booking.id);
          return errorResponse(
            "The booking could not be saved because the service item failed to save. The booking has been rolled back — please try again.",
            "SERVICE_FAILED",
            500
          );
        }
      }
    }

    // Create addons / products / notification (shared for both paths)
    if (body.services && Array.isArray(body.services) && body.services.length > 0) {
      // Persist add-ons to booking_addons (addon_id = offering id, price from offerings)
      const addonIds = (body.services || [])
        .flatMap((s: any) => (Array.isArray(s.add_on_ids) ? s.add_on_ids : []))
        .filter(Boolean);
      if (addonIds.length > 0) {
        const { data: addonOfferings } = await supabaseAdmin
          .from("offerings")
          .select("id, price, title")
          .in("id", addonIds);
        const priceByAddonId = new Map(
          (addonOfferings || []).map((o: any) => [o.id, Number(o.price || 0)])
        );
        const nameByAddonId = new Map(
          (addonOfferings || []).map((o: any) => [o.id, String(o.title || "Add-on")])
        );
        const bookingAddonsData = addonIds.map((addonId: string) => ({
          booking_id: booking.id,
          addon_id: addonId,
          addon_name: nameByAddonId.get(addonId) ?? "Add-on",
          quantity: 1,
          price: priceByAddonId.get(addonId) ?? 0,
          currency: body.currency || lastResortCurrency,
        }));
        const { error: baError } = await supabaseAdmin
          .from("booking_addons")
          .insert(bookingAddonsData);
        if (baError) {
          console.error("Error creating booking_addons:", baError);
        }
      }
    }

    // Create booking_products records for each product
    if (validatedProducts.length > 0) {
      const bookingProductsData = validatedProducts.map((product) => ({
        booking_id: booking.id,
        product_id: product.productId,
        product_variant_id: product.productVariantId,
        quantity: product.quantity,
        unit_price: product.unitPrice,
        total_price: product.totalPrice,
        currency: product.currency || booking.currency || lastResortCurrency,
        staff_id: null,
      }));

      const { error: bpError } = await supabaseAdmin
        .from("booking_products")
        .insert(bookingProductsData);

      if (bpError) {
        console.error("Error creating booking_products — rolling back booking:", bpError);
        await supabaseAdmin.from("bookings").delete().eq("id", booking.id);
        return errorResponse(
          `Failed to create booking products: ${bpError.message ?? "unknown error"}`,
          "BOOKING_PRODUCTS_FAILED",
          422,
          { db: bpError }
        );
      } else {
        console.log("Booking products created:", bookingProductsData.length);
      }

      try {
        await syncAppointmentProductOrder(supabaseAdmin as never, booking.id);
      } catch (orderSyncError) {
        console.error(
          `[provider/bookings create] failed to sync appointment product order — rolling back booking ${booking.id}:`,
          orderSyncError
        );
        await supabaseAdmin.from("product_orders").delete().eq("booking_id", booking.id);
        await supabaseAdmin.from("bookings").delete().eq("id", booking.id);
        const dbCode =
          typeof (orderSyncError as { code?: unknown } | null | undefined)?.code === "string"
            ? (orderSyncError as { code: string }).code
            : null;
        const dbDetails =
          typeof (orderSyncError as { details?: unknown } | null | undefined)?.details === "string"
            ? (orderSyncError as { details: string }).details
            : null;
        const msg =
          orderSyncError instanceof Error
            ? orderSyncError.message
            : "Failed to sync product order for this appointment";
        const formattedMessage = [
          msg,
          dbCode ? `(db:${dbCode})` : null,
          dbDetails ? `- ${dbDetails}` : null,
        ]
          .filter(Boolean)
          .join(" ");
        return errorResponse(formattedMessage, "PRODUCT_SYNC_FAILED", 422, {
          cause: orderSyncError instanceof Error ? orderSyncError.stack : String(orderSyncError),
          dbCode,
          dbDetails,
        });
      }

      // §Provider-audit 2026-04 (round 3): if this booking is being
      // created directly in `completed` status (e.g. a retroactive
      // entry, walk-in finalised at checkout), deduct retail stock
      // immediately. The PATCH path in `[id]/route.ts` handles the
      // normal pending→completed transition. Without this branch,
      // bookings that skip the transition would never deduct.
      const initialStatus = (booking as { status?: string } | null)?.status;
      if (initialStatus === "completed") {
        try {
          const { data: pendingProducts } = await supabaseAdmin
            .from("booking_products")
            .select(
              "id, product_id, product_variant_id, quantity, products:products!booking_products_product_id_fkey(track_stock_quantity)"
            )
            .eq("booking_id", booking.id)
            .is("stock_deducted_at", null);
          if (Array.isArray(pendingProducts) && pendingProducts.length > 0) {
            try {
              await deductBookingRetailStock(supabaseAdmin, booking.id);
            } catch (deductErr) {
              try {
                await restoreBookingRetailStock(supabaseAdmin, booking.id);
              } catch (restoreErr) {
                console.error(
                  "[provider/bookings create] could not return stock after a failed deduction:",
                  restoreErr,
                );
                return errorResponse(
                  "Product stock could not be deducted, and the units already taken could not be returned. The visit was kept so the stock can be corrected.",
                  "INSUFFICIENT_STOCK",
                  400,
                );
              }
              throw deductErr;
            }
            try {
              const { logBookingStockMovements } = await import("@/lib/products/stock-movements");
              await logBookingStockMovements(supabaseAdmin, {
                providerId,
                bookingId: booking.id,
                actorUserId: user.id,
                lines: (pendingProducts as Array<{
                  product_id: string | null;
                  product_variant_id?: string | null;
                  quantity: number | null;
                  products?: { track_stock_quantity?: boolean | null } | null;
                }>)
                  .filter(
                    (r) =>
                      r.product_id &&
                      r.quantity &&
                      r.quantity > 0 &&
                      r.products?.track_stock_quantity !== false,
                  )
                  .map((r) => ({
                    productId: r.product_id!,
                    productVariantId: r.product_variant_id ?? null,
                    quantity: r.quantity!,
                  })),
              });
            } catch (logErr) {
              console.error("[provider/bookings create] stock movement log failed:", logErr);
            }
          }
        } catch (stockErr) {
          console.error("[provider/bookings create] failed to deduct retail stock:", stockErr);
          await supabaseAdmin.from("product_orders").delete().eq("booking_id", booking.id);
          await supabaseAdmin.from("bookings").delete().eq("id", booking.id);
          return errorResponse(
            stockErr instanceof Error
              ? stockErr.message
              : "Product stock could not be deducted for this completed booking.",
            "INSUFFICIENT_STOCK",
            400
          );
        }
      }
    }

    // Record a booking_payments row for manually collected payments so that:
    // 1. The update_booking_payment_status trigger sets total_paid correctly
    // 2. The create_finance_ledger_from_payment trigger creates finance_transactions
    // 3. End-of-day reports (which query booking_payments) include this revenue
    // 4. Payout balance calculations (which use finance_transactions) are accurate
    const paymentRecordingWarnings: string[] = [];
    if (
      (body.payment_method === "cash" || body.payment_method === "card") &&
      finalTotalAmount > 0
    ) {
      const collectedCurrencyCode = String(booking.currency || bookingCurrency || "")
        .trim()
        .toUpperCase();
      const collectedCurrency = /^[A-Z]{3}$/.test(collectedCurrencyCode)
        ? collectedCurrencyCode
        : LAST_RESORT_CURRENCY;
      const collectedAmount = roundCurrency(
        isDepositOption && resolvedDepositAmount ? resolvedDepositAmount : finalTotalAmount,
        collectedCurrency,
      );
      const { error: paymentRowError } = await supabaseAdmin.from("booking_payments").insert({
        booking_id: booking.id,
        amount: collectedAmount,
        currency: collectedCurrency,
        payment_method: body.payment_method === "card" ? "card" : "cash",
        payment_provider: body.payment_method === "card" ? "other" : "cash",
        status: "completed",
        notes: isDepositOption
          ? `${body.payment_method === "card" ? "Manual card" : "Cash"} deposit collected at booking creation (${resolvedDepositPercentage ?? 0}%)`
          : `${body.payment_method === "card" ? "Manual card" : "Cash"} payment recorded at booking creation`,
        created_by: user.id,
        ...(tenantId ? { tenant_id: tenantId } : {}),
        ...(isDepositOption
          ? {
              payment_provider_data: {
                requires_deposit: true,
                payment_option: "deposit",
                deposit_percentage: resolvedDepositPercentage,
                deposit_amount: resolvedDepositAmount,
              },
            }
          : {}),
      });
      if (paymentRowError) {
        console.error(
          "[provider/bookings create] booking_payments insert failed for collected payment:",
          paymentRowError,
        );
        // The booking was optimistically written as paid / partially_paid on the
        // assumption this row would land. With no payment row there is no money
        // and no ledger, so reset the status rather than showing a settled
        // booking that reports and payouts know nothing about.
        const { error: revertErr } = await supabaseAdmin
          .from("bookings")
          .update({ payment_status: "pending" })
          .eq("id", booking.id);
        if (revertErr) {
          console.error(
            "[provider/bookings create] could not reset payment_status after failed payment insert:",
            revertErr,
          );
        } else {
          booking = { ...booking, payment_status: "pending" };
        }
        paymentRecordingWarnings.push(
          "Booking was created but the payment could not be recorded, so it is marked unpaid. Collect the payment again from the booking.",
        );
      }
    }

    // Resource allocation: if the RPC path was used and resources were passed, they are already
    // allocated atomically inside the transaction. For the non-RPC path (or if pre-computation
    // failed), fall back to post-commit assignment with warnings.
    const resourceWarnings: string[] = [];
    const resourcesAllocatedViaRpc = useRpcPath && requiredResourceIds.length > 0;
    if (!resourcesAllocatedViaRpc && requiredResourceIds.length > 0) {
      try {
        const { checkResourceAvailability, assignResourcesToBooking } =
          await import("@/lib/resources/assignment");
        const resourceCheck = await checkResourceAvailability(
          supabaseAdmin as any,
          requiredResourceIds,
          startAt,
          endAt,
          booking.id
        );
        if (resourceCheck.available) {
          const assignments = requiredResourceIds.map((rid) => ({
            booking_id: booking.id,
            resource_id: rid,
            scheduled_start_at: startAt.toISOString(),
            scheduled_end_at: endAt.toISOString(),
          }));
          await assignResourcesToBooking(supabaseAdmin as any, assignments);
        } else {
          const conflictIds = resourceCheck.conflicts.map((c) => c.resource_id);
          let conflictNames = "";
          if (conflictIds.length > 0) {
            const { data: names } = await supabaseAdmin
              .from("resources")
              .select("id, name")
              .in("id", conflictIds);
            conflictNames = (names || [])
              .map((n) => n.name)
              .filter(Boolean)
              .join(", ");
          }
          resourceWarnings.push(
            conflictNames
              ? `Required resources unavailable: ${conflictNames}. Assign manually from the booking details.`
              : "One or more required resources (room/equipment) are unavailable at this time. Assign manually from the booking details."
          );
        }
      } catch (resourceErr) {
        console.warn("Resource auto-assignment skipped:", resourceErr);
        resourceWarnings.push(
          "Resource assignment could not be completed automatically. Check resource availability manually."
        );
      }
    }

    if (mappedBookingStatus === "completed" && booking?.id) {
      const { releaseFinishedVisitTail } = await import("@/lib/bookings/release-finished-visit-tail");
      const stamp = (booking as { completed_at?: string | null }).completed_at || bookingData.completed_at;
      await releaseFinishedVisitTail(
        supabaseAdmin,
        booking.id,
        new Date(typeof stamp === "string" ? stamp : Date.now()),
      );
    }

    const holdWarnings: string[] = [];
    let bookingDepositDueAt: string | null =
      (booking as { deposit_due_at?: string | null }).deposit_due_at ?? null;
    if (
      (body as { hold_until_deposit?: boolean }).hold_until_deposit === true &&
      isDepositOption &&
      resolvedDepositAmount > 0 &&
      body.payment_method !== "cash" &&
      body.payment_method !== "card" &&
      bookingSource !== "walk_in" &&
      !normalizedGroupBookingId
    ) {
      const holdsEnabled = await isFeatureEnabledServer(
        FEATURE_FLAG_KEYS.PROVIDER_DEPOSIT_HOLDS,
        (booking as { tenant_id?: string | null }).tenant_id ?? tenantId,
      );
      if (holdsEnabled) {
        const scheduledAt = new Date(String(booking.scheduled_at ?? bookingData.scheduled_at));
        const { data: holdProv } = await supabaseAdmin
          .from("providers")
          .select("deposit_hold_hours")
          .eq("id", providerId)
          .maybeSingle();
        const holdHours = Math.min(
          168,
          Math.max(
            1,
            Number((holdProv as { deposit_hold_hours?: number } | null)?.deposit_hold_hours ?? 24),
          ),
        );
        const dueAt = computeDepositDueAt({ now: new Date(), scheduledAt, holdHours });
        if (dueAt) {
          const held = await applyDepositHold(supabaseAdmin, booking.id, dueAt);
          if (held) {
            bookingDepositDueAt = dueAt.toISOString();
            booking = {
              ...booking,
              status: "pending",
              deposit_due_at: bookingDepositDueAt,
              confirmed_at: null,
            };
          } else {
            holdWarnings.push(
              "The booking was saved, but it could not be held until the deposit is paid. Collect the deposit or confirm manually.",
            );
          }
        } else {
          holdWarnings.push(
            "This appointment is too soon to hold for a deposit. The booking was confirmed without a deposit deadline.",
          );
        }
      }
    }

    if (travelFeeOverrideReason && bookingLocationType === "at_home") {
      try {
        const actorName =
          (user as { full_name?: string | null }).full_name?.trim() ||
          (user as { email?: string }).email ||
          "Provider";
        await supabaseAdmin.from("booking_audit_log").insert({
          booking_id: booking.id,
          event_type: "updated",
          event_data: {
            field: "travel_fee",
            quoted: travelFeeQuoted,
            applied: serverTravelFee,
            reason: travelFeeOverrideReason,
          },
          created_by: user.id,
          created_by_name: actorName,
        });
      } catch (auditErr) {
        console.warn("[provider/bookings create] travel fee override audit failed:", auditErr);
      }
    }

    const bookingAwaitingDeposit =
      String((booking as { status?: string }).status ?? "") === "pending" &&
      Boolean(bookingDepositDueAt);

    // Transform to match Booking type (partial row → full Booking shape at runtime)
    const transformedBooking = {
      id: booking.id,
      booking_number: booking.booking_number,
      customer_id: booking.customer_id,
      provider_id: booking.provider_id,
      status: mapStatusFromDatabase(booking.status) as Booking["status"],
      location_type: booking.location_type,
      location_id: booking.location_id,
      // Construct address object from individual columns
      address: booking.address_line1
        ? {
            line1: booking.address_line1,
            line2: booking.address_line2,
            city: booking.address_city,
            state: booking.address_state,
            country: booking.address_country,
            postal_code: booking.address_postal_code,
          }
        : null,
      scheduled_at: booking.scheduled_at,
      provider_timezone: providerTimezone,
      completed_at: booking.completed_at || null,
      cancelled_at: booking.cancelled_at || null,
      cancellation_reason: booking.cancellation_reason || null,
      // Services are fetched from booking_services table, passed via body.services for the response
      services: body.services || [],
      addons: body.addons || [],
      package_id: booking.package_id || null,
      subtotal: booking.subtotal || 0,
      tip_amount: booking.tip_amount || 0,
      total_amount: booking.total_amount || 0,
      currency: booking.currency || lastResortCurrency,
      payment_status: booking.payment_status,
      payment_method: null, // payment_method is not a column, it's payment_method_id
      special_requests: booking.special_requests || null,
      loyalty_points_earned: booking.loyalty_points_earned || 0,
      created_at: booking.created_at,
      updated_at: booking.updated_at,
    } as unknown as Booking;

    // Notify customer unless provider explicitly opted out via send_notification: false
    const shouldNotify = body.send_notification !== false;
    if (shouldNotify) {
      void import("@/lib/notifications/insert-notification").then(({ insertNotification }) =>
        insertNotification({
          user_id: customerId,
          type: "new_appointment",
          title: "New Appointment Created",
          message: `An appointment has been created for you. Booking ${booking.booking_number || booking.id.slice(0, 8)}.`,
          data: {
            booking_id: booking.id,
            booking_number: booking.booking_number,
            provider_id: providerId,
          },
          action_url: `/account-settings/bookings/${booking.id}`,
        })
      );

      void (async () => {
        try {
          const { notifyBookingConfirmed, notifyDepositRequested } = await import(
            "@/lib/notifications/notification-service"
          );
          const { customerConfirmChannelsForGuestDedupe } = await import(
            "@/lib/notifications/customer-booking-channels"
          );
          const channels = await customerConfirmChannelsForGuestDedupe(
            supabaseAdmin,
            customerId,
            (booking as { tenant_id?: string | null }).tenant_id ?? tenantId,
          );
          if (bookingAwaitingDeposit) {
            await notifyDepositRequested(booking.id, channels);
          } else {
            await notifyBookingConfirmed(booking.id, channels, { skipInApp: true });
          }
        } catch (e) {
          console.warn("Booking confirmation notification:", e);
        }
      })();

      void (async () => {
        let providerBusinessName = "Your provider";
        try {
          const { shouldDeliverGuestLinkForCustomer, deliverGuestBookingLink } = await import(
            "@/lib/portal/guest-booking-link-delivery"
          );
          if (await shouldDeliverGuestLinkForCustomer(supabaseAdmin, customerId)) {
            const { data: customerRow } = await supabaseAdmin
              .from("users")
              .select("full_name, email, phone")
              .eq("id", customerId)
              .maybeSingle();
            const { data: providerRow } = await supabaseAdmin
              .from("providers")
              .select("business_name")
              .eq("id", providerId)
              .maybeSingle();
            providerBusinessName = (providerRow?.business_name as string) || providerBusinessName;

            await deliverGuestBookingLink({
              supabaseAdmin,
              bookingId: booking.id,
              bookingNumber: booking.booking_number || booking.id.slice(0, 8),
              scheduledAt: booking.scheduled_at,
              customerId,
              customerName: (customerRow?.full_name as string) || body.customer_name || "Guest",
              customerEmail: (customerRow?.email as string) || body.customer_email || null,
              customerPhone: (customerRow?.phone as string) || body.customer_phone || null,
              providerName: providerBusinessName,
              tenantId: (booking as { tenant_id?: string | null }).tenant_id ?? tenantId,
            });
          } else {
            const { data: providerRow } = await supabaseAdmin
              .from("providers")
              .select("business_name")
              .eq("id", providerId)
              .maybeSingle();
            providerBusinessName = (providerRow?.business_name as string) || providerBusinessName;
          }
        } catch (guestLinkErr) {
          console.warn("Guest booking link delivery:", guestLinkErr);
        }

        if (body.booking_source === "walk_in" || booking.booking_source === "walk_in") {
          try {
            const { maybeSendWalkInAppNudge } = await import("@/lib/portal/walk-in-app-nudge");
            await maybeSendWalkInAppNudge({
              supabaseAdmin,
              customerId,
              bookingId: booking.id,
              bookingNumber: booking.booking_number || booking.id.slice(0, 8),
              providerId,
              providerName: providerBusinessName,
              tenantId: (booking as { tenant_id?: string | null }).tenant_id ?? tenantId,
              trigger: "booking_created",
            });
          } catch (nudgeErr) {
            console.warn("Walk-in app nudge:", nudgeErr);
          }
        }
      })();
    }

    const paymentLinkWarnings: string[] = [];
    if (body.payment_method === "payment_link") {
      const paymentLinkEnabled = await isFeatureEnabledServer(
        FEATURE_FLAG_KEYS.PAYMENT_LINK,
        (booking as { tenant_id?: string | null }).tenant_id ?? tenantId,
      );
      if (!paymentLinkEnabled) {
        paymentLinkWarnings.push(
          "Payment link is disabled, so no link was sent. Collect payment another way."
        );
      } else if (!shouldNotify) {
        paymentLinkWarnings.push(
          "Payment link was not sent because customer notifications are disabled for this booking."
        );
      } else {
        const linkResult = await sendBookingPaymentLink(supabaseAdmin, {
          bookingId: booking.id,
          bookingRef: booking.booking_number || booking.id.slice(0, 8).toUpperCase(),
          customerId,
          tenantId: (booking as { tenant_id?: string | null }).tenant_id ?? tenantId,
          source: "provider_booking_create",
          amounts: {
            totalAmount: Number(booking.total_amount ?? finalTotalAmount),
            totalPaid: Number(booking.total_paid ?? 0),
            totalRefunded: Number(booking.total_refunded ?? 0),
            walletAmount: Number(booking.wallet_amount ?? 0),
            giftCardAmount: Number(booking.gift_card_amount ?? 0),
            paymentStatus: booking.payment_status,
            currency: bookingCurrency,
          },
        });
        paymentLinkWarnings.push(...linkResult.warnings);
      }
    }

    void import("@/lib/subscriptions/subscription-limit-notifications")
      .then((m) => m.maybeNotifyProviderSubscriptionLimits(providerId))
      .catch((e) => console.warn("Subscription usage notification:", e));

    const waitlistEntryId =
      typeof body.waitlist_entry_id === "string" ? body.waitlist_entry_id.trim() : "";
    if (waitlistEntryId) {
      try {
        const { linkWaitlistEntryToBooking } = await import("@/lib/waitlist/link-waitlist-booking");
        const linked = await linkWaitlistEntryToBooking(supabaseAdmin, {
          providerId,
          bookingId: booking.id,
          waitlistEntryId,
        });
        if (!linked.linked) {
          resourceWarnings.push(
            "The appointment was saved, but the waitlist row was not marked booked.",
          );
        }
      } catch (waitlistLinkErr) {
        console.warn("Waitlist link failed", waitlistLinkErr);
        resourceWarnings.push(
          "The appointment was saved, but the waitlist row was not marked booked.",
        );
      }
    }

    const responsePayload: any = {
      ...transformedBooking,
      db_status: (booking as { status?: string }).status ?? mappedBookingStatus,
      deposit_amount: resolvedDepositAmount,
      deposit_due_at: bookingDepositDueAt,
      payment_option: resolvedPaymentOption,
    };
    const responseWarnings = [
      ...resourceWarnings,
      ...paymentLinkWarnings,
      ...paymentRecordingWarnings,
      ...referralWarnings,
      ...depositWarnings,
      ...holdWarnings,
    ];
    if (responseWarnings.length > 0) {
      responsePayload._warnings = responseWarnings;
    }
    return successResponse(responsePayload);
  } catch (error) {
    return handleApiError(error, "Failed to create booking");
  }
}

export async function GET(request: NextRequest) {
  return withRouteMetrics(request, "/api/provider/bookings", "GET", () =>
    handleGetProviderBookings(request)
  );
}

export async function POST(request: NextRequest) {
  return withRouteMetrics(request, "/api/provider/bookings", "POST", () =>
    handleCreateProviderBooking(request)
  );
}
