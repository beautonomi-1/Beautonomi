import { isChargeOutstanding } from "@/lib/bookings/charge-outstanding";
import { buildBookingStatement } from "@/lib/receipts/build-booking-statement";
import { isBookingStatementV1Enabled } from "@/lib/feature-flags/booking-statement";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";

import { NextRequest, NextResponse } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import {
  deductBookingRetailStock,
  restoreBookingRetailStock,
  lineUpBookingStockWithSavedStatus,
  type BookingRetailStockLine,
} from "@/lib/bookings/deduct-booking-retail-stock";
import { returnPackageSessionAfterCancel } from "@/lib/bookings/return-package-session-after-cancel";
import { holdRequiredRoomsForScheduledVisit, releaseSalonFloorResources } from "@/lib/provider-waiting-room/seat-waiting-client";
import { releaseFinishedVisitTail } from "@/lib/bookings/release-finished-visit-tail";
import { missingBookingStatusTimestamp } from "@/lib/bookings/booking-status-timestamps";
import { getProviderIdForUser, successResponse, notFoundResponse, handleApiError, errorResponse } from "@/lib/supabase/api-helpers";
import { requireAnyPermission, requirePermission } from "@/lib/auth/requirePermission";
import { hasPermission } from "@/lib/auth/permissions";
import { isUuid } from "@/lib/validation/uuid";
import { resolveProviderAtHomeTravel } from "@/lib/travel/resolve-provider-at-home-travel";
import { calculateTravelFeeForHold } from "@/lib/travel/calculateTravelFeeForHold";
import {
  capDepositAmountToTotal,
  nextDepositDueAtForReschedule,
} from "@/lib/bookings/deposit-hold";
import { bookingDepositTravelFields } from "@/lib/bookings/booking-deposit-travel-fields";
import { redactBookingCustomerContact } from "@/lib/provider/redact-booking-customer-contact";
import { assertCalendarScopeAllowsBooking } from "@/lib/auth/calendar-scope";
import type { Booking } from "@/types/beautonomi";
import type { ProviderClientMemory } from "@/lib/provider/provider-client-memory";
import {
  mapStatusToProvider,
  mapStatusFromProvider,
  type BookingStatus,
  type ProviderBookingStatus,
} from "@/lib/utils/booking-status";
import { evaluateProviderSlotAgainstGrid } from "@/lib/provider-booking/compute-provider-slot-grid";
import {
  computeSequentialServiceWindow,
  rescheduleBookingServicesSequential,
  updateAllBookingServicesStaff,
} from "@/lib/bookings/reschedule-booking-services";
import {
  BOOKING_SERVICE_EDIT_LOCKED_STATUSES,
  PROVIDER_PATCH_NON_RESCHEDULABLE_STATUSES,
} from "@/lib/bookings/reschedule-core";
import { invalidateProviderBookingsReadCache } from "@/lib/bookings/provider-bookings-read-cache";
import { awardPointsForBooking } from "@/lib/services/provider-gamification";
import { assertProviderUserCanAccessBookingBranch } from "@/lib/provider-booking/booking-branch-access";
import {
  enrichBookingLifecycleFields,
} from "@/lib/bookings/lifecycle-booking-enrichment";
import { totalAmountAfterCancellationFeeChange } from "@/lib/bookings/cancellation-total";
import {
  paymentStatusAfterBookingTotal,
  platformFeeKeptOnRetailAdd,
  recomputeProviderBookingEditTotals,
  serviceFeeForUpdatedSubtotal,
  sumProviderBookingLineSubtotal,
} from "@/lib/bookings/recompute-provider-booking-edit-totals";
import { resolveProviderVat } from "@/lib/tax/resolve-provider-vat";
import { providerBookingUpdateErrorResponse } from "@/lib/bookings/provider-booking-update-error";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { resolveTenantIdWithZaFallback } from "@/lib/tenant/resolve-tenant-from-db";
import { getTenantMoneyFormatter } from "@/lib/money/tenant-intl-format";
import {
  getProviderBookingStatusTransitionBlockReason,
  isValidProviderBookingStatusTransitionWithContext,
} from "@/lib/bookings/booking-status-transitions";
import {
  computeBookingOutstandingDisplay,
  computePackageAppliedForDisplay,
} from "@/lib/bookings/display-invariants";
import { addMoney, multiplyMoney, roundCurrency } from "@beautonomi/utils";
import * as Sentry from "@sentry/nextjs";
import { sumPendingWalletGiftBookingPayments } from "@/lib/bookings/ensure-wallet-gift-booking-payments";
import { resolveBookingDisplayTimeZone } from "@/lib/bookings/display-datetime";
import { syncAppointmentProductOrder } from "@/lib/orders/sync-appointment-product-order";
import { validateProviderBookingProducts } from "@/lib/bookings/validate-provider-booking-products";
import {
  buildExistingReservedQuantities,
  reconcileBookingProductStockOnEdit,
  reverseReconciledBookingProductStock,
  type ExistingBookingProductRow,
} from "@/lib/bookings/reconcile-booking-product-stock";
import { buildMergedGroupRowFromGroupDetailApi } from "@/lib/provider-booking/build-merged-group-row-from-group-detail";
import { pickGroupBookingPatchPayload } from "@/lib/provider-booking/pick-group-booking-patch-payload";
import { syncGroupBookingStatusFromChildren } from "@/lib/bookings/group-booking";
import { mapProviderBookingServiceLineForApi } from "@/lib/bookings/walk-in-custom-service";
import {
  BOOKING_ADDONS_SELECT,
  mapBookingAddonsForApi,
  type BookingAddonJoinRow,
} from "@/lib/provider/bookings/map-booking-addons-for-api";

function mapStatusToDatabase(frontendStatus: string): string {
  return mapStatusFromProvider(frontendStatus as ProviderBookingStatus);
}

function mapStatusFromDatabase(dbStatus: string): string {
  return mapStatusToProvider(dbStatus as BookingStatus);
}

/** Headers to forward when calling other provider API routes in-process (cookie + Bearer). */
function internalProviderApiForwardHeaders(request: NextRequest): Record<string, string> {
  const headers: Record<string, string> = {};
  const cookie = request.headers.get("cookie");
  if (cookie) headers.Cookie = cookie;
  const auth = request.headers.get("authorization");
  if (auth) headers.Authorization = auth;
  const csrf = request.headers.get("x-csrf-token");
  if (csrf) headers["x-csrf-token"] = csrf;
  const xpid = request.headers.get("x-provider-id");
  if (xpid) headers["x-provider-id"] = xpid;
  return headers;
}

/** Raw booking row from DB with joined booking_services, booking_products, group_bookings */
type BookingDbRow = Record<string, unknown> & {
  id?: string;
  booking_number?: string;
  customer_id?: string;
  provider_id?: string;
  status?: string;
  current_stage?: string | null;
  location_type?: string;
  location_id?: string;
  address_line1?: string;
  address_line2?: string | null;
  address_city?: string;
  address_state?: string | null;
  address_country?: string;
  address_postal_code?: string | null;
  address_latitude?: number | null;
  address_longitude?: number | null;
  apartment_unit?: string | null;
  building_name?: string | null;
  floor_number?: string | null;
  access_codes?: unknown;
  parking_instructions?: string | null;
  location_landmarks?: string | null;
  house_call_instructions?: string | null;
  scheduled_at?: string;
  completed_at?: string | null;
  cancelled_at?: string | null;
  cancellation_reason?: string | null;
  /** Refunds owed on a card machine that staff must complete and record (Yoco). */
  awaiting_machine_refunds?: Array<{
    id: string;
    amount: number;
    provider: "yoco";
    since: string | null;
  }>;
  package_id?: string | null;
  subtotal?: number;
  discount_amount?: number;
  discount_code?: string | null;
  discount_reason?: string | null;
  tax_amount?: number;
  tax_rate?: number;
  service_fee_percentage?: number;
  service_fee_amount?: number;
  tip_amount?: number;
  travel_fee?: number;
  total_amount?: number;
  total_paid?: number;
  total_refunded?: number;
  currency?: string;
  payment_status?: string;
  special_requests?: string | null;
  loyalty_points_earned?: number;
  created_at?: string;
  updated_at?: string;
  version?: number;
  referral_source_id?: string | null;
  provider_form_responses?: Record<string, Record<string, unknown>> | null;
  customers?: unknown;
  locations?: unknown;
  is_group_booking?: boolean;
  group_booking_id?: string | null;
  booking_services?: Array<{
    id: string;
    offering_id?: string;
    staff_id?: string;
    duration_minutes?: number;
    price?: number;
    scheduled_start_at?: string;
    scheduled_end_at?: string;
    guest_name?: string | null;
    offerings?: { title?: string } | Array<{ title?: string }>;
    staff?: { name?: string } | Array<{ name?: string }>;
  }>;
  booking_products?: Array<{
    id: string;
    product_id?: string;
    product_variant_id?: string | null;
    product_variant?: unknown;
    quantity?: number;
    unit_price?: number;
    total_price?: number;
    products?: { name?: string } | Array<{ name?: string }>;
  }>;
  group_bookings?: { ref_number?: string; booking_participants?: Array<{ id?: string; participant_name?: string; participant_email?: string; participant_phone?: string; is_primary_contact?: boolean }> } | Array<{ ref_number?: string; booking_participants?: unknown[] }>;
  service_packages?: { id?: string; name?: string } | Array<{ id?: string; name?: string }>;
};

/** Booking response with optional provider-only fields */
type BookingResponse = Booking & {
  custom_field_values?: Record<string, string | number | boolean | null>;
  client_memory?: ProviderClientMemory | null;
  provider_points_earned?: number | null;
  awaiting_machine_refunds?: Array<{
    id: string;
    amount: number;
    provider: "yoco";
    since: string | null;
  }>;
  pending_cash_refunds?: Array<{
    id: string;
    amount: number;
    reason: string | null;
    confirmation_deadline_at: string | null;
  }>;
};

/** Minimal booking row fields read in PATCH (from .select("*")) */
type BookingRow = {
  version?: number;
  updated_at?: string;
  scheduled_at?: string;
  location_type?: string;
  customer_id?: string;
  status?: string;
  booking_number?: string;
  subtotal?: number;
  currency?: string;
  loyalty_points_earned?: number;
  ref_number?: string;
  staff_id?: string;
  total_amount?: number;
  payment_status?: string;
  service_name?: string;
};

/** booking_services row with offerings (for conflict check); Supabase can return offerings as array */
type BookingServiceConflictRow = {
  staff_id?: string;
  scheduled_start_at?: string;
  duration_minutes?: number;
  offerings?: { buffer_minutes?: number } | Array<{ buffer_minutes?: number }>;
};

/** Refetched booking after PATCH (with joins) for notifications/response */
type RefetchedBookingRow = BookingDbRow & {
  ref_number?: string;
  scheduled_at?: string;
  total_amount?: number;
  payment_status?: string;
  service_name?: string;
};

/**
 * GET /api/provider/bookings/[id]
 * 
 * Get a specific booking for provider
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    if (!id) {
      return notFoundResponse("Booking ID is required");
    }

    const permissionCheck = await requirePermission("view_calendar", request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const canViewClients =
      user.role === "superadmin" ||
      (await hasPermission(user.id, "view_clients", undefined, request));

    const supabase = await getSupabaseServer(request);
    const supabaseAdmin = getSupabaseAdmin();

    // Get provider ID
    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      console.warn("[GET /api/provider/bookings/[id]] Provider not found for user", user.id);
      return notFoundResponse("Provider not found");
    }

    // calendar_scope=own: 403 CALENDAR_SCOPE_FORBIDDEN unless the booking includes the caller's staff id.
    if (!id.startsWith("group:")) {
      const scopeGate = await assertCalendarScopeAllowsBooking(supabaseAdmin, user.id, providerId, id, request);
      if (scopeGate.allowed === false) return scopeGate.response;
    }

    const tenantId = await resolveTenantIdWithZaFallback(request);
    const tenantRegion = await getTenantRegionConfig(tenantId);
    const lastResortCurrency = tenantRegion?.defaultCurrency ?? LAST_RESORT_CURRENCY;

    // Synthetic group:UUID ids come from the merged bookings list. Return the same merged-row
    // shape as GET /api/provider/bookings (not a 307 to group-bookings, which breaks JSON clients
    // and returns a different payload than the list/detail contract).
    if (id.startsWith("group:")) {
      const groupId = id.slice("group:".length);
      if (!isUuid(groupId)) {
        return errorResponse("Invalid group booking id", "VALIDATION_ERROR", 400);
      }
      const internalUrl = new URL(`/api/provider/group-bookings/${groupId}`, request.nextUrl.origin).toString();
      const res = await fetch(internalUrl, {
        method: "GET",
        headers: internalProviderApiForwardHeaders(request),
      });
      const text = await res.text();
      if (!res.ok) {
        return new NextResponse(text, {
          status: res.status,
          headers: { "Content-Type": res.headers.get("content-type") ?? "application/json" },
        });
      }
      let parsed: { data?: unknown };
      try {
        parsed = JSON.parse(text) as { data?: unknown };
      } catch {
        return errorResponse("Invalid group booking response", "INTERNAL_ERROR", 502);
      }
      const gb = parsed.data as Record<string, unknown> | null | undefined;
      if (!gb || typeof gb !== "object") {
        return notFoundResponse("Group booking not found");
      }

      const branchAccess = await assertProviderUserCanAccessBookingBranch(
        supabaseAdmin,
        user.id,
        user.role,
        providerId,
        (gb.location_id as string | null | undefined) ?? null,
      );
      if (branchAccess.allowed === false) {
        return errorResponse(branchAccess.message, "FORBIDDEN", 403);
      }

      let staffName: string | null = null;
      let locationRow: { id?: string; name?: string; address_line1?: string; city?: string } | null = null;
      if (gb.staff_id) {
        const { data: sm } = await supabaseAdmin
          .from("provider_staff")
          .select("id, name")
          .eq("id", gb.staff_id as string)
          .maybeSingle();
        staffName = (sm as { name?: string } | null)?.name ?? null;
      }
      if (gb.location_id) {
        const { data: loc } = await supabaseAdmin
          .from("provider_locations")
          .select("id, name, address_line1, city")
          .eq("id", gb.location_id as string)
          .maybeSingle();
        locationRow = loc as typeof locationRow;
      }

      const synthetic = buildMergedGroupRowFromGroupDetailApi(gb, {
        lastResortCurrency,
        staffName,
        locationRow,
      });
      return successResponse(
        redactBookingCustomerContact(synthetic, canViewClients) as unknown as BookingResponse,
      );
    }

    // Use admin client for the booking read (same as GET list) so RLS doesn't block
    // provider portal reads; we already scope by provider_id.
    // Match list endpoint: use explicit FK for group_bookings and same relation shape.
    const { data: booking, error } = await supabaseAdmin
      .from("bookings")
      .select(
        `
        *,
        version,
        customers:users!bookings_customer_id_fkey(id, full_name, email, phone, identity_verified, identity_verification_status, rating_average, review_count),
        locations:provider_locations(id, name, address_line1, city),
        providers:providers!bookings_provider_id_fkey(timezone),
        group_bookings!bookings_group_booking_id_fkey(ref_number, booking_participants(id, participant_name, participant_email, participant_phone, is_primary_contact)),
        recurring_appointments!bookings_recurring_series_id_fkey(id, recurrence_rule, start_date, end_date, start_time, frequency, last_booking_date, occurrences, is_active),
        service_packages!bookings_package_id_fkey(id, name),
        booking_services(
          id,
          offering_id,
          staff_id,
          duration_minutes,
          price,
          scheduled_start_at,
          scheduled_end_at,
          guest_name,
          customization,
          offerings:offerings!booking_services_offering_id_fkey(id, title),
          staff:provider_staff(id, name, role)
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
        booking_addons(
          id,
          addon_id,
          addon_name,
          quantity,
          price,
          offerings:offerings!booking_addons_addon_id_fkey(id, title, duration_minutes, applicable_service_ids)
        ),
        additional_charges(id, description, amount, currency, status, refunded_amount, requested_at, paid_at),
        custom_offer:custom_offers!bookings_custom_offer_id_fkey(
          id,
          notes,
          request:custom_requests(
            id,
            description,
            preferred_start_at
          )
        )
      `
      )
      .eq("id", id)
      .eq("provider_id", providerId)
      .maybeSingle();

    if (error || !booking) {
      console.warn("[GET /api/provider/bookings/[id]] Booking not found", { id, providerId, supabaseError: error?.message ?? null });
      return notFoundResponse("Booking not found");
    }

    const branchAccess = await assertProviderUserCanAccessBookingBranch(
      supabaseAdmin,
      user.id,
      user.role,
      providerId,
      (booking as BookingDbRow).location_id ?? null
    );
    if (branchAccess.allowed === false) {
      return errorResponse(branchAccess.message, "FORBIDDEN", 403);
    }

    let bookingData = booking as BookingDbRow;
    if (typeof bookingData.group_booking_id === "string" && bookingData.group_booking_id) {
      const { repairUnpaidProviderGroupChildTotals } = await import(
        "@/lib/bookings/create-group-participant-booking"
      );
      await repairUnpaidProviderGroupChildTotals(
        supabaseAdmin,
        bookingData.group_booking_id,
      ).catch((repairErr) => {
        console.warn("[provider booking detail] group total repair failed", repairErr);
      });
      const reloaded = await supabaseAdmin
        .from("bookings")
        .select(
          `
        *,
        version,
        customers:users!bookings_customer_id_fkey(id, full_name, email, phone, identity_verified, identity_verification_status, rating_average, review_count),
        locations:provider_locations(id, name, address_line1, city),
        providers:providers!bookings_provider_id_fkey(timezone),
        group_bookings!bookings_group_booking_id_fkey(ref_number, booking_participants(id, participant_name, participant_email, participant_phone, is_primary_contact)),
        recurring_appointments!bookings_recurring_series_id_fkey(id, recurrence_rule, start_date, end_date, start_time, frequency, last_booking_date, occurrences, is_active),
        service_packages!bookings_package_id_fkey(id, name),
        booking_services(
          id,
          offering_id,
          staff_id,
          duration_minutes,
          price,
          scheduled_start_at,
          scheduled_end_at,
          guest_name,
          customization,
          offerings:offerings!booking_services_offering_id_fkey(id, title),
          staff:provider_staff(id, name, role)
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
        booking_addons(
          id,
          addon_id,
          addon_name,
          quantity,
          price,
          offerings:offerings!booking_addons_addon_id_fkey(id, title, duration_minutes, applicable_service_ids)
        ),
        additional_charges(id, description, amount, currency, status, refunded_amount, requested_at, paid_at),
        custom_offer:custom_offers!bookings_custom_offer_id_fkey(
          id,
          notes,
          request:custom_requests(
            id,
            description,
            preferred_start_at
          )
        )
      `,
        )
        .eq("id", id)
        .eq("provider_id", providerId)
        .maybeSingle();
      if (reloaded.data) bookingData = reloaded.data as BookingDbRow;
    }
    const pendingWalletGift = await sumPendingWalletGiftBookingPayments(supabaseAdmin, id);
    const [{ data: providerBookingPayments }, { data: providerBookingRefunds }] = await Promise.all([
      supabaseAdmin
        .from("booking_payments")
        .select("id, amount, status, payment_method, payment_provider, payment_provider_data, payment_provider_id, created_at")
        .eq("booking_id", id)
        .order("created_at", { ascending: true }),
      supabaseAdmin
        .from("booking_refunds")
        .select("id, amount, status, refund_method, additional_charge_id, reason, created_at")
        .eq("booking_id", id)
        .order("created_at", { ascending: true }),
    ]);
    const { data: linkedProductOrders } = await supabaseAdmin
      .from("product_orders")
      .select("id, status, fulfillment_type, payment_status")
      .eq("booking_id", id);
    const { data: openDispute } = await supabaseAdmin
      .from("booking_disputes")
      .select("id")
      .eq("booking_id", id)
      .eq("status", "open")
      .maybeSingle();
    const lifecycle = enrichBookingLifecycleFields({
      status: String(bookingData.status ?? ""),
      scheduled_at: String(bookingData.scheduled_at ?? ""),
      location_type: bookingData.location_type,
      current_stage: bookingData.current_stage,
      booking_services: (bookingData.booking_services ?? []) as Array<{
        scheduled_end_at?: string | null;
        duration_minutes?: number | null;
      }>,
    });

    // Repair stale pending_payment bookings whose payment has already been confirmed.
    // The lifecycle status should have advanced to "pending" or "confirmed" after the
    // Paystack webhook/verify fired, but race conditions can leave it stuck.
    // Normalize for this response so the provider sees the correct status immediately,
    // and fire an async DB repair so future reads are also correct.
    const _rawProviderStatus = bookingData.status as string | undefined;
    const _rawProviderPaymentStatus = (bookingData as Record<string, unknown>).payment_status as string | undefined;
    if (
      _rawProviderStatus === "pending_payment" &&
      (_rawProviderPaymentStatus === "paid" || _rawProviderPaymentStatus === "partially_paid")
    ) {
      (bookingData as Record<string, unknown>).status = "pending";
      import("@/lib/bookings/sync-booking-after-paystack-success")
        .then(({ syncBookingAfterPaystackSuccess }) =>
          syncBookingAfterPaystackSuccess(supabaseAdmin, bookingData.id ?? id).catch(() => {})
        )
        .catch(() => {});
    }

    const recurringSeries = (() => {
      const series = (bookingData as { recurring_appointments?: unknown }).recurring_appointments as
        | Record<string, unknown>
        | Array<Record<string, unknown>>
        | null
        | undefined;
      return Array.isArray(series) ? series[0] ?? null : series ?? null;
    })();

    // Resolve the attribution label so detail views can show "Instagram" rather
    // than a bare id. Deactivated sources still resolve — history shouldn't
    // change because the provider retired the source.
    let referralSourceName: string | null = null;
    if (bookingData.referral_source_id) {
      const { data: referralSource } = await supabaseAdmin
        .from("referral_sources")
        .select("name")
        .eq("id", bookingData.referral_source_id)
        .maybeSingle();
      referralSourceName = (referralSource as { name?: string } | null)?.name ?? null;
    }

    const transformedBooking = {
      id: bookingData.id,
      booking_number: bookingData.booking_number,
      customer_id: bookingData.customer_id,
      provider_id: bookingData.provider_id,
      status: mapStatusFromDatabase(bookingData.status ?? "") as BookingResponse["status"],
      db_status: bookingData.status as BookingResponse["db_status"],
      location_type: (bookingData.location_type ?? "at_salon") as BookingResponse["location_type"],
      location_id: bookingData.location_id,
      // Construct address object from individual columns (including house call specific fields)
      address: bookingData.address_line1 ? {
        line1: bookingData.address_line1,
        line2: bookingData.address_line2,
        city: bookingData.address_city,
        state: bookingData.address_state,
        country: bookingData.address_country,
        postal_code: bookingData.address_postal_code,
        latitude: bookingData.address_latitude,
        longitude: bookingData.address_longitude,
        // House call specific fields
        apartment_unit: bookingData.apartment_unit,
        building_name: bookingData.building_name,
        floor_number: bookingData.floor_number,
        access_codes: bookingData.access_codes ? (typeof bookingData.access_codes === 'string' ? JSON.parse(bookingData.access_codes) : bookingData.access_codes) : null,
        parking_instructions: bookingData.parking_instructions,
        location_landmarks: bookingData.location_landmarks,
      } : null,
      // House call instructions (separate from special_requests)
      house_call_instructions: bookingData.house_call_instructions || null,
      scheduled_at: bookingData.scheduled_at,
      completed_at: bookingData.completed_at || null,
      cancelled_at: bookingData.cancelled_at || null,
      cancellation_reason: bookingData.cancellation_reason || null,
      // Services are fetched via booking_services join (include guest_name for group bookings)
      services: (bookingData.booking_services ?? []).map((bs) =>
        mapProviderBookingServiceLineForApi(bs, { defaultTitle: "Unknown Service" }),
      ),
      products: (bookingData.booking_products ?? []).map((bp) => {
        const product = Array.isArray(bp.products) ? bp.products[0] : bp.products;
        return {
        id: bp.id,
        product_id: bp.product_id,
        product_variant_id: bp.product_variant_id,
        product_variant: bp.product_variant,
        product_name: product?.name ?? "Unknown Product",
        quantity: bp.quantity,
        unit_price: bp.unit_price,
        total_price: bp.total_price,
      };
      }),
      addons: mapBookingAddonsForApi(bookingData.booking_addons as BookingAddonJoinRow[] | undefined),
      package_id: computePackageAppliedForDisplay({
        package_id: bookingData.package_id || null,
        customer_package_entitlement_id:
          (bookingData as { customer_package_entitlement_id?: string | null }).customer_package_entitlement_id ?? null,
        discount_amount: Number(bookingData.discount_amount ?? 0),
        promotion_discount_amount: Number(
          (bookingData as { promotion_discount_amount?: number | null }).promotion_discount_amount ?? 0,
        ),
      })
        ? bookingData.package_id || null
        : null,
      package_name: (() => {
        const applied = computePackageAppliedForDisplay({
          package_id: bookingData.package_id || null,
          customer_package_entitlement_id:
            (bookingData as { customer_package_entitlement_id?: string | null }).customer_package_entitlement_id ?? null,
          discount_amount: Number(bookingData.discount_amount ?? 0),
          promotion_discount_amount: Number(
            (bookingData as { promotion_discount_amount?: number | null }).promotion_discount_amount ?? 0,
          ),
        });
        if (!applied) return null;
        const sp = bookingData.service_packages;
        const one = Array.isArray(sp) ? sp[0] : sp;
        return typeof one?.name === "string" ? one.name : null;
      })(),
      subtotal: Number(bookingData.subtotal) || 0,
      discount_amount: Number(bookingData.discount_amount) || 0,
      promotion_discount_amount: Number(
        (bookingData as { promotion_discount_amount?: number | null }).promotion_discount_amount ?? 0,
      ),
      membership_discount_amount: Number(
        (bookingData as { membership_discount_amount?: number | null }).membership_discount_amount ?? 0,
      ),
      loyalty_discount_amount: Number(
        (bookingData as { loyalty_discount_amount?: number | null }).loyalty_discount_amount ?? 0,
      ),
      loyalty_points_used: Number(
        (bookingData as { loyalty_points_used?: number | null }).loyalty_points_used ??
          (bookingData as { loyalty_points_redeemed?: number | null }).loyalty_points_redeemed ??
          0,
      ),
      discount_code: bookingData.discount_code || null,
      discount_reason: bookingData.discount_reason || null,
      tax_amount: Number(bookingData.tax_amount) || 0,
      tax_rate: Number(bookingData.tax_rate) || 0,
      platform_fee_percentage: Number(bookingData.platform_fee_percentage || bookingData.service_fee_percentage || 0),
      platform_fee_amount: Number(bookingData.platform_fee_amount || bookingData.service_fee_amount || 0),
      service_fee_percentage: Number(bookingData.service_fee_percentage || bookingData.platform_fee_percentage || 0),
      service_fee_amount: Number(bookingData.service_fee_amount || bookingData.platform_fee_amount || 0),
      platform_fee_paid_by: bookingData.platform_fee_paid_by ?? bookingData.service_fee_paid_by ?? null,
      service_fee_paid_by: bookingData.service_fee_paid_by ?? bookingData.platform_fee_paid_by ?? null,
      tip_amount: Number(bookingData.tip_amount) || 0,
      travel_fee: Number(bookingData.travel_fee) || 0,
      travel_fee_amount: Number(bookingData.travel_fee) || 0,
      ...bookingDepositTravelFields(bookingData as Record<string, unknown>),
      total_amount: Number(bookingData.total_amount) || 0,
      total_paid: Number(bookingData.total_paid) || 0,
      total_refunded: Number(bookingData.total_refunded) || 0,
      wallet_amount: Number((bookingData as Record<string, unknown>).wallet_amount ?? 0),
      gift_card_amount: Number((bookingData as Record<string, unknown>).gift_card_amount ?? 0),
      display_time_zone: resolveBookingDisplayTimeZone(
        (() => {
          const p = bookingData as { providers?: { timezone?: string | null } | { timezone?: string | null }[] };
          const row = p.providers;
          const one = Array.isArray(row) ? row[0] : row;
          return one?.timezone ?? null;
        })(),
      ),
      outstanding_balance: (() => {
        const tot = Number(bookingData.total_amount ?? 0);
        const paid = Number(bookingData.total_paid ?? 0);
        const refunded = Number(bookingData.total_refunded ?? 0);
        const wallet = Number((bookingData as Record<string, unknown>).wallet_amount ?? 0);
        const gift = Number((bookingData as Record<string, unknown>).gift_card_amount ?? 0);
        type AcRow = { status?: string; amount?: number };
        const unpaidCharges = ((bookingData as unknown as { additional_charges?: AcRow[] }).additional_charges ?? [])
          .filter((ac) => isChargeOutstanding(ac.status))
          .reduce((sum, ac) => addMoney(sum, Number(ac.amount ?? 0)), 0);
        return computeBookingOutstandingDisplay({
          totalAmount: tot,
          totalPaid: paid,
          totalRefunded: refunded,
          walletAmount: wallet,
          giftCardAmount: gift,
          unpaidAdditionalCharges: unpaidCharges,
          paymentStatus: bookingData.payment_status,
          pendingWalletGiftAmount: pendingWalletGift,
        });
      })(),
      pending_wallet_gift_amount: pendingWalletGift,
      currency: bookingData.currency || lastResortCurrency,
      payment_status: (bookingData.payment_status ?? "pending") as BookingResponse["payment_status"],
      payment_method: null, // payment_method_id is the actual column
      special_requests: bookingData.special_requests || null,
      custom_offer: bookingData.custom_offer || null,
      loyalty_points_earned: bookingData.loyalty_points_earned || 0,
      current_stage: (bookingData.current_stage ?? null) as BookingResponse["current_stage"],
      needs_close_out: lifecycle.needs_close_out,
      suggested_close_out_action: lifecycle.suggested_close_out_action,
      suggestedAction: lifecycle.suggested_close_out_action,
      customer_running_late_at:
        (bookingData as { customer_running_late_at?: string | null }).customer_running_late_at ?? null,
      customer_running_late_minutes:
        (bookingData as { customer_running_late_minutes?: number | null }).customer_running_late_minutes ??
        null,
      provider_late_ack_at:
        (bookingData as { provider_late_ack_at?: string | null }).provider_late_ack_at ?? null,
      contact_attempts: (bookingData as { contact_attempts?: unknown }).contact_attempts ?? [],
      estimated_arrival:
        (bookingData as { estimated_arrival?: string | null }).estimated_arrival ?? null,
      provider_eta_minutes:
        (bookingData as { provider_eta_minutes?: number | null }).provider_eta_minutes ?? null,
      // Journey timestamps drive the provider's house-call progress UI.
      provider_en_route_at:
        (bookingData as { provider_en_route_at?: string | null }).provider_en_route_at ?? null,
      provider_arrived_at:
        (bookingData as { provider_arrived_at?: string | null }).provider_arrived_at ?? null,
      started_at: (bookingData as { started_at?: string | null }).started_at ?? null,
      created_at: bookingData.created_at,
      updated_at: bookingData.updated_at,
      version: bookingData.version || 0,
      referral_source_id: bookingData.referral_source_id || null,
      referral_source_name: referralSourceName,
      provider_form_responses: bookingData.provider_form_responses || null,
      // Include joined data for provider portal (customers, locations)
      customers: bookingData.customers || null,
      customer_identity_verified: Boolean((bookingData.customers as any)?.identity_verified),
      locations: bookingData.locations || null,
      recurring_series_id: (bookingData as { recurring_series_id?: string | null }).recurring_series_id || null,
      is_recurring: Boolean((bookingData as { recurring_series_id?: string | null }).recurring_series_id || recurringSeries?.id),
      recurring_series: recurringSeries,
      recurrence_rule: recurringSeries?.recurrence_rule || null,
      recurrence_start_date: recurringSeries?.start_date || null,
      recurrence_end_date: recurringSeries?.end_date || null,
      recurrence_frequency: recurringSeries?.frequency || null,
      recurrence_last_booking_date: recurringSeries?.last_booking_date || null,
      recurrence_occurrences: recurringSeries?.occurrences || null,
      // Booking channel — used for Walk-in / Provider / Online / Custom labeling in UI
      booking_source: (bookingData as { booking_source?: string | null }).booking_source || null,
      // Group booking: for calendar/sidebar (ref + participants). FK join can return array or single.
      is_group_booking: Boolean(bookingData.is_group_booking),
      group_booking_id: bookingData.group_booking_id || null,
      group_booking_ref: (() => {
        const gb = bookingData.group_bookings;
        const one = Array.isArray(gb) ? gb[0] : gb;
        return one?.ref_number ?? null;
      })(),
      participants: (() => {
        const gb = bookingData.group_bookings;
        const one = Array.isArray(gb) ? gb[0] : gb;
        const participants = (one as { booking_participants?: Array<{ id?: string; participant_name?: string; participant_email?: string; participant_phone?: string; is_primary_contact?: boolean }> })?.booking_participants ?? [];
        return participants.map((p) => ({
          id: p.id,
          participant_name: p.participant_name,
          participant_email: p.participant_email,
          participant_phone: p.participant_phone,
          is_primary_contact: p.is_primary_contact,
        }));
      })(),
      // At-home arrival verification (no raw OTP / QR secrets exposed to provider)
      arrival_otp_verified: Boolean((bookingData as { arrival_otp_verified?: boolean }).arrival_otp_verified),
      qr_code_verified: Boolean((bookingData as { qr_code_verified?: boolean }).qr_code_verified),
      arrival_otp_expires_at: (bookingData as { arrival_otp_expires_at?: string | null }).arrival_otp_expires_at ?? null,
      qr_code_expires_at: (bookingData as { qr_code_expires_at?: string | null }).qr_code_expires_at ?? null,
      // Keep true while codes exist but are not verified — even if expired — so provider UIs stay
      // available (customer can refresh; provider can resend). Expiry is a UX hint, not "pending off".
      arrival_otp_pending: (() => {
        const row = bookingData as {
          location_type?: string;
          arrival_otp?: string | null;
          arrival_otp_verified?: boolean | null;
        };
        if (row.location_type !== "at_home") return false;
        if (!row.arrival_otp) return false;
        if (row.arrival_otp_verified) return false;
        return true;
      })(),
      qr_arrival_pending: (() => {
        const row = bookingData as {
          location_type?: string;
          qr_code_data?: unknown;
          qr_code_verified?: boolean | null;
        };
        if (row.location_type !== "at_home") return false;
        if (row.qr_code_data == null) return false;
        if (row.qr_code_verified) return false;
        return true;
      })(),
      product_orders: linkedProductOrders ?? [],
      statement: buildBookingStatement({
        row: bookingData as unknown as Record<string, unknown>,
        linesSubtotal: sumProviderBookingLineSubtotal({
          servicePrices: ((bookingData.booking_services ?? []) as Array<{ price?: number }>).map((row) => row.price),
          addons: ((bookingData as { booking_addons?: Array<{ price?: number | string | null; quantity?: number | string | null }> }).booking_addons ?? []),
          productTotals: ((bookingData.booking_products ?? []) as Array<{ total_price?: number | null; unit_price?: number | null; quantity?: number | null }>).map((row) =>
            row.total_price ?? multiplyMoney(Number(row.unit_price ?? 0), Number(row.quantity ?? 1)),
          ),
          currency: String(bookingData.currency ?? lastResortCurrency),
        }),
        booking_payments: Array.isArray(providerBookingPayments) ? providerBookingPayments : [],
        additional_charges: ((bookingData as { additional_charges?: Array<Record<string, unknown>> }).additional_charges ?? []).map((ac) => ({
          id: String(ac.id),
          description: ac.description as string | undefined,
          amount: ac.amount as number | undefined,
          currency: ac.currency as string | undefined,
          status: ac.status as string | undefined,
          refunded_amount: ac.refunded_amount as number | undefined,
          requested_at: ac.requested_at as string | undefined,
          paid_at: ac.paid_at as string | undefined,
        })),
        booking_refunds: Array.isArray(providerBookingRefunds) ? providerBookingRefunds : [],
        currency: String(bookingData.currency ?? lastResortCurrency),
      }),
      booking_statement_v1: isBookingStatementV1Enabled(),
      has_open_dispute: Boolean(openDispute?.id),
    } as unknown as BookingResponse;

    // Load booking custom field values (provider can read their bookings' values via RLS)
    const { data: valueRows } = await supabase
      .from("custom_field_values")
      .select("custom_field_id, value")
      .eq("entity_type", "booking")
      .eq("entity_id", id);
    if (valueRows && valueRows.length > 0) {
      const { data: fieldDefs } = await supabase
        .from("custom_fields")
        .select("id, name, field_type")
        .eq("entity_type", "booking")
        .in("id", valueRows.map((r) => r.custom_field_id));
      const idToName = new Map((fieldDefs || []).map((f) => [f.id, f.name]));
      const idToType = new Map((fieldDefs || []).map((f) => [f.id, f.field_type]));
      const customFieldValues: Record<string, string | number | boolean | null> = {};
      for (const r of valueRows) {
        const name = idToName.get(r.custom_field_id);
        if (!name) continue;
        const fieldType = idToType.get(r.custom_field_id) || "text";
        let val: string | number | boolean | null = r.value;
        if (fieldType === "number") val = r.value != null ? Number(r.value) : null;
        else if (fieldType === "checkbox") val = r.value === "true" || r.value === "1";
        else if (r.value === undefined) val = null;
        customFieldValues[name] = val as string | number | boolean | null;
      }
      transformedBooking.custom_field_values = customFieldValues;
    }

    // For completed bookings, include provider points earned (from provider_point_transactions)
    if (bookingData.status === "completed" && providerId && id) {
      try {
        const { data: tx, error: txError } = await supabaseAdmin
          .from("provider_point_transactions")
          .select("points")
          .eq("provider_id", providerId)
          .eq("source", "booking_completed")
          .eq("source_id", id)
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle();
        const points = txError ? null : (tx?.points ?? null);
        transformedBooking.provider_points_earned =
          typeof points === "number" && Number.isFinite(points) && points >= 0 ? points : null;
      } catch {
        transformedBooking.provider_points_earned = null;
      }
    }

    if (bookingData.customer_id) {
      const { fetchProviderClientMemory } = await import("@/lib/provider/provider-client-memory");
      const memory = await fetchProviderClientMemory(
        supabaseAdmin,
        providerId,
        bookingData.customer_id,
      );
      if (memory) {
        transformedBooking.client_memory = memory;
      }
    }

    if (id) {
      const { fetchAwaitingMachineRefunds } = await import("@/lib/bookings/awaiting-machine-refunds");
      const awaiting = await fetchAwaitingMachineRefunds(supabaseAdmin, id);
      transformedBooking.awaiting_machine_refunds = awaiting.map((r) => ({
        id: r.id,
        amount: r.amount,
        provider: r.machine_refund_provider,
        since: r.awaiting_machine_since ?? r.created_at,
      }));
      const { fetchPendingCashRefundsForBooking } = await import(
        "@/lib/bookings/cash-refund-confirmation"
      );
      transformedBooking.pending_cash_refunds =
        await fetchPendingCashRefundsForBooking(supabaseAdmin, id);
      const { findOpenTerminalPayments } = await import("@/lib/payments/open-terminal-payments");
      (transformedBooking as unknown as Record<string, unknown>).open_terminal_payments =
        await findOpenTerminalPayments(supabaseAdmin, {
          providerId,
          bookingIds: [id],
          groupBookingId: bookingData.group_booking_id || null,
        });
    }

    return successResponse(redactBookingCustomerContact(transformedBooking, canViewClients));
  } catch (error) {
    return handleApiError(error, "Failed to fetch booking");
  }
}

/**
 * PATCH /api/provider/bookings/[id]
 * 
 * Update booking status (confirm, cancel, complete)
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const body = await request.json();
    const { status } = body;
    const requestedDbStatus = status ? mapStatusToDatabase(status) : undefined;
    const permissionCheck = requestedDbStatus === "cancelled"
      ? await requireAnyPermission(["cancel_appointments", "edit_appointments"], request)
      : await requirePermission("edit_appointments", request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const canViewClients =
      user.role === "superadmin" ||
      (await hasPermission(user.id, "view_clients", undefined, request));

    const supabase = await getSupabaseServer(request);

    // Synthetic group:UUID ids — forward in-process (Bearer + cookies). Cancel uses
    // DELETE /api/provider/group-bookings/:id so child bookings + waitlist match the
    // dedicated group cancel path; other edits use PATCH with only `group_bookings`
    // fields (products JSONB + server recomputed totals via validateAndPriceGroupPackage).
    if (id.startsWith("group:")) {
      const groupId = id.slice("group:".length);
      const raw = body as Record<string, unknown>;
      const internalBase = new URL(`/api/provider/group-bookings/${groupId}`, request.nextUrl.origin).toString();

      if (requestedDbStatus === "cancelled") {
        const cancelPayload: Record<string, unknown> = {};
        if (typeof raw.cancellation_reason === "string" && raw.cancellation_reason.trim()) {
          cancelPayload.cancellation_reason = raw.cancellation_reason.trim();
        }
        const res = await fetch(internalBase, {
          method: "DELETE",
          headers: {
            ...internalProviderApiForwardHeaders(request),
            ...(Object.keys(cancelPayload).length > 0 ? { "Content-Type": "application/json" } : {}),
          },
          body: Object.keys(cancelPayload).length > 0 ? JSON.stringify(cancelPayload) : undefined,
        });
        const text = await res.text();
        return new NextResponse(text, {
          status: res.status,
          headers: {
            "Content-Type": res.headers.get("content-type") ?? "application/json",
          },
        });
      }

      const forward = pickGroupBookingPatchPayload(raw);
      const res = await fetch(internalBase, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          ...internalProviderApiForwardHeaders(request),
        },
        body: JSON.stringify(forward),
      });
      const text = await res.text();
      return new NextResponse(text, {
        status: res.status,
        headers: {
          "Content-Type": res.headers.get("content-type") ?? "application/json",
        },
      });
    }

    // Status is not required if we're updating other fields
    const syncProductOrder = (body as { sync_product_order?: boolean }).sync_product_order === true;
    const patchBodyKeys = Object.keys(body).filter(
      (k) => !["sync_product_order", "version", "updated_at"].includes(k),
    );
    const onlySyncProductOrder = syncProductOrder && patchBodyKeys.length === 0;

    const { 
      scheduled_at, 
      staff_id,
      booking_service_id,
      special_requests,
      // Additional editable fields for full Mangomint-style editing
      duration_minutes: _duration_minutes,
      subtotal,
      total_amount,
      tip_amount,
      discount_amount,
      discount_code,
      discount_reason,
      tax_amount,
      // Note: service_customization is stored in booking_services.customization, not bookings table
      cancellation_reason,
      cancellation_fee,
      cancel_initiator,
      emergency_cancellation,
      refund_rail,
      // Location and address fields
      location_type,
      location_id,
      address_line1,
      address_line2,
      address_city,
      address_state,
      address_postal_code,
      travel_fee,
      // Multiple services and products
      services,
      products,
      // Client arrived (in-salon check-in) - stores WAITING state
      current_stage,
      send_arrival_notification,
      referral_source_id,
      travel_buffer,
      notify_customer,
    } = body;
    
    // Check if any updateable field is provided
    // Note: duration_minutes is stored in booking_services, not bookings table
    const hasUpdates =
      onlySyncProductOrder ||
      status ||
      scheduled_at ||
      staff_id !== undefined ||
      booking_service_id ||
      special_requests !== undefined ||
      subtotal !== undefined ||
      total_amount !== undefined ||
      tip_amount !== undefined ||
      discount_amount !== undefined ||
      discount_code !== undefined ||
      discount_reason !== undefined ||
      tax_amount !== undefined ||
      cancellation_reason !== undefined ||
      cancellation_fee !== undefined ||
      location_type ||
      location_id ||
      address_line1 ||
      travel_fee !== undefined ||
      services !== undefined ||
      products !== undefined ||
      current_stage !== undefined ||
      referral_source_id !== undefined;

    if (!hasUpdates) {
      return errorResponse("At least one field to update is required", "VALIDATION_ERROR", 400);
    }

    // Get provider ID
    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    if (onlySyncProductOrder) {
      const supabaseAdminSync = getSupabaseAdmin();
      const { data: bookingRow } = await supabase
        .from("bookings")
        .select("id, provider_id")
        .eq("id", id)
        .eq("provider_id", providerId)
        .single();
      if (!bookingRow) {
        return notFoundResponse("Booking not found");
      }
      try {
        await syncAppointmentProductOrder(supabaseAdminSync as never, id);
      } catch (orderSyncError) {
        console.error(`[provider/bookings patch] sync_product_order failed for ${id}:`, orderSyncError);
        return errorResponse(
          orderSyncError instanceof Error ? orderSyncError.message : "Product order could not be created",
          "PRODUCT_ORDER_SYNC_FAILED",
          422,
        );
      }
      return successResponse({ booking: { id }, message: "Product order synced" });
    }

    // calendar_scope=own: 403 CALENDAR_SCOPE_FORBIDDEN unless the booking includes the caller's staff id.
    {
      const scopeGate = await assertCalendarScopeAllowsBooking(getSupabaseAdmin(), user.id, providerId, id, request);
      if (scopeGate.allowed === false) return scopeGate.response;
    }

    const tenantId = await resolveTenantIdWithZaFallback(request);
    const tenantRegion = await getTenantRegionConfig(tenantId);
    const lastResortCurrency = tenantRegion?.defaultCurrency ?? LAST_RESORT_CURRENCY;

    // Verify booking belongs to provider
    const { data: booking } = await supabase
      .from("bookings")
      .select("id")
      .eq("id", id)
      .eq("provider_id", providerId)
      .single();

    if (!booking) {
      return notFoundResponse("Booking not found");
    }

    // Get current booking to check status transition and conflict detection
    const { data: currentBooking } = await supabase
      .from("bookings")
      .select("*")
      .eq("id", id)
      .single();

    if (!currentBooking) {
      return notFoundResponse("Booking not found");
    }

    const supabaseAdminPatch = getSupabaseAdmin();

    let cancelOutcome: import("@/lib/bookings/resolve-cancellation-outcome").CancellationOutcome | null =
      null;
    let cancelOutcomeActor: import("@/lib/bookings/resolve-cancellation-outcome").CancelActor | null =
      null;
    if (requestedDbStatus === "cancelled" || requestedDbStatus === "no_show") {
      const { loadCancellationOutcomeForBooking } = await import(
        "@/lib/bookings/load-cancellation-outcome"
      );
      const { assertCancellationAllowed, providerCancelInitiatorToActor } = await import(
        "@/lib/bookings/cancellation-outcome-bridge"
      );
      cancelOutcomeActor =
        requestedDbStatus === "no_show"
          ? "no_show"
          : providerCancelInitiatorToActor(
              typeof cancel_initiator === "string" ? cancel_initiator : null,
            );
      const { outcome } = await loadCancellationOutcomeForBooking(
        supabaseAdminPatch,
        id,
        cancelOutcomeActor,
      );
      if (!outcome) {
        return errorResponse("Could not evaluate cancellation policy", "INTERNAL", 500);
      }
      const gate = assertCancellationAllowed(outcome);
      if (!gate.ok) {
        return errorResponse(gate.message, gate.code, gate.httpStatus);
      }
      cancelOutcome = outcome;
    }
    const branchAccessPatch = await assertProviderUserCanAccessBookingBranch(
      supabaseAdminPatch,
      user.id,
      user.role,
      providerId,
      (currentBooking as { location_id?: string | null }).location_id ?? null
    );
    if (branchAccessPatch.allowed === false) {
      return errorResponse(branchAccessPatch.message, "FORBIDDEN", 403);
    }

    // Conflict detection: Check if booking was modified by another user
    const { version, updated_at } = body;
    if (version !== undefined) {
      // Using version number for optimistic locking (client hint; DB update still uses .eq("version"))
      const clientExpectedVersion = (currentBooking as BookingRow).version || 0;
      if (version !== clientExpectedVersion) {
        return errorResponse(
          "This booking changed, reload",
          "CONFLICT",
          409
        );
      }
    } else if (updated_at) {
      // Alternative: Using updated_at timestamp for conflict detection
      const currentUpdatedAt = new Date((currentBooking as BookingRow).updated_at).getTime();
      const providedUpdatedAt = new Date(updated_at).getTime();
      if (Math.abs(currentUpdatedAt - providedUpdatedAt) > 1000) {
        // More than 1 second difference indicates a conflict
        return errorResponse(
          "This booking changed, reload",
          "CONFLICT",
          409
        );
      }
    }

    // Slot conflict check when rescheduling (scheduled_at or services with new times)
    const isReschedule = scheduled_at != null || (Array.isArray(services) && services.some((s: { scheduled_start_at?: string | null }) => s.scheduled_start_at != null));
    if (isReschedule) {
      const currentStage = String((currentBooking as BookingRow & { current_stage?: string | null }).current_stage ?? "").trim();
      const ACTIVE_JOURNEY_STAGES = new Set(["provider_on_way", "provider_arrived", "service_started"]);
      if (ACTIVE_JOURNEY_STAGES.has(currentStage)) {
        return errorResponse(
          "Cannot reschedule while the provider journey is active. Cancel or complete the visit first.",
          "JOURNEY_ACTIVE",
          400,
        );
      }
      if (scheduled_at && new Date(scheduled_at).getTime() < Date.now() - 60_000) {
        return errorResponse(
          "Cannot reschedule to a time in the past.",
          "INVALID_SCHEDULED_AT",
          400,
        );
      }
      const currentStatusForReschedule = String((currentBooking as BookingRow).status ?? "");
      if (PROVIDER_PATCH_NON_RESCHEDULABLE_STATUSES.has(currentStatusForReschedule)) {
        return errorResponse(
          `Cannot reschedule a ${currentStatusForReschedule} booking`,
          "INVALID_STATUS",
          400,
        );
      }
      const supabaseAdmin = getSupabaseAdmin();
      const { data: currentServices } = await supabaseAdmin
        .from("booking_services")
        .select("staff_id, offering_id, scheduled_start_at, scheduled_end_at, duration_minutes, offerings(buffer_minutes)")
        .eq("booking_id", id)
        .order("scheduled_start_at", { ascending: true });

      let newStart: Date;
      let newEnd: Date;
      let staffId: string | null = staff_id ?? null;

      if (Array.isArray(services) && services.length > 0) {
        const firstWithTime = services.find((s: { scheduled_start_at?: string }) => s.scheduled_start_at);
        const baseAt = scheduled_at ?? (currentBooking as BookingRow).scheduled_at ?? currentServices?.[0]?.scheduled_start_at;
        const startAt = firstWithTime?.scheduled_start_at ?? baseAt;
        newStart = new Date(startAt);
        let endMs = newStart.getTime();
        for (const s of services) {
          const dur = (s.duration ?? s.duration_minutes ?? 60) * 60 * 1000;
          endMs += dur;
        }
        newEnd = new Date(endMs);
        if (staff_id === undefined && currentServices?.[0]) {
          staffId = (currentServices[0] as BookingServiceConflictRow).staff_id ?? null;
        }
      } else {
        const servicesList = (currentServices ?? []) as BookingServiceConflictRow[];
        const durationList = servicesList.map((bs) => Number(bs.duration_minutes) || 60);
        if (durationList.length === 0) {
          newStart = new Date(scheduled_at);
          newEnd = new Date(newStart.getTime() + 60 * 60 * 1000);
        } else {
          const win = computeSequentialServiceWindow(scheduled_at, durationList);
          newStart = win.start;
          newEnd = win.end;
        }
        if (staff_id === undefined && servicesList[0]) {
          staffId = servicesList[0].staff_id ?? null;
        }
      }

      const gridDur = Math.max(
        15,
        Math.min(480, Math.round((newEnd.getTime() - newStart.getTime()) / 60000)),
      );
      const staffForGrid = (currentServices ?? [])
        .map((r) => r.staff_id)
        .filter((x): x is string => !!x);
      const uniqueStaffIds = [...new Set(staffForGrid)];
      const staffIdsCsvGrid = uniqueStaffIds.length > 0 ? uniqueStaffIds.join(",") : null;

      const resourceOfferingIds = [
        ...new Set(
          (currentServices ?? [])
            .map((r: { offering_id?: string | null }) => r.offering_id)
            .filter((x): x is string => !!x),
        ),
      ];

      const effLocationId =
        (location_id ?? (currentBooking as { location_id?: string | null }).location_id) || null;
      const effLocType =
        (location_type as string | undefined) ??
        ((currentBooking as { location_type?: string | null }).location_type || "at_salon");
      const mode = effLocType === "at_home" ? "mobile" : "salon";
      let travelBufferRaw: string | null =
        travel_buffer !== undefined && travel_buffer !== null
          ? String(travel_buffer)
          : mode === "mobile"
            ? null
            : "0";
      if (mode === "mobile") {
        const row = currentBooking as {
          address_line1?: string | null;
          address_city?: string | null;
          address_country?: string | null;
          address_postal_code?: string | null;
          address_latitude?: number | null;
          address_longitude?: number | null;
        };
        const lat = body.address_latitude != null ? Number(body.address_latitude) : Number(row.address_latitude);
        const lng = body.address_longitude != null ? Number(body.address_longitude) : Number(row.address_longitude);
        if (Number.isFinite(lat) && Number.isFinite(lng)) {
          const quote = await calculateTravelFeeForHold(supabaseAdmin, providerId, {
            latitude: lat,
            longitude: lng,
            line1: String(address_line1 ?? row.address_line1 ?? ""),
            city: String(address_city ?? row.address_city ?? ""),
            country: String(body.address_country ?? row.address_country ?? ""),
            postal_code: String(address_postal_code ?? row.address_postal_code ?? ""),
          });
          if (quote.withinServiceArea && quote.bufferMinutes != null) {
            travelBufferRaw = String(quote.bufferMinutes);
          }
        }
      }

      const slotEval = await evaluateProviderSlotAgainstGrid(supabaseAdmin, {
        providerId,
        scheduledAt: newStart,
        durationMinutes: gridDur,
        staffIdsCsv: staffIdsCsvGrid,
        locationId: effLocationId,
        excludeBookingId: id,
        excludeGroupBookingId: (currentBooking as { group_booking_id?: string | null }).group_booking_id ?? undefined,
        mode,
        travelBufferRaw,
        minNoticeMinutes: 0,
        maxAdvanceDays: 365,
        resourceOfferingIds,
      });
      if (!slotEval.ok) {
        return errorResponse(
          slotEval.conflicts[0] ?? "This time slot is not available. Please choose another time.",
          "SLOT_NOT_AVAILABLE",
          409,
        );
      }
    }

    // Validate status transition (strict provider lifecycle, with at-home/at-salon awareness)
    if (requestedDbStatus) {
      const currentDbStatus = (currentBooking as BookingRow).status ?? "";
      const locationType = (currentBooking as BookingRow).location_type ?? null;
      if (
        !isValidProviderBookingStatusTransitionWithContext(currentDbStatus, requestedDbStatus, {
          locationType,
        })
      ) {
        const paymentStatus = (currentBooking as BookingRow).payment_status ?? null;
        return errorResponse(
          getProviderBookingStatusTransitionBlockReason(currentDbStatus, requestedDbStatus, {
            payment_status: paymentStatus,
            locationType,
          }),
          "INVALID_STATUS_TRANSITION",
          400,
          {
            current_status: currentDbStatus,
            requested_status: requestedDbStatus,
            payment_status: paymentStatus,
            location_type: locationType,
          },
        );
      }

      if (requestedDbStatus === "no_show") {
        const { shouldSuppressNoShowAfterRunningLate } = await import(
          "@/lib/bookings/lifecycle-running-late"
        );
        const lateAt = (currentBooking as { customer_running_late_at?: string | null })
          .customer_running_late_at;
        const delayMinutes = Number(
          (currentBooking as { customer_running_late_minutes?: number | null })
            .customer_running_late_minutes ?? 0,
        );
        if (
          shouldSuppressNoShowAfterRunningLate({
            scheduledAt: String((currentBooking as { scheduled_at?: string }).scheduled_at ?? ""),
            delayMinutes,
            customerRunningLateAt: lateAt,
          })
        ) {
          return errorResponse(
            "Customer reported running late — wait until the late window ends before marking no-show.",
            "RUNNING_LATE_WINDOW",
            409,
          );
        }
      }
    }

    // Update booking
    const updateData: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };

    // Update status if provided (map frontend status to database status)
    if (requestedDbStatus) {
      updateData.status = requestedDbStatus;
    }

    // Update current_stage (e.g. client_arrived for in-salon check-in, or null when starting service)
    if (current_stage !== undefined) {
      const locationType = (currentBooking as BookingRow)?.location_type;
      // client_arrived only applies to at-salon; at-home uses provider_on_way/provider_arrived
      if (current_stage === "client_arrived" && locationType === "at_home") {
        console.warn("[provider PATCH bookings/:id] Ignoring client_arrived for at_home booking", { bookingId: id });
      } else {
        updateData.current_stage = current_stage === null || current_stage === "" ? null : current_stage;
      }
    }

    // In-salon: stamp physical check-in time when moving to checked_in or marking client arrived.
    const bookingLocationTypeForCheckIn = (currentBooking as BookingRow)?.location_type;
    if (bookingLocationTypeForCheckIn !== "at_home") {
      const nextStage = updateData.current_stage as string | undefined;
      const nextStatus = updateData.status as string | undefined;
      if (nextStatus === "checked_in" || nextStage === "client_arrived") {
        const existingCit = (currentBooking as Record<string, unknown>).checked_in_time;
        if (existingCit == null || existingCit === "") {
          updateData.checked_in_time = new Date().toISOString();
        }
      }
    }

    // Update scheduled_at if provided (for reschedule)
    if (scheduled_at) {
      updateData.scheduled_at = scheduled_at;
      const prevAt = (currentBooking as BookingRow).scheduled_at;
      const locType = (currentBooking as BookingRow).location_type;
      if (locType === "at_home" && typeof prevAt === "string") {
        const { formatInTimeZone } = await import("date-fns-tz");
        const { normalizeProviderTimezone } = await import("@/lib/availability/time-utils");
        const { data: pTzRow } = await supabaseAdminPatch
          .from("providers")
          .select("timezone")
          .eq("id", providerId)
          .maybeSingle();
        const tz =
          normalizeProviderTimezone((pTzRow as { timezone?: string | null } | null)?.timezone) ??
          "UTC";
        const prevDay = formatInTimeZone(new Date(prevAt), tz, "yyyy-MM-dd");
        const nextDay = formatInTimeZone(new Date(scheduled_at), tz, "yyyy-MM-dd");
        if (prevDay !== nextDay) {
          updateData.current_stage = "confirmed";
          updateData.arrival_otp = null;
          updateData.arrival_otp_verified = false;
          updateData.arrival_otp_expires_at = null;
          updateData.qr_code_data = null;
          updateData.qr_code_verified = false;
          updateData.qr_code_expires_at = null;
        }
      }
    }

    // Update special_requests/notes if provided
    if (special_requests !== undefined) {
      updateData.special_requests = special_requests;
    }

    // Note: duration_minutes is stored in booking_services table, not bookings table
    // To update duration, update the booking_services records via the services array

    // Update pricing fields if provided
    if (subtotal !== undefined) {
      updateData.subtotal = subtotal;
    }
    if (total_amount !== undefined) {
      updateData.total_amount = total_amount;
    }
    if (tip_amount !== undefined) {
      updateData.tip_amount = tip_amount;
    }
    if (discount_amount !== undefined) {
      updateData.discount_amount = discount_amount;
    }
    if (discount_code !== undefined) {
      updateData.discount_code = discount_code;
    }
    if (discount_reason !== undefined) {
      updateData.discount_reason = discount_reason;
    }
    if (tax_amount !== undefined) {
      updateData.tax_amount = tax_amount;
    }
    if (body.tax_rate !== undefined) {
      let rate = Number(body.tax_rate);
      if (Number.isFinite(rate) && rate > 0 && rate < 1) {
        rate = rate * 100;
      }
      updateData.tax_rate = rate;
    }

    const currentForTravel = currentBooking as Record<string, unknown>;
    const nextLocationType = String(location_type ?? currentForTravel.location_type ?? "at_salon");
    let quotedTravelFee: number | undefined;
    const addressTouched =
      location_type !== undefined ||
      address_line1 !== undefined ||
      address_city !== undefined ||
      body.address_latitude != null ||
      body.address_longitude != null;
    if (nextLocationType === "at_home" && addressTouched) {
      const serviceAreaOverride = body.service_area_override === true;
      const overrideReason =
        typeof body.service_area_override_reason === "string"
          ? body.service_area_override_reason.trim()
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
          return errorResponse(
            "A reason is required to override the service area.",
            "VALIDATION_ERROR",
            400,
          );
        }
      }
      const lat =
        body.address_latitude != null
          ? Number(body.address_latitude)
          : Number(currentForTravel.address_latitude);
      const lng =
        body.address_longitude != null
          ? Number(body.address_longitude)
          : Number(currentForTravel.address_longitude);
      const travelResolved = await resolveProviderAtHomeTravel(
        supabaseAdminPatch,
        providerId,
        {
          line1: String(address_line1 ?? currentForTravel.address_line1 ?? ""),
          city: String(address_city ?? currentForTravel.address_city ?? ""),
          state: String(address_state ?? currentForTravel.address_state ?? ""),
          country: String(body.address_country ?? currentForTravel.address_country ?? ""),
          postal_code: String(address_postal_code ?? currentForTravel.address_postal_code ?? ""),
          latitude: Number.isFinite(lat) ? lat : null,
          longitude: Number.isFinite(lng) ? lng : null,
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
      quotedTravelFee = travelResolved.quote.travelFee;
      updateData.travel_fee_quoted = travelResolved.quote.travelFee;
      if (serviceAreaOverride) {
        updateData.service_area_override = true;
        updateData.service_area_override_reason = overrideReason;
      } else {
        updateData.service_area_override = false;
        updateData.service_area_override_reason = null;
        updateData.travel_fee_override_reason = null;
      }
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
        const reason = typeof feeOverride.reason === "string" ? feeOverride.reason.trim() : "";
        if (!reason) {
          return errorResponse(
            "A reason is required to change the travel fee.",
            "VALIDATION_ERROR",
            400,
          );
        }
        quotedTravelFee = roundCurrency(amount, travelResolved.quote.currency);
        updateData.travel_fee_override_reason = reason;
      }
    }

    if (
      nextLocationType === "at_home" &&
      scheduled_at !== undefined &&
      quotedTravelFee === undefined &&
      !addressTouched
    ) {
      const preserveTravelFee =
        Boolean(currentForTravel.service_area_override) ||
        (Number.isFinite(Number(currentForTravel.travel_fee_quoted)) &&
          Math.abs(
            Number(currentForTravel.travel_fee ?? 0) -
              Number(currentForTravel.travel_fee_quoted ?? 0),
          ) > 0.01);
      if (preserveTravelFee) {
        quotedTravelFee = undefined;
      }
    }

    if (
      nextLocationType === "at_home" &&
      scheduled_at !== undefined &&
      quotedTravelFee === undefined
    ) {
      const lat = Number(currentForTravel.address_latitude);
      const lng = Number(currentForTravel.address_longitude);
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        const quote = await calculateTravelFeeForHold(supabaseAdminPatch, providerId, {
          latitude: lat,
          longitude: lng,
          line1: String(currentForTravel.address_line1 ?? ""),
          city: String(currentForTravel.address_city ?? ""),
          country: String(currentForTravel.address_country ?? ""),
          postal_code: String(currentForTravel.address_postal_code ?? ""),
        });
        if (quote.errorCode === "SERVICE_UNAVAILABLE") {
          return errorResponse(
            "Could not verify the travel fee. Please try again.",
            "SERVICE_UNAVAILABLE",
            503,
          );
        }
        if (quote.withinServiceArea) {
          quotedTravelFee = quote.travelFee;
        }
      }
    }
    if (location_type === "at_salon" && String(currentForTravel.location_type ?? "") === "at_home") {
      quotedTravelFee = 0;
    }

    const pricingTouched =
      subtotal !== undefined ||
      total_amount !== undefined ||
      tax_amount !== undefined ||
      body.tax_rate !== undefined ||
      discount_amount !== undefined ||
      tip_amount !== undefined ||
      quotedTravelFee !== undefined ||
      services !== undefined ||
      products !== undefined;
    if (
      pricingTouched &&
      requestedDbStatus !== "cancelled" &&
      requestedDbStatus !== "no_show"
    ) {
      const { data: providerTaxRow } = await supabaseAdminPatch
        .from("providers")
        .select("tenant_id, tax_rate_percent, tax_inclusive, is_vat_registered, vat_number")
        .eq("id", providerId)
        .maybeSingle();
      const resolvedVat = await resolveProviderVat(supabaseAdminPatch, {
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
      const current = currentBooking as Record<string, unknown>;
      const bookingCurrency =
        String(current.currency ?? "").trim().toUpperCase() || LAST_RESORT_CURRENCY;
      const num = (value: unknown) => {
        const n = Number(value ?? 0);
        return Number.isFinite(n) ? n : 0;
      };
      const money = (value: unknown) => roundCurrency(num(value), bookingCurrency);
      const discountAmount = money(updateData.discount_amount ?? current.discount_amount);
      const promotionDiscountAmount = money(current.promotion_discount_amount);
      const membershipDiscountAmount = money(current.membership_discount_amount);
      const loyaltyDiscountAmount = money(current.loyalty_discount_amount);
      const travelFee = money(
        quotedTravelFee !== undefined ? quotedTravelFee : current.travel_fee,
      );
      const nextSubtotal = money(updateData.subtotal ?? current.subtotal);
      const nextServiceFee = serviceFeeForUpdatedSubtotal({
        previousSubtotal: money(current.subtotal),
        nextSubtotal,
        discountAmount,
        promotionDiscountAmount,
        membershipDiscountAmount,
        loyaltyDiscountAmount,
        travelFee,
        percentage: num(body.service_fee_percentage ?? current.service_fee_percentage),
        currentFeeAmount: money(
          body.service_fee_amount !== undefined ? body.service_fee_amount : current.service_fee_amount,
        ),
        currency: bookingCurrency,
      });
      const recomputed = recomputeProviderBookingEditTotals({
        subtotal: nextSubtotal,
        discountAmount,
        promotionDiscountAmount,
        membershipDiscountAmount,
        loyaltyDiscountAmount,
        travelFee,
        tipAmount: money(tip_amount !== undefined ? tip_amount : current.tip_amount),
        serviceFeeAmount: nextServiceFee,
        registered: resolvedVat.registered,
        ratePercent: resolvedVat.ratePercent,
        inclusive: resolvedVat.inclusive,
        currency: bookingCurrency,
        additionalChargesAmount: money(current.additional_charges_amount),
      });
      updateData.subtotal = nextSubtotal;
      updateData.discount_amount = discountAmount;
      updateData.promotion_discount_amount = promotionDiscountAmount;
      updateData.membership_discount_amount = membershipDiscountAmount;
      updateData.loyalty_discount_amount = loyaltyDiscountAmount;
      updateData.travel_fee = travelFee;
      updateData.tip_amount = money(tip_amount !== undefined ? tip_amount : current.tip_amount);
      updateData.tax_amount = recomputed.taxAmount;
      updateData.tax_rate = recomputed.taxRatePercent;
      updateData.total_amount = recomputed.totalAmount;
      updateData.service_fee_amount = nextServiceFee;
      updateData.platform_fee_amount = nextServiceFee;

      const nextTotal = Number(updateData.total_amount ?? currentForTravel.total_amount ?? 0);
      const cappedDeposit = capDepositAmountToTotal({
        depositAmount: Number(updateData.deposit_amount ?? currentForTravel.deposit_amount ?? 0),
        totalAmount: nextTotal,
        currency: bookingCurrency,
      });
      if (
        cappedDeposit <
        Number(updateData.deposit_amount ?? currentForTravel.deposit_amount ?? 0) - 0.01
      ) {
        updateData.deposit_amount = cappedDeposit;
      }
    }

    if (
      scheduled_at &&
      currentForTravel.deposit_due_at &&
      String(currentForTravel.status ?? "") === "pending"
    ) {
      const { data: holdProv } = await supabaseAdminPatch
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
      const nextDue = nextDepositDueAtForReschedule({
        scheduledAt: String(scheduled_at),
        holdHours,
      });
      updateData.deposit_due_at = nextDue;
      // Too close to hold: confirm like create-time short notice, instead of
      // leaving a pending booking with no deposit deadline.
      if (!nextDue) {
        updateData.status = "confirmed";
        updateData.confirmed_at = new Date().toISOString();
      }
    }

    if (body.service_fee_percentage !== undefined) {
      updateData.service_fee_percentage = body.service_fee_percentage;
    }
    if (body.service_fee_amount !== undefined && !pricingTouched) {
      updateData.service_fee_amount = body.service_fee_amount;
    }
    if (body.service_fee_paid_by !== undefined) {
      updateData.service_fee_paid_by = body.service_fee_paid_by;
    }

    // Note: service_customization is stored in booking_services.customization, not bookings table
    // To update customization, update the booking_services records via the services array

    // Update cancellation reason if provided (for cancellations)
    if (cancellation_reason !== undefined) {
      updateData.cancellation_reason = cancellation_reason;
    }
    
    if (cancellation_fee !== undefined) {
      updateData.cancellation_fee = cancellation_fee;
    } else if (cancelOutcome && (requestedDbStatus === "cancelled" || requestedDbStatus === "no_show")) {
      updateData.cancellation_fee = cancelOutcome.feeRetained;
    }
    const resolvedCancellationFee = Number(
      updateData.cancellation_fee ??
        (currentBooking as Record<string, unknown>).cancellation_fee ??
        0,
    );

    if (
      requestedDbStatus === "cancelled" ||
      requestedDbStatus === "no_show" ||
      cancellation_fee !== undefined
    ) {
      const current = currentBooking as Record<string, unknown>;
      const currentTotal = Number(current.total_amount ?? 0);
      const currentFee = Number(current.cancellation_fee ?? 0);
      const adjustedTotal = totalAmountAfterCancellationFeeChange(
        currentTotal,
        currentFee,
        resolvedCancellationFee,
      );
      if (adjustedTotal !== undefined) {
        updateData.total_amount = adjustedTotal;
      } else {
        // Same fee: leave money columns out of SET so UPDATE OF validation triggers skip.
        delete updateData.cancellation_fee;
      }
    }
    
    // Update location type if provided
    if (location_type !== undefined) {
      updateData.location_type = location_type;
    }
    
    // A house call is not tied to a salon branch.
    if (location_type === "at_home") {
      updateData.location_id = null;
    } else if (location_id !== undefined) {
      updateData.location_id = location_id;
    }
    
    // Update address fields if provided (for at-home appointments)
    if (address_line1 !== undefined) {
      updateData.address_line1 = address_line1;
    }
    if (address_line2 !== undefined) {
      updateData.address_line2 = address_line2;
    }
    if (address_city !== undefined) {
      updateData.address_city = address_city;
    }
    if (address_state !== undefined) {
      updateData.address_state = address_state;
    }
    if (address_postal_code !== undefined) {
      updateData.address_postal_code = address_postal_code;
    }
    
    // Update travel fee if provided
    if (quotedTravelFee !== undefined) {
      updateData.travel_fee = quotedTravelFee;
    }

    // Update referral source if provided (must belong to this provider)
    if (referral_source_id !== undefined) {
      if (referral_source_id === null || referral_source_id === "") {
        updateData.referral_source_id = null;
      } else {
        const { data: src } = await supabase
          .from("referral_sources")
          .select("id")
          .eq("id", referral_source_id)
          .eq("provider_id", providerId)
          .eq("is_active", true)
          .maybeSingle();
        if (src) updateData.referral_source_id = referral_source_id;
        // If invalid, leave existing value (don't overwrite)
      }
    }

    // Increment version for optimistic locking
    const currentVersion = (currentBooking as BookingRow).version || 0;
    updateData.version = currentVersion + 1;

    // Update current_stage for at-home bookings
    // Use the mapped database status for the check
    const dbStatus = updateData.status;
    const locationType = (currentBooking as BookingRow)?.location_type;

    if (requestedDbStatus === "cancelled" || requestedDbStatus === "no_show") {
      updateData.cancelled_by = user.id;
    }

    if (dbStatus && locationType === "at_home") {
      // At-home bookings have additional stages
      if (dbStatus === "confirmed") {
        updateData.current_stage = "confirmed";
      } else if (dbStatus === "in_progress") {
        // If service is starting, set stage to service_started
        // (provider should have already arrived via start-journey/arrive endpoints)
        updateData.current_stage = "service_started";
      } else if (dbStatus === "completed") {
        updateData.current_stage = "service_completed";
        updateData.completed_at = new Date().toISOString();
      } else if (dbStatus === "cancelled") {
        // Clear current_stage on cancellation
        updateData.current_stage = null;
        updateData.cancelled_at = new Date().toISOString();
      }
    } else if (dbStatus && locationType === "at_salon") {
      // Walk-in/salon bookings don't use current_stage, but we should handle completed_at
      if (dbStatus === "completed") {
        updateData.completed_at = new Date().toISOString();
      } else if (dbStatus === "cancelled") {
        updateData.cancelled_at = new Date().toISOString();
      }
    }

    // Every location type must stamp the timestamp. Reports and payout holds
    // treat a completed booking with a null completed_at as unfinished.
    Object.assign(
      updateData,
      missingBookingStatusTimestamp(typeof dbStatus === "string" ? dbStatus : undefined, updateData, new Date().toISOString()),
    );

    if (dbStatus === "completed" && (currentBooking as BookingRow).status !== "completed") {
      const allowUnpaid = body?.allow_unpaid === true || body?.allow_unpaid === "true";
      const unpaidReason = typeof body?.unpaid_reason === "string" ? body.unpaid_reason.trim() : "";
      if (allowUnpaid && !unpaidReason) {
        return errorResponse(
          "A reason is required to complete with an outstanding balance.",
          "BALANCE_DUE_REASON_REQUIRED",
          400,
        );
      }
      const { isProviderOwnerOrManager } = await import("@/lib/auth/permissions");
      if (allowUnpaid && !(await isProviderOwnerOrManager(user.id, request))) {
        return errorResponse(
          "Only someone who manages the team or the books can complete with an outstanding balance.",
          "FORBIDDEN",
          403,
        );
      }
      const { evaluateSingleBookingCompletion } = await import("@/lib/bookings/completion-guards");
      const completionCheck = await evaluateSingleBookingCompletion(supabaseAdminPatch, {
        providerId,
        booking: currentBooking as Parameters<typeof evaluateSingleBookingCompletion>[1]["booking"],
        allowUnpaid,
      });
      if (!completionCheck.allowed) {
        const primary = completionCheck.blockers[0]!;
        return errorResponse(primary.message, primary.code, 409, {
          blockers: completionCheck.blockers,
          amount: primary.amount,
          balance_due: completionCheck.balanceDue,
        });
      }
      if (allowUnpaid && completionCheck.balanceDue > 0.01) {
        await supabaseAdminPatch.from("booking_events").insert({
          booking_id: id,
          event_type: "completed_with_balance",
          event_data: { reason: unpaidReason, balance_due: completionCheck.balanceDue },
          created_by: user.id,
        });
      }
    }

    const stockTaken: BookingRetailStockLine[] = [];
    const stockReturned: BookingRetailStockLine[] = [];
    if (dbStatus === "completed" && (currentBooking as BookingRow).status !== "completed") {
      try {
        stockTaken.push(...(await deductBookingRetailStock(supabaseAdminPatch, id)));
      } catch (stockErr) {
        return errorResponse(
          stockErr instanceof Error ? stockErr.message : "Product stock could not be deducted",
          "STOCK_ERROR",
          409,
        );
      }
    }
    const previousStatusForStock = (currentBooking as BookingRow).status;
    if (
      (dbStatus === "cancelled" && previousStatusForStock !== "cancelled") ||
      (dbStatus === "no_show" && previousStatusForStock !== "no_show")
    ) {
      try {
        stockReturned.push(...(await restoreBookingRetailStock(supabaseAdminPatch, id)));
      } catch (stockErr) {
        return errorResponse(
          stockErr instanceof Error ? stockErr.message : "Product stock could not be restored",
          "STOCK_ERROR",
          409,
        );
      }
    }

    if (dbStatus === "in_progress" && previousStatusForStock !== "in_progress") {
      const roomHold = await holdRequiredRoomsForScheduledVisit(supabaseAdminPatch, id);
      if (!roomHold.ok) return errorResponse(roomHold.message, roomHold.code, roomHold.status);
    }

    const previousLocation = String((currentBooking as BookingRow).location_type ?? "at_salon");
    const nextLocation = location_type !== undefined ? String(location_type) : previousLocation;
    const movingHome = nextLocation === "at_home" && previousLocation !== "at_home";
    const movingToSalon = nextLocation !== "at_home" && previousLocation === "at_home";
    const roomsAddedForSalonMove: string[] = [];
    if (movingToSalon) {
      const beforeLoad = await supabaseAdminPatch
        .from("booking_resources")
        .select("resource_id")
        .eq("booking_id", id);
      if (beforeLoad.error && beforeLoad.error.code !== "42P01") {
        return errorResponse(
          "We could not confirm that room is free right now. Please try again in a moment.",
          "SEAT_CHECK_UNAVAILABLE",
          503,
        );
      }
      const before = new Set(
        ((beforeLoad.data ?? []) as Array<{ resource_id?: string }>)
          .map((row) => String(row.resource_id ?? ""))
          .filter(Boolean),
      );
      const roomHold = await holdRequiredRoomsForScheduledVisit(supabaseAdminPatch, id, "at_salon");
      if (!roomHold.ok) return errorResponse(roomHold.message, roomHold.code, roomHold.status);
      const afterLoad = await supabaseAdminPatch
        .from("booking_resources")
        .select("resource_id")
        .eq("booking_id", id);
      for (const row of (afterLoad.data ?? []) as Array<{ resource_id?: string }>) {
        const resourceId = String(row.resource_id ?? "");
        if (resourceId && !before.has(resourceId)) roomsAddedForSalonMove.push(resourceId);
      }
    }

    // Use service role: RLS only allows the provider *owner* to UPDATE bookings; staff with
    // permission + branch checks above can still update through this route.
    // Enforce optimistic lock: UPDATE only succeeds if version still matches the row we read.
    const { data: updatedRows, error: updateError } = await supabaseAdminPatch
      .from("bookings")
      .update(updateData)
      .eq("id", id)
      .eq("version", currentVersion)
      .select("id");

    if (updateError || !updatedRows || updatedRows.length === 0) {
      if (roomsAddedForSalonMove.length > 0) {
        await supabaseAdminPatch
          .from("booking_resources")
          .delete()
          .eq("booking_id", id)
          .in("resource_id", roomsAddedForSalonMove);
      }
      try {
        await lineUpBookingStockWithSavedStatus(supabaseAdminPatch, id, stockTaken, stockReturned);
      } catch (undoErr) {
        console.error("[provider PATCH bookings/:id] stock could not be lined up after the visit was not saved:", undoErr);
        return errorResponse(
          "This booking changed, and the product stock could not be put back in line with it.",
          "STOCK_ERROR",
          409,
        );
      }
    }

    if (updateError) {
      const mapped = providerBookingUpdateErrorResponse(
        id,
        updateError as {
          code?: string;
          message?: string;
          details?: string;
          hint?: string;
        },
      );
      if (mapped) {
        return mapped;
      }
      throw updateError;
    }

    if (!updatedRows || updatedRows.length === 0) {
      return errorResponse(
        "This booking changed, reload",
        "CONFLICT",
        409
      );
    }

    if (dbStatus === "completed" && previousStatusForStock !== "completed") {
      await releaseFinishedVisitTail(supabaseAdminPatch, id, new Date());
    }
    if (movingHome) {
      await releaseSalonFloorResources(supabaseAdminPatch, id);
    }

    if (dbStatus === "cancelled") {
      await returnPackageSessionAfterCancel(supabaseAdminPatch, id);
    }

    try {
      const rescheduled =
        typeof scheduled_at === "string" &&
        scheduled_at.trim().length > 0 &&
        scheduled_at !== String((currentBooking as BookingRow).scheduled_at ?? "");
      if (dbStatus === "cancelled" || rescheduled) {
        const { syncProviderCalendarAfterBookingChange } = await import(
          "@/lib/provider-portal/booking-calendar-change"
        );
        await syncProviderCalendarAfterBookingChange(
          supabaseAdminPatch,
          id,
          dbStatus === "cancelled" ? "cancelled" : "rescheduled",
        );
      }
    } catch (calendarErr) {
      console.warn("[provider PATCH bookings/:id] calendar sync update failed:", calendarErr);
      Sentry.captureException(calendarErr, {
        tags: { workflow: "provider_booking_calendar_sync" },
        extra: { bookingId: id },
      });
    }

    const linkedGroupId = (currentBooking as { group_booking_id?: string | null }).group_booking_id;
    if (linkedGroupId && updateData.status !== undefined) {
      try {
        await syncGroupBookingStatusFromChildren(supabaseAdminPatch, linkedGroupId);
      } catch (syncErr) {
        console.warn("[provider PATCH bookings/:id] group status sync failed:", syncErr);
      }
    }

    const actorProfile = user as {
      full_name?: string | null;
      email?: string | null;
    };
    const actorName = actorProfile.full_name?.trim() || "Provider";

    try {
      if (
        typeof scheduled_at === "string" &&
        scheduled_at.trim().length > 0 &&
        scheduled_at !== String((currentBooking as BookingRow).scheduled_at ?? "")
      ) {
        await supabaseAdminPatch.from("booking_audit_log").insert({
          booking_id: id,
          event_type: "rescheduled",
          event_data: {
            previous_scheduled_at: (currentBooking as BookingRow).scheduled_at,
            new_scheduled_at: scheduled_at,
          },
          created_by: user.id,
          created_by_name: actorName,
        });
      }
    } catch (auditErr) {
      console.warn("[provider PATCH bookings/:id] reschedule audit log failed:", auditErr);
    }

    try {
      if (requestedDbStatus === "cancelled" && cancellation_reason) {
        await supabaseAdminPatch.from("booking_audit_log").insert({
          booking_id: id,
          event_type: "updated",
          event_data: {
            field: "cancellation_reason",
            reason: cancellation_reason,
          },
          created_by: user.id,
          created_by_name: actorName,
        });
      }
    } catch (auditErr2) {
      console.warn("[provider PATCH bookings/:id] cancellation reason audit log failed:", auditErr2);
    }

    // Finance settlement for cancellations and no-shows (refunds + ledger + loyalty).
    const updatedToCancelled = updateData.status === "cancelled";
    const updatedToNoShow = updateData.status === "no_show";
    const preCancelGrossTotal = Number((currentBooking as Record<string, unknown>)?.total_amount ?? 0);
    let cancellationSettlementResult:
      | import("@/lib/bookings/settle-booking-cancellation").SettleBookingCancellationResult
      | null = null;
    let cancelNotifyCurrency: string | undefined;
    let awaitingMachineRefundId: string | null = null;

    if (updatedToCancelled || updatedToNoShow) {
      try {
        const { settleBookingCancellation } = await import("@/lib/bookings/settle-booking-cancellation");
        const { settleParamsFromCancellationOutcome } = await import(
          "@/lib/bookings/cancellation-outcome-bridge"
        );
        const { getTenantRegionConfig } = await import("@/lib/regions/config");
        const { LAST_RESORT_CURRENCY } = await import("@/lib/regions/last-resort-currency");

        const cb = currentBooking as Record<string, unknown>;
        const bookingTenantId = cb.tenant_id as string | null;
        const tenantRegion = bookingTenantId ? await getTenantRegionConfig(bookingTenantId) : null;
        const currency =
          (cb.currency as string) || tenantRegion?.defaultCurrency || LAST_RESORT_CURRENCY;
        cancelNotifyCurrency = currency;

        const financialSnapshot = {
          id,
          provider_id: providerId,
          customer_id: cb.customer_id as string | null,
          booking_number: cb.booking_number as string | null,
          tenant_id: bookingTenantId,
          subtotal: cb.subtotal as number | null,
          discount_amount: cb.discount_amount as number | null,
          tax_amount: cb.tax_amount as number | null,
          service_fee_amount: cb.service_fee_amount as number | null,
          travel_fee: cb.travel_fee as number | null,
          tip_amount: cb.tip_amount as number | null,
          total_amount: preCancelGrossTotal,
          total_paid: cb.total_paid as number | null,
          total_refunded: cb.total_refunded as number | null,
          wallet_amount: cb.wallet_amount as number | null,
          gift_card_amount: cb.gift_card_amount as number | null,
          loyalty_points_used: cb.loyalty_points_used as number | null,
          loyalty_points_redeemed: cb.loyalty_points_redeemed as number | null,
          loyalty_points_earned: cb.loyalty_points_earned as number | null,
        };

        if (cancelOutcome && cancelOutcomeActor) {
          cancellationSettlementResult = await settleBookingCancellation({
            ...settleParamsFromCancellationOutcome(cancelOutcome, cancelOutcomeActor, {
              booking: financialSnapshot,
              currency,
              refundBookingTotal: preCancelGrossTotal,
              refundRail:
                refund_rail === "terminal" || refund_rail === "wallet" ? refund_rail : undefined,
            }),
          });
        } else if (updatedToNoShow) {
          cancellationSettlementResult = await settleBookingCancellation({
            booking: financialSnapshot,
            cancelledBy: "no_show",
            currency,
            policy: null,
            explicitCancellationFee: resolvedCancellationFee,
            refundBookingTotal: preCancelGrossTotal,
          });
        } else {
          cancellationSettlementResult = await settleBookingCancellation({
            booking: financialSnapshot,
            cancelledBy: "provider",
            currency,
            policy: null,
            explicitCancellationFee: resolvedCancellationFee,
            refundBookingTotal: preCancelGrossTotal,
            refundRail:
              refund_rail === "terminal" || refund_rail === "wallet" ? refund_rail : undefined,
          });

          // When provider chose the card machine rail, start the terminal reverse.
          // If it fails, credit the terminal portion to wallet so money is not stranded.
          if (
            refund_rail === "terminal" &&
            cancellationSettlementResult &&
            cancellationSettlementResult.terminalRefundDue > 0.01
          ) {
            try {
              const { initiatePaycloudRefund } = await import("@/lib/payments/initiate-paycloud-refund");
              const { getPaycloudNotifyUrl } = await import("@/lib/payments/paycloud-credentials");
              const { data: pcSale } = await getSupabaseAdmin()
                .from("provider_paycloud_payments")
                .select("id, terminal_id")
                .eq("provider_id", providerId)
                .eq("booking_id", id)
                .eq("status", "successful")
                .in("trans_type", [1, 11])
                .order("created_at", { ascending: false })
                .limit(1)
                .maybeSingle();
              if (pcSale?.id) {
                const initiated = await initiatePaycloudRefund({
                  supabase: getSupabaseAdmin(),
                  providerId,
                  paymentId: pcSale.id,
                  amount: cancellationSettlementResult.terminalRefundDue,
                  processedBy: user.id,
                  notifyUrl: getPaycloudNotifyUrl(request),
                  terminalId: pcSale.terminal_id,
                });
                if (initiated.ok === false) {
                  const { processBookingRefund } = await import("@/lib/bookings/refund-processing");
                  const fallbackPolicy = {
                    id: "provider_cancel_terminal_fallback",
                    provider_id: providerId,
                    location_type: null,
                    hours_before_cutoff: 0,
                    grace_window_minutes: 0,
                    policy_text: "Terminal refund unavailable — wallet fallback",
                    late_cancellation_type: "full_refund" as const,
                    is_active: true,
                    refund_percentage: 100,
                    fee_amount: 0,
                    fee_type: "fixed" as const,
                  };
                  await processBookingRefund(id, preCancelGrossTotal, currency, fallbackPolicy, {
                    isLateCancellation: false,
                    maxWalletCredit: cancellationSettlementResult.terminalRefundDue,
                  });
                  cancellationSettlementResult = {
                    ...cancellationSettlementResult,
                    walletRefundAmount:
                      cancellationSettlementResult.walletRefundAmount +
                      cancellationSettlementResult.terminalRefundDue,
                    terminalRefundDue: 0,
                  };
                }
              }
            } catch (terminalRefundErr) {
              console.error("[provider PATCH] terminal cancel refund failed:", terminalRefundErr);
            }
          }

          if (
            cancellationSettlementResult &&
            cancellationSettlementResult.terminalRefundProvider === "yoco" &&
            cancellationSettlementResult.terminalRefundDue > 0.01
          ) {
            try {
              const { createAwaitingYocoRefund, pickYocoRefundPaymentId } = await import(
                "@/lib/bookings/awaiting-machine-refunds"
              );
              const { fetchBookingPaymentsForRefundCap } = await import(
                "@/lib/bookings/booking-refund-limits"
              );
              const payments = await fetchBookingPaymentsForRefundCap(
                getSupabaseAdmin(),
                id,
                bookingTenantId,
              );
              const awaiting = await createAwaitingYocoRefund(getSupabaseAdmin(), {
                bookingId: id,
                amount: cancellationSettlementResult.terminalRefundDue,
                paymentId: pickYocoRefundPaymentId(payments),
                reason:
                  (typeof cancellation_reason === "string" && cancellation_reason.trim()) ||
                  "Booking cancelled — refund back to card",
                createdBy: user.id,
                currency,
              });
              awaitingMachineRefundId = awaiting?.id ?? null;
            } catch (awaitErr) {
              console.error("[provider PATCH] could not record awaiting Yoco refund:", awaitErr);
            }
          }
        }
      } catch (settleErr) {
        console.error("[provider PATCH] booking cancellation settlement failed:", settleErr);
      }
    }

    // Send "client arrived" notification if requested (in-salon only, server-side)
    if (send_arrival_notification && updateData.current_stage === "client_arrived") {
      try {
        const { notifyCustomerArrivedSalon } = await import("@/lib/notifications/notification-service");
        await notifyCustomerArrivedSalon(id);
      } catch (e) {
        console.warn("Customer arrived notification failed:", e);
      }
    }

    // Refetch booking with all joins to include staff names, services, products
    // Note: staff is accessed via booking_services.staff, not directly from bookings
    const { data: initialBooking, error: fetchError } = await supabaseAdminPatch
      .from("bookings")
      .select(
        `
        *,
        version,
        customers:users!bookings_customer_id_fkey(id, full_name, email, phone, identity_verified, identity_verification_status),
        locations:provider_locations(id, name, address_line1, city),
        booking_services(
          id,
          offering_id,
          staff_id,
          duration_minutes,
          price,
          scheduled_start_at,
          customization,
          offerings:offerings!booking_services_offering_id_fkey(id, title),
          staff:provider_staff(id, name, role)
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
        additional_charges(amount,status),
        ${BOOKING_ADDONS_SELECT}
      `
      )
      .eq("id", id)
      .single();

    if (fetchError || !initialBooking) {
      throw fetchError || new Error("Failed to fetch updated booking");
    }

    let updatedBooking: typeof initialBooking = initialBooking;
    const supabaseAdmin = supabaseAdminPatch;

    const refetchBookingAfterBookingServicesMutation = async () => {
      const { data: refetched } = await supabaseAdminPatch
        .from("bookings")
        .select(
          `
          *,
          version,
          customers:users!bookings_customer_id_fkey(id, full_name, email, phone, identity_verified, identity_verification_status),
          locations:provider_locations(id, name, address_line1, city),
          booking_services(
            id,
            offering_id,
            staff_id,
            duration_minutes,
            price,
            scheduled_start_at,
            customization,
            offerings:offerings!booking_services_offering_id_fkey(id, title),
            staff:provider_staff(id, name, role)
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
              description,
              preferred_start_at
            )
          ),
          additional_charges(amount,status),
          ${BOOKING_ADDONS_SELECT}
        `
        )
        .eq("id", id)
        .single();
      if (refetched) updatedBooking = refetched;
    };

    // Replace entire service line (explicit array from client)
    if (services !== undefined && Array.isArray(services)) {
      const currentStatusForServices = String((currentBooking as BookingRow).status ?? "");
      if (BOOKING_SERVICE_EDIT_LOCKED_STATUSES.has(currentStatusForServices)) {
        return errorResponse(
          "Services cannot be edited after a booking is completed or closed. Create a sale/refund adjustment instead.",
          "SERVICE_EDIT_LOCKED",
          400,
        );
      }
      type ServiceUpdateInput = {
        scheduled_start_at?: string;
        duration?: number;
        serviceId?: string;
        offering_id?: string;
        staff_id?: string | null;
        staffId?: string | null;
        price?: number;
        currency?: string;
        add_on_ids?: string[];
      };

      const baseScheduledAt = scheduled_at || (currentBooking as BookingRow).scheduled_at;
      const servicesToInsert = services.map((service: ServiceUpdateInput) => {
        const startAt = service.scheduled_start_at || baseScheduledAt;
        const duration = service.duration ?? 60;
        const start = new Date(startAt);
        const end = new Date(start.getTime() + duration * 60 * 1000);
        const lineStaffId =
          service.staff_id ?? service.staffId ?? staff_id ?? (currentBooking as BookingRow).staff_id ?? null;
        return {
          booking_id: id,
          offering_id: service.serviceId || service.offering_id,
          staff_id: lineStaffId,
          duration_minutes: duration,
          price: service.price || 0,
          currency: service.currency || lastResortCurrency,
          scheduled_start_at: start.toISOString(),
          scheduled_end_at: end.toISOString(),
        };
      });

      let nextResourceIds: string[] | null = servicesToInsert.length === 0 ? [] : null;
      if (servicesToInsert.length > 0) {
        try {
          const {
            checkResourceAvailability,
            getActiveOfferingResourceLinks,
            resolveBookingResourceIds,
            linksForVisitMode,
          } = await import("@/lib/resources/assignment");
          const offeringIds = servicesToInsert
            .map((service) => service.offering_id)
            .filter((offeringId): offeringId is string => typeof offeringId === "string" && offeringId.length > 0);
          const links = linksForVisitMode(
            await getActiveOfferingResourceLinks(supabaseAdminPatch, offeringIds),
            nextLocation,
          );
          const { data: existingRooms } = await supabaseAdminPatch
            .from("booking_resources")
            .select("resource_id")
            .eq("booking_id", id);
          const previousSeatCounts: Record<string, number> = {};
          for (const room of existingRooms ?? []) {
            const resourceId = String((room as { resource_id?: string }).resource_id ?? "");
            if (!resourceId) continue;
            previousSeatCounts[resourceId] = (previousSeatCounts[resourceId] ?? 0) + 1;
          }
          const uniqueResourceIds = resolveBookingResourceIds(links, Object.keys(previousSeatCounts));
          const seatsNeeded: Record<string, number> = {};
          for (const resourceId of uniqueResourceIds) {
            seatsNeeded[resourceId] = Math.max(1, previousSeatCounts[resourceId] ?? 1);
          }
          nextResourceIds = uniqueResourceIds.flatMap((resourceId) =>
            Array.from({ length: seatsNeeded[resourceId] ?? 1 }, () => resourceId),
          );
          if (uniqueResourceIds.length > 0) {
            const starts = servicesToInsert.map((service) => new Date(service.scheduled_start_at).getTime());
            const ends = servicesToInsert.map((service) => new Date(service.scheduled_end_at).getTime());
            const roomCheck = await checkResourceAvailability(
              supabaseAdminPatch,
              uniqueResourceIds,
              new Date(Math.min(...starts)),
              new Date(Math.max(...ends)),
              id,
              undefined,
              seatsNeeded,
            );
            if (!roomCheck.available) {
              return errorResponse(
                "A required room or piece of equipment is full for this time. Choose another time.",
                "RESOURCE_CONFLICT",
                409,
              );
            }
          }
        } catch (resourceErr) {
          console.warn("[provider booking patch] resource pre-check skipped", resourceErr);
          nextResourceIds = null;
        }
      }

      await supabaseAdminPatch
        .from("booking_services")
        .delete()
        .eq("booking_id", id);

      if (servicesToInsert.length > 0) {
        const { error: servicesError } = await supabaseAdminPatch
          .from("booking_services")
          .insert(servicesToInsert);

        if (servicesError) {
          console.error("Error updating booking_services:", servicesError);
          throw servicesError;
        }
      }

      if (nextResourceIds) {
        await supabaseAdminPatch.from("booking_resources").delete().eq("booking_id", id);
        if (nextResourceIds.length > 0) {
          const { assignResourcesToBooking } = await import("@/lib/resources/assignment");
          const starts = servicesToInsert.map((service) => new Date(service.scheduled_start_at).getTime());
          const ends = servicesToInsert.map((service) => new Date(service.scheduled_end_at).getTime());
          await assignResourcesToBooking(
            supabaseAdminPatch,
            nextResourceIds.map((resourceId) => ({
              booking_id: id,
              resource_id: resourceId,
              scheduled_start_at: new Date(Math.min(...starts)).toISOString(),
              scheduled_end_at: new Date(Math.max(...ends)).toISOString(),
            })),
          );
        }
      }

      const addonIdsFromServices = [
        ...new Set(
          services
            .flatMap((s: ServiceUpdateInput) =>
              Array.isArray(s.add_on_ids) ? s.add_on_ids.filter(Boolean) : [],
            )
            .map((id) => String(id)),
        ),
      ];
      await supabaseAdminPatch.from("booking_addons").delete().eq("booking_id", id);
      if (addonIdsFromServices.length > 0) {
        const { data: addonOfferings } = await supabaseAdminPatch
          .from("offerings")
          .select("id, price, title")
          .in("id", addonIdsFromServices);
        const priceById = new Map(
          (addonOfferings ?? []).map((o: { id: string; price?: number; title?: string }) => [
            o.id,
            Number(o.price ?? 0),
          ]),
        );
        const nameById = new Map(
          (addonOfferings ?? []).map((o: { id: string; title?: string }) => [
            o.id,
            String(o.title ?? "Add-on"),
          ]),
        );
        const rows = addonIdsFromServices.map((addonId) => ({
          booking_id: id,
          addon_id: addonId,
          addon_name: nameById.get(addonId) ?? "Add-on",
          quantity: 1,
          price: priceById.get(addonId) ?? 0,
          currency: lastResortCurrency,
        }));
        const { error: addonSyncErr } = await supabaseAdminPatch.from("booking_addons").insert(rows);
        if (addonSyncErr) {
          console.error("Error syncing booking_addons:", addonSyncErr);
          return errorResponse(
            "The booking was updated, but add-ons could not be saved. Please try again.",
            "BOOKING_ADDONS_FAILED",
            422,
          );
        }
      }

      // Refetch so response includes new services
      const { data: refetchedServices } = await supabaseAdminPatch
        .from("bookings")
        .select(
          `
          *,
          version,
          customers:users!bookings_customer_id_fkey(id, full_name, email, phone, identity_verified, identity_verification_status),
          locations:provider_locations(id, name, address_line1, city),
          booking_services(
            id,
            offering_id,
            staff_id,
            duration_minutes,
            price,
            scheduled_start_at,
            customization,
            offerings:offerings!booking_services_offering_id_fkey(id, title),
            staff:provider_staff(id, name, role)
          ),
          booking_products(
            id,
            product_id,
            quantity,
            unit_price,
            total_price,
            products:products!booking_products_product_id_fkey(id, name, retail_price)
          ),
          custom_offer:custom_offers!bookings_custom_offer_id_fkey(
            id,
            notes,
            request:custom_requests(
              id,
              description,
              preferred_start_at
            )
          ),
          additional_charges(amount,status),
          ${BOOKING_ADDONS_SELECT}
        `
        )
        .eq("id", id)
        .single();
      if (refetchedServices) updatedBooking = refetchedServices;
    } else if (scheduled_at) {
      // Pure reschedule (or staff + time): chain booking_services from new anchor so rows stay
      // consistent with bookings.scheduled_at and conflict detection.
      await rescheduleBookingServicesSequential(supabaseAdminPatch, id, scheduled_at, {
        ...(staff_id !== undefined ? { staffId: staff_id } : {}),
      });
      await refetchBookingAfterBookingServicesMutation();
    } else if (staff_id !== undefined && typeof booking_service_id === "string" && booking_service_id) {
      const { data: line, error: lineErr } = await supabaseAdminPatch
        .from("booking_services")
        .select("id")
        .eq("id", booking_service_id)
        .eq("booking_id", id)
        .maybeSingle();
      if (lineErr) throw lineErr;
      if (!line) {
        return errorResponse("Booking service line not found", "NOT_FOUND", 404);
      }
      const { error: lineStaffErr } = await supabaseAdminPatch
        .from("booking_services")
        .update({ staff_id })
        .eq("id", booking_service_id)
        .eq("booking_id", id);
      if (lineStaffErr) throw lineStaffErr;
      await refetchBookingAfterBookingServicesMutation();
    } else if (staff_id !== undefined) {
      await updateAllBookingServicesStaff(supabaseAdminPatch, id, staff_id);
      await refetchBookingAfterBookingServicesMutation();
    }

    // Update products if provided
    if (products !== undefined && Array.isArray(products)) {
      const currentStatusForProducts = String((currentBooking as BookingRow).status ?? "");
      if (["completed", "cancelled", "no_show"].includes(currentStatusForProducts)) {
        return errorResponse(
          "Products cannot be edited after a booking is completed or closed. Create a sale/refund adjustment instead.",
          "PRODUCT_EDIT_LOCKED",
          400,
        );
      }

      const { data: existingProductRows } = await supabaseAdminPatch
        .from("booking_products")
        .select("id, product_id, product_variant_id, quantity, stock_deducted_at")
        .eq("booking_id", id);
      const existingRows = (existingProductRows ?? []) as ExistingBookingProductRow[];
      const existingReserved = buildExistingReservedQuantities(existingRows);

      const productValidation = await validateProviderBookingProducts(
        supabaseAdminPatch,
        providerId,
        products,
        { existingReservedQuantities: existingReserved },
      );
      if (productValidation.ok === false) {
        return errorResponse(
          productValidation.message,
          productValidation.code,
          productValidation.code === "PRODUCT_VALIDATION_FAILED" ? 503 : 400,
        );
      }

      const stockAlreadyHeld = existingRows.some((row) => row.stock_deducted_at);
      const stockDeductedAtForNewRows = stockAlreadyHeld ? new Date().toISOString() : null;
      let insertedProductIds: string[] = [];

      if (productValidation.products.length > 0) {
        const productsToInsert = productValidation.products.map((product) => ({
          booking_id: id,
          product_id: product.productId,
          product_variant_id: product.productVariantId,
          quantity: product.quantity,
          unit_price: product.unitPrice,
          total_price: product.totalPrice,
          staff_id: null,
          ...(stockDeductedAtForNewRows && product.trackStock
            ? { stock_deducted_at: stockDeductedAtForNewRows }
            : {}),
        }));

        const { data: insertedProducts, error: productsError } = await supabaseAdminPatch
          .from("booking_products")
          .insert(productsToInsert)
          .select("id");

        if (productsError) {
          console.error("Error updating booking_products:", productsError);
          return errorResponse(
            "The booking was updated, but product items could not be saved. Please try again.",
            "BOOKING_PRODUCTS_FAILED",
            422,
          );
        }
        insertedProductIds = ((insertedProducts ?? []) as Array<{ id: string }>).map((row) => row.id);
      }

      const stockReconcile = await reconcileBookingProductStockOnEdit(supabaseAdminPatch, {
        providerId,
        bookingId: id,
        actorUserId: user.id,
        existingRows,
        newProducts: productValidation.products,
      });
      if (stockReconcile.ok === false) {
        if (insertedProductIds.length > 0) {
          await supabaseAdminPatch.from("booking_products").delete().in("id", insertedProductIds);
        }
        return errorResponse(stockReconcile.message, stockReconcile.code, 400);
      }

      const existingIds = existingRows.map((row) => row.id).filter((rowId): rowId is string => Boolean(rowId));
      if (existingIds.length > 0) {
        const { error: deleteError } = await supabaseAdminPatch
          .from("booking_products")
          .delete()
          .in("id", existingIds);
        if (deleteError) {
          await reverseReconciledBookingProductStock(supabaseAdminPatch, {
            providerId,
            bookingId: id,
            actorUserId: user.id,
            deductLines: stockReconcile.deductLines,
            restockLines: stockReconcile.restockLines,
          });
          if (insertedProductIds.length > 0) {
            await supabaseAdminPatch.from("booking_products").delete().in("id", insertedProductIds);
          }
          return errorResponse(
            "Product items could not be saved. Stock was left unchanged.",
            "BOOKING_PRODUCTS_FAILED",
            422,
          );
        }
      }

      const [{ data: servicePriceRows, error: servicePriceError }, { data: addonPriceRows, error: addonPriceError }, { data: providerTaxRow, error: providerTaxError }] =
        await Promise.all([
          supabaseAdminPatch.from("booking_services").select("price").eq("booking_id", id),
          supabaseAdminPatch.from("booking_addons").select("price, quantity").eq("booking_id", id),
          supabaseAdminPatch
            .from("providers")
            .select("tenant_id, tax_rate_percent, tax_inclusive, is_vat_registered, vat_number")
            .eq("id", providerId)
            .maybeSingle(),
        ]);
      if (servicePriceError || addonPriceError || providerTaxError) {
        console.error("Error loading lines to reprice booking after products:", {
          servicePriceError,
          addonPriceError,
          providerTaxError,
        });
        return errorResponse(
          "Products were saved, but the booking total could not be updated. Please try again.",
          "BOOKING_PRODUCT_TOTALS_FAILED",
          422,
        );
      }

      const resolvedVat = await resolveProviderVat(supabaseAdminPatch, {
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

      const currentMoney = currentBooking as Record<string, unknown>;
      const bookingCurrency =
        String(currentMoney.currency ?? "").trim().toUpperCase() || LAST_RESORT_CURRENCY;
      const money = (value: unknown) => {
        const n = Number(value ?? 0);
        return Number.isFinite(n) ? roundCurrency(n, bookingCurrency) : 0;
      };
      const lineSubtotal = sumProviderBookingLineSubtotal({
        servicePrices: (servicePriceRows ?? []).map((row) => (row as { price?: number | string | null }).price),
        addons: (addonPriceRows ?? []) as Array<{ price?: number | string | null; quantity?: number | string | null }>,
        productTotals: productValidation.products.map((product) => product.totalPrice),
        currency: bookingCurrency,
      });
      const discountAmount = money(updateData.discount_amount ?? currentMoney.discount_amount);
      const promotionDiscountAmount = money(currentMoney.promotion_discount_amount);
      const membershipDiscountAmount = money(currentMoney.membership_discount_amount);
      const loyaltyDiscountAmount = money(currentMoney.loyalty_discount_amount);
      const travelFee = money(updateData.travel_fee ?? currentMoney.travel_fee);
      const keptPlatformFee = platformFeeKeptOnRetailAdd({
        currentFeeAmount: money(currentMoney.service_fee_amount),
        currentPercentage: Number(currentMoney.service_fee_percentage ?? currentMoney.platform_fee_percentage) || 0,
        nextSubtotal: lineSubtotal,
        discountAmount,
        promotionDiscountAmount,
        membershipDiscountAmount,
        loyaltyDiscountAmount,
        travelFee,
        currency: bookingCurrency,
      });
      const nextServiceFee = keptPlatformFee.feeAmount;
      const recomputed = recomputeProviderBookingEditTotals({
        subtotal: lineSubtotal,
        discountAmount,
        promotionDiscountAmount,
        membershipDiscountAmount,
        loyaltyDiscountAmount,
        travelFee,
        tipAmount: money(updateData.tip_amount ?? currentMoney.tip_amount),
        serviceFeeAmount: nextServiceFee,
        registered: resolvedVat.registered,
        ratePercent: resolvedVat.ratePercent,
        inclusive: resolvedVat.inclusive,
        currency: bookingCurrency,
        additionalChargesAmount: money(currentMoney.additional_charges_amount),
      });
      const nextPaymentStatus = paymentStatusAfterBookingTotal({
        totalAmount: recomputed.totalAmount,
        totalPaid: money(currentMoney.total_paid),
        totalRefunded: money(currentMoney.total_refunded),
        currentStatus: currentMoney.payment_status as string | null,
      });
      const retailMoneyPatch = {
        subtotal: lineSubtotal,
        discount_amount: discountAmount,
        promotion_discount_amount: promotionDiscountAmount,
        membership_discount_amount: membershipDiscountAmount,
        loyalty_discount_amount: loyaltyDiscountAmount,
        travel_fee: travelFee,
        tip_amount: money(updateData.tip_amount ?? currentMoney.tip_amount),
        tax_amount: recomputed.taxAmount,
        tax_rate: recomputed.taxRatePercent,
        service_fee_amount: nextServiceFee,
        platform_fee_amount: nextServiceFee,
        service_fee_percentage: keptPlatformFee.percentage,
        platform_fee_percentage: keptPlatformFee.percentage,
        total_amount: recomputed.totalAmount,
        payment_status: nextPaymentStatus,
      };
      const { error: retailTotalsError } = await supabaseAdminPatch
        .from("bookings")
        .update(retailMoneyPatch)
        .eq("id", id);
      if (retailTotalsError) {
        console.error("Error updating booking totals after products:", retailTotalsError);
        return errorResponse(
          "Products were saved, but the booking total could not be updated. Please try again.",
          "BOOKING_PRODUCT_TOTALS_FAILED",
          422,
        );
      }
      Object.assign(updatedBooking as object, retailMoneyPatch);

      try {
        await syncAppointmentProductOrder(supabaseAdminPatch as never, id);
      } catch (orderSyncError) {
        console.error(
          `[provider/bookings patch] failed to sync appointment product order for booking ${id}:`,
          orderSyncError,
        );
      }
    }

    // Get customer ID for notifications
    const customerId = (currentBooking as BookingRow).customer_id;
    const previousStatus = (currentBooking as BookingRow).status;

    // Send notifications for status changes
    if (dbStatus && dbStatus !== previousStatus) {
      try {
        const {
          sendCancellationNotification,
          sendBookingConfirmationNotification,
          sendServiceStartedNotification,
          sendServiceCompletedNotification,
        } = await import('@/lib/bookings/notifications');

        // §Release-audit 2026-04: service-lifecycle transitions were silent
        // on the customer side when routed through the generic PATCH route
        // (only the dedicated /start-service and /complete-service endpoints
        // know the customer should be told). Fire these before the
        // else-chain below so they always run, regardless of whether the
        // caller also moved `scheduled_at` in the same PATCH body.
        if (dbStatus === "in_progress" && previousStatus !== "in_progress") {
      await sendServiceStartedNotification(id);
        } else if (dbStatus === "completed" && previousStatus !== "completed") {
          await sendServiceCompletedNotification(id);
        }

        if (dbStatus === "cancelled") {
          const { cancellationNoticeFromSettlement } = await import(
            "@/lib/bookings/cancellation-outcome-bridge"
          );
          const noticeCurrency =
            cancelNotifyCurrency ||
            String((currentBooking as { currency?: string | null }).currency ?? "");
          const refundInfo = cancellationSettlementResult
            ? cancellationNoticeFromSettlement({
                currency: noticeCurrency,
                walletRefundAmount: cancellationSettlementResult.walletRefundAmount ?? 0,
                refundSucceeded: cancellationSettlementResult.refundResult?.success === true,
                giftCardRestored: cancellationSettlementResult.giftCardVoidAttempted === true,
                giftValueStillDue: cancellationSettlementResult.giftValueStillDue === true,
                inPersonRefundDue: cancellationSettlementResult.inPersonCashRefundDue,
                terminalRefundDue: cancellationSettlementResult.terminalRefundDue,
              }).refundInfo
            : cancellationNoticeFromSettlement({
                currency: noticeCurrency,
                walletRefundAmount: 0,
                refundSucceeded: false,
                settlementFailed: true,
              }).refundInfo;
          if (emergency_cancellation === true) {
            const { notifyEmergencyCancellation } = await import(
              "@/lib/notifications/notification-service"
            );
            const { customerBookingChannels } = await import(
              "@/lib/notifications/customer-booking-channels"
            );
            const bookingTenantId = (currentBooking as { tenant_id?: string | null }).tenant_id;
            await notifyEmergencyCancellation(
              id,
              typeof cancellation_reason === "string" && cancellation_reason.trim()
                ? cancellation_reason.trim()
                : "Emergency cancellation",
              refundInfo,
              await customerBookingChannels(bookingTenantId ?? null),
            );
          } else {
            await sendCancellationNotification(id, {
              cancelledBy: "provider",
              refundInfo,
              cancellationReason: cancellation_reason || null,
              walletRefund:
                cancellationSettlementResult &&
                cancellationSettlementResult.refundResult?.success === true &&
                (cancellationSettlementResult.walletRefundAmount ?? 0) > 0.009
                  ? cancellationSettlementResult.walletRefundAmount
                  : undefined,
              feeRetained: cancellationSettlementResult?.cancellationFeeApplied,
              currency: cancelNotifyCurrency,
            });
          }

          try {
            const { matchWaitlistOnCancellation } = await import("@/lib/waitlist/matching");
            await matchWaitlistOnCancellation(supabaseAdmin, id);
          } catch (waitlistErr) {
            console.error("[provider PATCH cancel] waitlist matching failed:", waitlistErr);
          }

          // Retail stock is returned before the visit is marked cancelled.
        } else if (dbStatus === "no_show") {
          const { notifyCustomerNoShow } = await import("@/lib/notifications/notification-service");
          await notifyCustomerNoShow(
            id,
            cancellationSettlementResult?.cancellationFeeApplied ?? 0,
          );
        } else if (
          dbStatus === "confirmed" &&
          previousStatus !== "confirmed" &&
          previousStatus !== "in_progress" &&
          previousStatus !== "completed"
        ) {
          // Send confirmation notification for any pending-ish → confirmed
          // transition (pending, pending_payment, booked). This wrapper is now
          // the single source for the confirmation push + in-app row; the legacy
          // inline block was removed to stop duplicate/US-locale notifications.
          await sendBookingConfirmationNotification(id);
        } else if (dbStatus === "completed") {
          // Customer loyalty earn is handled by DB trigger on status -> completed.

          // Award provider points for completed booking (same as complete-service)
          if (providerId && id) {
            awardPointsForBooking(providerId, id).catch((err) =>
              console.error("Failed to award provider points on completion:", err)
            );
          }

          // Retail stock is taken before the visit is marked complete.

          // Completion notification is handled by the database notification system below
          // No additional action needed here
        }
      } catch (notificationError) {
        // Log but don't fail the update if notification fails
        console.error('Failed to send status change notification:', notificationError);
      }
    }

    let rescheduleNotificationSent = false;
    const shouldNotifyCustomer = notify_customer !== false;
    const previousScheduledAt = (currentBooking as BookingRow).scheduled_at;
    const didReschedule =
      Boolean(scheduled_at) && scheduled_at !== previousScheduledAt;

    if (didReschedule && shouldNotifyCustomer) {
      try {
        const { sendRescheduleNotification } = await import("@/lib/bookings/notifications");
        await sendRescheduleNotification(
          id,
          new Date(String(previousScheduledAt)),
          new Date(String(scheduled_at)),
        );
        rescheduleNotificationSent = true;
        const { resetBookingReminderNotifications } = await import(
          "@/lib/bookings/reset-booking-reminder-notifications"
        );
        await resetBookingReminderNotifications(supabaseAdminPatch, id);
      } catch (rescheduleNotifErr) {
        console.error("[provider PATCH] failed to send reschedule notification:", rescheduleNotifErr);
      }
    }

    // Create audit log entry for status change
    const eventTypeMap: Record<string, string> = {
      confirmed: "confirmed",
      in_progress: "service_started",
      completed: "service_completed",
      cancelled: "cancelled",
    };

    const eventType = dbStatus ? eventTypeMap[String(dbStatus)] : null;
    if (eventType) {
      // Create booking event (existing system)
      await supabase
        .from("booking_events")
        .insert({
          booking_id: id,
          event_type: eventType,
          event_data: {
            previous_status: (currentBooking as BookingRow)?.status,
            new_status: status,
          },
          created_by: user.id,
        });

      // Create audit log entry (new comprehensive system)
      try {
        const { data: userData } = await supabase
          .from("users")
          .select("full_name")
          .eq("id", user.id)
          .single();

        await supabase
          .from("booking_audit_log")
          .insert({
            booking_id: id,
            event_type: "status_changed",
            event_data: {
              previous_status: (currentBooking as BookingRow)?.status,
              new_status: status,
              field: "status",
              old_value: (currentBooking as BookingRow)?.status,
              new_value: status,
              reason: body.cancellation_reason || null,
            },
            created_by: user.id,
            created_by_name: userData?.full_name || "System",
          });
      } catch (auditError) {
        // Log but don't fail the request if audit logging fails
        console.error("Failed to create audit log entry:", auditError);
      }
    }

    // Notify customer for cases NOT already handled by the lifecycle wrappers above
    // (confirmed, in_progress, completed, cancelled, no_show, reschedule are all covered).
    // Only create an in-app bell row here for genuinely unhandled updates such as
    // staff assignment or minor field edits — the template-based wrappers above
    // already emit push + in-app for the main lifecycle transitions.
    if (customerId) {
      try {
        const bookingNumber = (updatedBooking as RefetchedBookingRow)?.ref_number || (currentBooking as BookingRow)?.ref_number || "";
        const previousStatusForNotif = (currentBooking as BookingRow)?.status;
        const newStatusForNotif = dbStatus || previousStatusForNotif;
        const wasRescheduledForNotif = didReschedule && rescheduleNotificationSent;

        // Skip statuses already handled by the dedicated wrapper block above so
        // customers never receive duplicate notifications.
        const handledByWrapper =
          dbStatus === "confirmed" ||
          dbStatus === "in_progress" ||
          dbStatus === "completed" ||
          dbStatus === "cancelled" ||
          dbStatus === "no_show" ||
          wasRescheduledForNotif;

        if (!handledByWrapper) {
          let notificationTitle = "Booking Update";
          let notificationMessage = "";
          let notificationType = "booking_update";

          if (staff_id && staff_id !== (currentBooking as BookingRow)?.staff_id) {
            notificationTitle = "Staff Assigned";
            notificationMessage = `A staff member has been assigned to your booking${bookingNumber ? ` (${bookingNumber})` : ""}.`;
            notificationType = "booking_staff_changed";
          } else if (dbStatus && newStatusForNotif !== previousStatusForNotif) {
            const statusMessages: Record<string, string> = {
              checked_in: "You have been checked in.",
              waiting: "Your provider is preparing for your appointment.",
              pending: "Your booking is pending confirmation.",
            };
            notificationMessage =
              statusMessages[String(newStatusForNotif)] ||
              `Your booking${bookingNumber ? ` (${bookingNumber})` : ""} status has been updated.`;
            notificationType = "booking_status_update";
          } else {
            notificationMessage = `Your booking${bookingNumber ? ` (${bookingNumber})` : ""} has been updated.`;
          }

          if (notificationMessage) {
            const { insertNotification } = await import("@/lib/notifications/insert-notification");
            await insertNotification({
              user_id: customerId,
              type: notificationType,
              title: notificationTitle,
              message: notificationMessage,
              data: {
                booking_id: id,
                booking_number: bookingNumber,
                status: newStatusForNotif,
                previous_status: previousStatusForNotif,
              },
              action_url: `/account-settings/bookings/${id}`,
            });
          }
        }
      } catch (notifError) {
        console.error("Error creating customer notification:", notifError);
      }
    }

    try {
      await syncAppointmentProductOrder(supabaseAdminPatch as never, id);
    } catch (orderSyncError) {
      console.error(
        `[provider/bookings patch] failed to refresh appointment product order for booking ${id}:`,
        orderSyncError,
      );
    }

    // Transform the fetched booking to match Booking type (same as GET endpoint)
    const bookingData = updatedBooking as BookingDbRow;
    const pendingWalletGift = await sumPendingWalletGiftBookingPayments(supabaseAdminPatch, id);

    // Same pending_payment normalization as the GET path above.
    const _patchRawStatus = bookingData.status as string | undefined;
    const _patchRawPaymentStatus = (bookingData as Record<string, unknown>).payment_status as string | undefined;
    if (
      _patchRawStatus === "pending_payment" &&
      (_patchRawPaymentStatus === "paid" || _patchRawPaymentStatus === "partially_paid")
    ) {
      (bookingData as Record<string, unknown>).status = "pending";
    }

    const patchUnpaidCharges = Array.isArray((bookingData as any).additional_charges)
      ? (bookingData as any).additional_charges
          .filter((charge: any) => isChargeOutstanding(charge?.status))
          .reduce((sum: number, charge: any) => addMoney(sum, Number(charge?.amount || 0)), 0)
      : 0;
    const patchWalletAmount = Number((bookingData as any).wallet_amount ?? 0);
    const patchGiftCardAmount = Number((bookingData as any).gift_card_amount ?? 0);
    const transformedBooking: Booking = {
      id: bookingData.id,
      booking_number: bookingData.booking_number,
      customer_id: bookingData.customer_id,
      provider_id: bookingData.provider_id,
      status: mapStatusFromDatabase(bookingData.status),
      db_status: bookingData.status as BookingStatus,
      current_stage: bookingData.current_stage || null,
      location_type: bookingData.location_type,
      location_id: bookingData.location_id,
      address: bookingData.address_line1 ? {
        line1: bookingData.address_line1,
        line2: bookingData.address_line2,
        city: bookingData.address_city,
        state: bookingData.address_state,
        country: bookingData.address_country,
        postal_code: bookingData.address_postal_code,
        latitude: bookingData.address_latitude,
        longitude: bookingData.address_longitude,
        apartment_unit: bookingData.apartment_unit,
        building_name: bookingData.building_name,
        floor_number: bookingData.floor_number,
        access_codes: bookingData.access_codes,
        parking_instructions: bookingData.parking_instructions,
        location_landmarks: bookingData.location_landmarks,
      } : null,
      house_call_instructions: bookingData.house_call_instructions || null,
      scheduled_at: bookingData.scheduled_at,
      completed_at: bookingData.completed_at || null,
      cancelled_at: bookingData.cancelled_at || null,
      cancellation_reason: bookingData.cancellation_reason || null,
      custom_offer: bookingData.custom_offer || null,
      services: (bookingData.booking_services ?? []).map((bs) =>
        mapProviderBookingServiceLineForApi(bs, { defaultTitle: "Unknown Service" }),
      ),
      products: (bookingData.booking_products ?? []).map((bp) => {
        const product = Array.isArray(bp.products) ? bp.products[0] : bp.products;
        return {
        id: bp.id,
        product_id: bp.product_id,
        product_variant_id: bp.product_variant_id,
        product_variant: bp.product_variant,
        product_name: product?.name ?? "Unknown Product",
        quantity: bp.quantity,
        unit_price: bp.unit_price,
        total_price: bp.total_price,
      };
      }),
      addons: mapBookingAddonsForApi(bookingData.booking_addons as BookingAddonJoinRow[] | undefined),
      package_id: bookingData.package_id || null,
      subtotal: Number(bookingData.subtotal) || 0,
      discount_amount: Number(bookingData.discount_amount) || 0,
      promotion_discount_amount: Number(
        (bookingData as { promotion_discount_amount?: number | null }).promotion_discount_amount ?? 0,
      ),
      membership_discount_amount: Number(
        (bookingData as { membership_discount_amount?: number | null }).membership_discount_amount ?? 0,
      ),
      loyalty_discount_amount: Number(
        (bookingData as { loyalty_discount_amount?: number | null }).loyalty_discount_amount ?? 0,
      ),
      loyalty_points_used: Number(
        (bookingData as { loyalty_points_used?: number | null }).loyalty_points_used ??
          (bookingData as { loyalty_points_redeemed?: number | null }).loyalty_points_redeemed ??
          0,
      ),
      discount_code: bookingData.discount_code || null,
      discount_reason: bookingData.discount_reason || null,
      tax_amount: Number(bookingData.tax_amount) || 0,
      tax_rate: Number(bookingData.tax_rate) || 0,
      service_fee_percentage: Number(bookingData.service_fee_percentage) || 0,
      service_fee_amount: Number(bookingData.service_fee_amount) || 0,
      tip_amount: Number(bookingData.tip_amount) || 0,
      travel_fee: Number(bookingData.travel_fee) || 0,
      ...bookingDepositTravelFields(bookingData as Record<string, unknown>),
      total_amount: Number(bookingData.total_amount) || 0,
      total_paid: Number(bookingData.total_paid) || 0,
      total_refunded: Number(bookingData.total_refunded) || 0,
      wallet_amount: patchWalletAmount,
      gift_card_amount: patchGiftCardAmount,
      currency: bookingData.currency || lastResortCurrency,
      payment_status: bookingData.payment_status,
      payment_method: null,
      additional_charges: (bookingData as any).additional_charges || [],
      outstanding_balance: computeBookingOutstandingDisplay({
        totalAmount: Number(bookingData.total_amount || 0),
        totalPaid: Number(bookingData.total_paid || 0),
        totalRefunded: Number(bookingData.total_refunded || 0),
        walletAmount: patchWalletAmount,
        giftCardAmount: patchGiftCardAmount,
        unpaidAdditionalCharges: patchUnpaidCharges,
        paymentStatus: bookingData.payment_status,
        pendingWalletGiftAmount: pendingWalletGift,
      }),
      pending_wallet_gift_amount: pendingWalletGift,
      special_requests: bookingData.special_requests || null,
      loyalty_points_earned: bookingData.loyalty_points_earned || 0,
      created_at: bookingData.created_at,
      updated_at: bookingData.updated_at,
      version: bookingData.version || 0,
    } as unknown as Booking & { version: number };

    try {
      const { invalidateAvailabilityCache } = await import("@/lib/availability/cache-invalidation");
      const { formatInTimeZone } = await import("date-fns-tz");
      const { normalizeProviderTimezone } = await import("@/lib/availability/time-utils");

      const { data: pTzRow } = await supabaseAdminPatch
        .from("providers")
        .select("timezone")
        .eq("id", providerId)
        .maybeSingle();
      const tz =
        normalizeProviderTimezone((pTzRow as { timezone?: string | null } | null)?.timezone) ??
        "UTC";

      const { data: svcStaff } = await supabaseAdminPatch
        .from("booking_services")
        .select("staff_id")
        .eq("booking_id", id);

      const staffIds = Array.from(
        new Set(
          (svcStaff ?? [])
            .map((r: { staff_id?: string | null }) => r.staff_id)
            .filter((sid: string | null | undefined): sid is string => Boolean(sid)),
        ),
      );

      const prevScheduledAt = (currentBooking as BookingRow).scheduled_at;
      const nextScheduledAt = bookingData.scheduled_at;

      const didReschedule =
        scheduled_at != null &&
        typeof prevScheduledAt === "string" &&
        typeof nextScheduledAt === "string" &&
        prevScheduledAt !== nextScheduledAt;

      const didCancel = requestedDbStatus === "cancelled";

      if (staffIds.length && (didReschedule || didCancel)) {
        const dates = new Set<string>();
        if (prevScheduledAt) {
          dates.add(formatInTimeZone(new Date(prevScheduledAt), tz, "yyyy-MM-dd"));
        }
        if (didReschedule && nextScheduledAt) {
          dates.add(formatInTimeZone(new Date(nextScheduledAt), tz, "yyyy-MM-dd"));
        }
        for (const sid of staffIds) {
          for (const d of dates) {
            await invalidateAvailabilityCache(supabaseAdminPatch, sid, d);
          }
        }
      }
    } catch (availInvErr) {
      console.warn("[provider PATCH] availability cache invalidation skipped:", availInvErr);
    }

    invalidateProviderBookingsReadCache(providerId);
    const cardMachineRefundDue =
      cancellationSettlementResult && cancellationSettlementResult.terminalRefundDue > 0.01
        ? {
            amount: cancellationSettlementResult.terminalRefundDue,
            provider: cancellationSettlementResult.terminalRefundProvider ?? "paycloud",
            /** Yoco has no refund API: refund on the machine, then record it (refund route, record_only). */
            action_required: cancellationSettlementResult.terminalRefundProvider === "yoco",
            awaiting_refund_id: awaitingMachineRefundId,
          }
        : null;
    return successResponse({
      booking: redactBookingCustomerContact(transformedBooking, canViewClients),
      ...(cardMachineRefundDue ? { card_machine_refund_due: cardMachineRefundDue } : {}),
    });
  } catch (error) {
    return handleApiError(error, "The booking could not be updated. Please refresh and try again.");
  }
}
