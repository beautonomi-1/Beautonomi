import { isChargeOutstanding } from "@/lib/bookings/charge-outstanding";
import { NextRequest, after } from "next/server";
import { addMinutes } from "date-fns";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import {
  requireRoleInApi,
  getProviderIdForUser,
  successResponse,
  notFoundResponse,
  handleApiError,
  errorResponse,
} from "@/lib/supabase/api-helpers";
import { evaluateProviderSlotAgainstGrid } from "@/lib/provider-booking/compute-provider-slot-grid";
import { canOverrideDoubleBooking, checkActiveHoldOverlap } from "@/lib/bookings/conflict-check";
import { rescheduleBookingServicesSequential } from "@/lib/bookings/reschedule-booking-services";
import { holdRequiredRoomsForScheduledVisit, releaseSalonFloorResources } from "@/lib/provider-waiting-room/seat-waiting-client";
import { releaseFinishedVisitTails } from "@/lib/bookings/release-finished-visit-tail";
import { requirePermission, requireAnyPermission } from "@/lib/auth/requirePermission";
import { hasPermission } from "@/lib/auth/permissions";
import { redactBookingCustomerContact } from "@/lib/provider/redact-booking-customer-contact";
import { assertProviderUserCanAccessBookingBranch } from "@/lib/provider-booking/booking-branch-access";
import { resolveTenantIdWithZaFallback } from "@/lib/tenant/resolve-tenant-from-db";
import { bookingTenantMismatchResponse } from "@/lib/tenant/provider-matches-host";
import {
  groupPackageTotal,
  groupProductLineTotal,
  validateAndPriceGroupPackage,
} from "@/lib/bookings/group-booking-package-pricing";
import {
  applySessionTravelFeeToCarrier,
  resolveGroupTravelFeeServerSide,
} from "@/lib/bookings/group-participant-server-pricing";
import { requireManualCardEnabledForProvider } from "@/lib/payments/require-manual-card-enabled";
import { computeWalletGiftCoverageOutstanding } from "@/lib/bookings/provider-booking-finance";
import {
  deductBookingRetailStock,
  lineUpBookingStockWithSavedStatus,
  type BookingRetailStockLine,
} from "@/lib/bookings/deduct-booking-retail-stock";
import {
  sumPendingWalletGiftBookingPayments,
  sumPendingWalletGiftByBookingIds,
} from "@/lib/bookings/ensure-wallet-gift-booking-payments";
import { getProviderReportContext } from "@/lib/reports/provider-report-utils";
import { countOpenProductOrdersForBookings } from "@/lib/orders/count-open-product-orders-for-booking";
import { wallClockPartsInTz } from "@/lib/dates/provider-tz";
import { parseSelectedDatetimeInProviderTz } from "@/lib/bookings/parse-selected-datetime-in-provider-tz";
import {
  autoInvoiceInlineGroupParticipants,
  repairUnpaidProviderGroupChildTotals,
} from "@/lib/bookings/create-group-participant-booking";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import {
  PROVIDER_GROUP_DETAIL_SELECT,
  PROVIDER_GROUP_DETAIL_SELECT_FALLBACK,
  PROVIDER_CHILD_BOOKINGS_SELECT,
} from "@/lib/bookings/group-booking-postgrest";
import { computeGroupPaymentRollupFields } from "@/lib/bookings/group-booking-payment-rollup";
import { participantRowCountsTowardGroupTotal } from "@/lib/bookings/recalculate-group-total";
import { subtractMoney, addMoney, computeCatalogPackageServiceDiscount } from "@beautonomi/utils";
import { evaluateGroupCapacity, normalizeGroupCapacity } from "@/lib/bookings/group-capacity";
import { cancelGroupBooking } from "@/lib/bookings/group-booking-cancellation";
import { syncGroupBookingStatusFromChildren } from "@/lib/bookings/group-booking";
import { findOpenTerminalPayments, cancelOpenTerminalPaymentsForEntity } from "@/lib/payments/open-terminal-payments";
import {
  childBookingEligibleForCompletionComplete,
  evaluateGroupCompletion,
} from "@/lib/bookings/completion-guards";
import { isProviderOwnerOrManager } from "@/lib/auth/permissions";
import { assertCalendarScopeAllowsGroupBooking } from "@/lib/auth/calendar-scope";

function normalizeGroupBookingId(rawId: string): string {
  return rawId.startsWith("group:") ? rawId.slice("group:".length) : rawId;
}

/**
 * GET /api/provider/group-bookings/[id]
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const permissionCheck = await requirePermission("view_calendar", request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const canViewClients =
      user.role === "superadmin" ||
      (await hasPermission(user.id, "view_clients", undefined, request));
    const { id: rawId } = await params;
    const id = normalizeGroupBookingId(rawId);
    const supabase = await getSupabaseServer(request);
    const admin = getSupabaseAdmin();
    const providerId = await getProviderIdForUser(user.id, supabase);

    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const scopeGate = await assertCalendarScopeAllowsGroupBooking(
      admin,
      user.id,
      providerId,
      id,
      request,
    );
    if (scopeGate.allowed === false) return scopeGate.response;

    // §Group-booking-audit 2026-05: differentiate a truly missing group
    // booking from an embed/select failure (which previously returned a
    // misleading 404 "Group booking not found"). We first check the row
    // exists with a minimal projection, then attempt the rich select.
    const { data: existence, error: existenceError } = await admin
      .from("group_bookings")
      .select("id")
      .eq("id", id)
      .eq("provider_id", providerId)
      .maybeSingle();
    if (existenceError) {
      console.error("[provider group GET] existence check failed:", existenceError);
      return errorResponse(
        "Failed to load group booking",
        "GROUP_BOOKING_FETCH_FAILED",
        500,
        { db: existenceError.message ?? null }
      );
    }
    if (!existence) {
      return notFoundResponse("Group booking not found");
    }

    await repairUnpaidProviderGroupChildTotals(admin, id).catch((repairErr) => {
      console.warn("[group booking] unpaid total repair failed", repairErr);
    });

    let { data: groupBooking, error } = await admin
      .from("group_bookings")
      .select(PROVIDER_GROUP_DETAIL_SELECT)
      .eq("id", id)
      .eq("provider_id", providerId)
      .single();

    if (error || !groupBooking) {
      // §Group-booking-resilience 2026-05: the row exists (existence check
      // passed) so the rich select failed — most likely a PostgREST FK-hint
      // mismatch caused by ambiguity between the two FK paths to `bookings`
      // (primary_contact_booking_id vs group_booking_id). Attempt the fallback
      // select that omits the child-bookings embed and fetches them separately.
      console.error(
        "[provider group GET] rich select failed, trying fallback",
        { code: error?.code, message: error?.message, hint: (error as any)?.hint }
      );

      const { data: fallbackGroup, error: fallbackError } = await admin
        .from("group_bookings")
        .select(PROVIDER_GROUP_DETAIL_SELECT_FALLBACK)
        .eq("id", id)
        .eq("provider_id", providerId)
        .single();

      if (fallbackError || !fallbackGroup) {
        console.error("[provider group GET] fallback select also failed:", fallbackError);
        return errorResponse(
          "Group booking exists but its detail view could not be assembled. Please refresh and try again.",
          "GROUP_BOOKING_DETAIL_FAILED",
          500,
          { db: error?.message ?? null, fallback: fallbackError?.message ?? null }
        );
      }

      // Fetch child bookings separately to avoid the FK-hint ambiguity.
      const { data: childBookings } = await admin
        .from("bookings")
        .select(PROVIDER_CHILD_BOOKINGS_SELECT)
        .eq("group_booking_id", id);

      groupBooking = { ...(fallbackGroup as any), bookings: childBookings ?? [] };
    }

    const pkg = Array.isArray((groupBooking as any).service_packages)
      ? (groupBooking as any).service_packages[0]
      : (groupBooking as any).service_packages;
    const groupChildBookings = (((groupBooking as any).bookings ?? []) as any[]);
    const [pendingByChild, { timezone: providerTz }] = await Promise.all([
      sumPendingWalletGiftByBookingIds(
        admin,
        groupChildBookings.map((booking: any) => String(booking?.id ?? "")),
      ),
      getProviderReportContext(admin, providerId),
    ]);
    const bookingPaymentById = new Map(
      groupChildBookings.map((booking: any) => {
        const paidAfterRefunds = Math.max(
          0,
          subtractMoney(Number(booking.total_paid ?? 0), Number(booking.total_refunded ?? 0))
        );
        const walletGiftCoverage =
          addMoney(Number(booking.wallet_amount ?? 0), Number(booking.gift_card_amount ?? 0));
        const coverage = Math.max(paidAfterRefunds, walletGiftCoverage);
        const unpaidAdditionalCharges = Array.isArray(booking.additional_charges)
          ? booking.additional_charges
              .filter((charge: any) => isChargeOutstanding(charge?.status))
              .reduce((sum: number, charge: any) => addMoney(sum, Number(charge?.amount || 0)), 0)
          : 0;
        const balanceDue = computeWalletGiftCoverageOutstanding({
          totalAmount: Number(booking.total_amount ?? 0),
          totalPaid: Number(booking.total_paid ?? 0),
          totalRefunded: Number(booking.total_refunded ?? 0),
          walletAmount: Number(booking.wallet_amount ?? 0),
          giftCardAmount: Number(booking.gift_card_amount ?? 0),
          unpaidAdditionalCharges,
          pendingWalletGiftAmount: pendingByChild.get(String(booking.id ?? "")) ?? 0,
        });
        return [
          booking.id,
          {
            payment_status:
              booking.payment_status ||
              (balanceDue <= 0 && Number(booking.total_amount ?? 0) > 0
                ? "paid"
                : coverage > 0
                  ? "partially_paid"
                  : "pending"),
            paid: Number(booking.total_amount ?? 0) > 0 && balanceDue <= 0,
            balance_due: balanceDue,
            total_paid: Number(booking.total_paid ?? 0),
            total_refunded: Number(booking.total_refunded ?? 0),
            wallet_gift_coverage: walletGiftCoverage,
            tip_amount: Number(booking.tip_amount ?? 0),
            booking_status: String(booking.status ?? "").toLowerCase() || null,
          },
        ];
      })
    );
    // Split-payment share columns (migration 1034) are read separately so this view keeps
    // working where that migration has not been applied.
    const shareById = new Map<string, { due: number | null; paid: number; status: string | null }>();
    {
      const { data: shareRows, error: shareErr } = await admin
        .from("booking_participants")
        .select("id, amount_due, amount_paid, participant_payment_status")
        .eq("group_booking_id", id);
      if (!shareErr) {
        for (const s of (shareRows ?? []) as any[]) {
          shareById.set(String(s.id), {
            due: s.amount_due == null ? null : Number(s.amount_due),
            paid: Number(s.amount_paid ?? 0),
            status: s.participant_payment_status ?? null,
          });
        }
      }
    }
    const participants = (((groupBooking as any).booking_participants ?? []) as any[]).map(
      (participant) => {
        const payment = participant.booking_id
          ? bookingPaymentById.get(participant.booking_id)
          : null;
        const share = shareById.get(String(participant.id));
        return {
          share_amount_due: share?.due ?? null,
          share_amount_paid: share?.paid ?? 0,
          share_status: share?.due != null ? share.status : null,
          id: participant.id,
          booking_id: participant.booking_id ?? null,
          group_booking_id: id,
          client_name: participant.participant_name || "Guest",
          client_email: participant.participant_email || null,
          client_phone: participant.participant_phone || null,
          is_primary_contact: Boolean(participant.is_primary_contact),
          service_id: participant.service_id || "",
          service_name: participant.service_name || "—",
          price: Number(participant.price) || 0,
          duration_minutes: participant.duration_minutes ?? null,
          addons: Array.isArray(participant.addons) ? participant.addons : [],
          notes: participant.notes ?? null,
          checked_in: Boolean(participant.checked_in_at),
          checked_in_time: participant.checked_in_at ?? null,
          checked_out: Boolean(participant.checked_out_at),
          checked_out_time: participant.checked_out_at ?? null,
          payment_status: payment?.payment_status ?? "pending",
          paid: payment?.paid ?? false,
          balance_due: payment?.balance_due ?? Math.max(0, Number(participant.price) || 0),
          total_paid: payment?.total_paid ?? 0,
          total_refunded: payment?.total_refunded ?? 0,
          wallet_gift_coverage: payment?.wallet_gift_coverage ?? 0,
          tip_amount: payment?.tip_amount ?? 0,
          booking_status: payment?.booking_status ?? null,
        };
      }
    );
    const linkedParticipantInvoiceTotal = (((groupBooking as any).bookings ?? []) as any[])
      .filter((booking: any) => booking?.status !== "cancelled" && booking?.status !== "no_show")
      .reduce((sum: number, booking: any) => addMoney(sum, Number(booking?.total_amount ?? 0) || 0), 0);
    const participantServiceTotal = (
      (((groupBooking as any).booking_participants ?? []) as any[]) ?? []
    ).reduce((sum: number, participant: any) => {
      const linkedBooking = participant.booking_id
        ? (((groupBooking as any).bookings ?? []) as any[]).find(
            (b: any) => b.id === participant.booking_id
          )
        : null;
      if (
        !participantRowCountsTowardGroupTotal({
          booking_id: participant.booking_id ?? null,
          price: participant.price,
          bookings: linkedBooking ? { status: linkedBooking.status } : null,
        })
      ) {
        return sum;
      }
      return addMoney(sum, Number(participant?.price ?? 0) || 0);
    }, 0);
    const productTotal = Array.isArray((groupBooking as any).products)
      ? ((groupBooking as any).products as any[]).reduce(
          (sum: number, product: any) => addMoney(sum, groupProductLineTotal(product)),
          0
        )
      : 0;
    const travelFee =
      (groupBooking as any).location_type === "at_home"
        ? Math.max(0, Number((groupBooking as any).travel_fee ?? 0))
        : 0;
    const packageDiscount = pkg
      ? computeCatalogPackageServiceDiscount(pkg, participantServiceTotal)
      : 0;
    const sessionEstimateTotal = groupPackageTotal({
      participantTotal: participantServiceTotal,
      productTotal,
      travelFee,
      packageDiscount,
    });

    const displayTotal =
      linkedParticipantInvoiceTotal > 0
        ? Math.max(
            linkedParticipantInvoiceTotal,
            Number((groupBooking as any).total_price ?? 0) || sessionEstimateTotal
          )
        : Number((groupBooking as any).total_price ?? 0) || sessionEstimateTotal;

    const groupPayment = computeGroupPaymentRollupFields(
      id,
      (groupBooking as any).bookings,
      displayTotal,
    );

    const scheduledAtRaw = (groupBooking as any).scheduled_at as string | null | undefined;
    const scheduledAt = scheduledAtRaw ? new Date(scheduledAtRaw) : null;

    const childIds = groupChildBookings
      .map((b: { id?: string }) => String(b.id ?? ""))
      .filter(Boolean);
    const openTerminalPayments = await findOpenTerminalPayments(admin, {
      providerId,
      groupBookingId: id,
      bookingIds: childIds,
    });

    const groupPayload = groupBooking as unknown as Record<string, unknown>;
    return successResponse(redactBookingCustomerContact({
      ...groupPayload,
      total_price: displayTotal,
      booking_participants: participants,
      participants,
      package_name: pkg?.name ?? null,
      package_discount_amount: packageDiscount,
      /** Align list + detail: detail fetch must not drop enrollment count in mobile modal. */
      current_participants: participants.length,
      ...wallClockPartsInTz(scheduledAt, providerTz),
      team_member_id: (groupBooking as any).staff_id ?? null,
      open_terminal_payments: openTerminalPayments,
      ...groupPayment,
    }, canViewClients));
  } catch (error) {
    return handleApiError(error, "Failed to fetch group booking");
  }
}

/**
 * PATCH /api/provider/group-bookings/[id]
 */
export async function PATCH(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const body = await request.json();
    const cancelRequested =
      body?.status === "cancelled" || body?.status === "canceled";
    const permissionCheck = cancelRequested
      ? await requireAnyPermission(["cancel_appointments", "edit_appointments"], request)
      : await requirePermission("edit_appointments", request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const { id: rawId } = await params;
    const id = normalizeGroupBookingId(rawId);
    const supabase = await getSupabaseServer(request);
    const admin = getSupabaseAdmin();
    const providerId = await getProviderIdForUser(user.id, supabase);

    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const scopeGate = await assertCalendarScopeAllowsGroupBooking(
      admin,
      user.id,
      providerId,
      id,
      request,
    );
    if (scopeGate.allowed === false) return scopeGate.response;

    const allowedFields = [
      "title",
      "scheduled_at",
      "service_id",
      "staff_id",
      "location_id",
      "max_participants",
      "duration_minutes",
      "notes",
      "status",
      "location_type",
      "address_line1",
      "address_city",
      "address_state",
      "address_country",
      "address_postal_code",
      "address_latitude",
      "address_longitude",
      "address_place_name",
      "travel_fee",
      "products",
      "total_price",
      // §Provider-audit 2026-04 (packages round 2): allow updating the
      // service_package link so providers can attach/detach a package after
      // the group booking was created.
      "package_id",
    ];
    const sanitized: Record<string, unknown> = { updated_at: new Date().toISOString() };
    for (const key of allowedFields) {
      if (key in body) sanitized[key] = body[key];
    }
    if ("max_participants" in sanitized) {
      sanitized.max_participants = normalizeGroupCapacity(sanitized.max_participants);
    }
    if (sanitized.location_type === "at_home") {
      sanitized.location_id = null;
    } else if (sanitized.location_type === "at_salon") {
      sanitized.address_line1 = null;
      sanitized.address_city = null;
      sanitized.address_state = null;
      sanitized.address_country = null;
      sanitized.address_postal_code = null;
      sanitized.address_latitude = null;
      sanitized.address_longitude = null;
      sanitized.address_place_name = null;
      sanitized.travel_fee = 0;
    }

    // Mobile sends split date+time (provider wall-clock) instead of ISO `scheduled_at`.
    // An explicit `scheduled_at` (web portal) is already zoned and wins.
    const scheduledDate = typeof body.scheduled_date === "string" ? body.scheduled_date.trim() : "";
    const scheduledTime = typeof body.scheduled_time === "string" ? body.scheduled_time.trim() : "";
    const hasExplicitScheduledAt =
      typeof body.scheduled_at === "string" &&
      !Number.isNaN(new Date(body.scheduled_at).getTime());
    if (
      !hasExplicitScheduledAt &&
      scheduledDate &&
      scheduledTime &&
      /^\d{4}-\d{2}-\d{2}$/.test(scheduledDate)
    ) {
      const hm = scheduledTime.match(/^(\d{1,2}):(\d{2})/);
      if (hm) {
        const { timezone } = await getProviderReportContext(admin, providerId);
        const parsed = parseSelectedDatetimeInProviderTz(
          scheduledDate,
          `${String(hm[1]).padStart(2, "0")}:${hm[2]}`,
          timezone,
        );
        if (!Number.isNaN(parsed.getTime())) {
          sanitized.scheduled_at = parsed.toISOString();
        }
      }
    }
    delete (sanitized as Record<string, unknown>).scheduled_date;
    delete (sanitized as Record<string, unknown>).scheduled_time;

    // Commit-time availability check when the slot / staff / location / duration
    // changes. Mirrors the single-booking PATCH behaviour so a provider cannot
    // silently shift a group onto a conflict.
    const slotFieldPresent =
      "scheduled_at" in sanitized ||
      "staff_id" in sanitized ||
      "location_id" in sanitized ||
      "duration_minutes" in sanitized ||
      "service_id" in sanitized;
    const bodyOverride = body?.allow_override === true;
    const { data: existing } = slotFieldPresent
      ? await admin
          .from("group_bookings")
          .select("scheduled_at, duration_minutes, staff_id, location_id, service_id, location_type")
          .eq("id", id)
          .eq("provider_id", providerId)
          .maybeSingle()
      : { data: null };

    let slotOnlyTravelFee: { previous: number; next: number } | null = null;
    const movingSlot =
      !bodyOverride &&
      !!existing &&
      slotFieldPresent &&
      (("scheduled_at" in sanitized &&
        sanitized.scheduled_at != null &&
        existing.scheduled_at != null &&
        Math.abs(
          new Date(String(sanitized.scheduled_at)).getTime() -
            new Date(String(existing.scheduled_at)).getTime(),
        ) > 1000) ||
        ("scheduled_at" in sanitized &&
          sanitized.scheduled_at != null &&
          existing.scheduled_at == null) ||
        ("staff_id" in sanitized && sanitized.staff_id !== existing.staff_id) ||
        ("location_id" in sanitized && sanitized.location_id !== existing.location_id) ||
        ("duration_minutes" in sanitized &&
          Number(sanitized.duration_minutes) !== Number(existing.duration_minutes ?? 60)) ||
        ("service_id" in sanitized && sanitized.service_id !== existing.service_id));

    if (movingSlot) {
      const nextScheduledAt =
        (sanitized.scheduled_at as string | undefined) ?? existing?.scheduled_at ?? null;
      const nextDuration = Number(
        (sanitized.duration_minutes as number | undefined) ?? existing?.duration_minutes ?? 60
      );
      const nextStaff =
        (sanitized.staff_id as string | null | undefined) ??
        (existing?.staff_id as string | null | undefined) ??
        null;
      const nextLocation =
        (sanitized.location_id as string | null | undefined) ??
        (existing?.location_id as string | null | undefined) ??
        null;
      const nextService =
        (sanitized.service_id as string | null | undefined) ??
        (existing?.service_id as string | null | undefined) ??
        null;
      const nextLocationType =
        (sanitized.location_type as string | null | undefined) ??
        (existing?.location_type as string | null | undefined) ??
        "at_salon";
      if (nextScheduledAt) {
        const d = new Date(nextScheduledAt);
        if (!Number.isNaN(d.getTime())) {
          let homeBufferMinutes = 0;
          if (nextLocationType === "at_home") {
            const { data: addrRow } = await admin
              .from("group_bookings")
              .select(
                "address_line1, address_city, address_state, address_country, address_postal_code, address_latitude, address_longitude, travel_fee",
              )
              .eq("id", id)
              .eq("provider_id", providerId)
              .maybeSingle();
            const travelQuote = await resolveGroupTravelFeeServerSide({
              supabaseAdmin: admin,
              providerId,
              locationType: "at_home",
              address: {
                latitude: sanitized.address_latitude ?? addrRow?.address_latitude,
                longitude: sanitized.address_longitude ?? addrRow?.address_longitude,
                line1: sanitized.address_line1 ?? addrRow?.address_line1,
                city: sanitized.address_city ?? addrRow?.address_city,
                state: sanitized.address_state ?? addrRow?.address_state,
                country: sanitized.address_country ?? addrRow?.address_country,
                postal_code: sanitized.address_postal_code ?? addrRow?.address_postal_code,
              },
              clientTravelFee: sanitized.travel_fee ?? addrRow?.travel_fee,
              serviceAreaOverride: body?.service_area_override === true,
            });
            if (travelQuote.ok === false) {
              return errorResponse(
                travelQuote.message,
                travelQuote.code,
                travelQuote.code === "SERVICE_UNAVAILABLE" ? 503 : 400,
              );
            }
            homeBufferMinutes = travelQuote.bufferMinutes;
            const storedFee = Math.max(0, Number(addrRow?.travel_fee) || 0);
            const pricingAlreadyTouched =
              "products" in sanitized ||
              "travel_fee" in sanitized ||
              "address_latitude" in sanitized ||
              "address_line1" in sanitized ||
              "location_type" in sanitized ||
              "total_price" in sanitized ||
              "package_id" in sanitized ||
              "service_id" in sanitized;
            if (!pricingAlreadyTouched && Math.abs(travelQuote.travelFee - storedFee) > 0.009) {
              slotOnlyTravelFee = { previous: storedFee, next: travelQuote.travelFee };
            }
          }
          const holdEnd = addMinutes(
            d,
            (Number.isFinite(nextDuration) ? nextDuration : 60) + homeBufferMinutes,
          );
          const holdOverlap = await checkActiveHoldOverlap(admin, providerId, d, holdEnd, {
            dbStaffId: nextStaff ? String(nextStaff) : null,
          });
          const salonAllowsOverlap = await canOverrideDoubleBooking(admin, providerId);
          if (holdOverlap && !salonAllowsOverlap) {
            return errorResponse(
              "This time slot is no longer available. Please select another time.",
              "CONFLICT",
              409
            );
          }

          const check = await evaluateProviderSlotAgainstGrid(admin, {
            providerId,
            scheduledAt: d,
            durationMinutes: Number.isFinite(nextDuration) ? nextDuration : 60,
            staffIdsCsv: nextStaff ? String(nextStaff) : null,
            locationId:
              nextLocationType === "at_home" ? null : nextLocation ? String(nextLocation) : null,
            excludeBookingId: undefined,
            excludeGroupBookingId: id,
            mode: nextLocationType === "at_home" ? "mobile" : "salon",
            travelBufferRaw: nextLocationType === "at_home" ? String(homeBufferMinutes) : null,
            minNoticeMinutes: 0,
            maxAdvanceDays: 365,
            resourceOfferingIds: nextService ? [String(nextService)] : [],
          });
          if (!check.ok) {
            return errorResponse(
              check.conflicts.join("; ") || "Slot is not available",
              "SLOT_NOT_AVAILABLE",
              409
            );
          }
          const previousGroupStart = existing?.scheduled_at
            ? new Date(String(existing.scheduled_at)).getTime()
            : Number.NaN;
          if (Number.isFinite(previousGroupStart) && d.getTime() !== previousGroupStart) {
            const { data: movingChildren, error: movingChildrenError } = await admin
              .from("bookings")
              .select("id")
              .eq("group_booking_id", id)
              .eq("provider_id", providerId)
              .not("status", "in", "(completed,no_show,cancelled)");
            if (movingChildrenError) throw movingChildrenError;
            const { reservedRoomsFitAfterShift } = await import("@/lib/resources/assignment");
            const roomsFit = await reservedRoomsFitAfterShift(
              admin,
              (movingChildren ?? []).map((row: { id: string }) => row.id),
              d.getTime() - previousGroupStart,
            );
            if (!roomsFit) {
              return errorResponse(
                "A required room or piece of equipment is full for this time. Choose another time.",
                "RESOURCE_CONFLICT",
                409,
              );
            }
          }
        }
      }
    }

    if (
      "products" in sanitized ||
      "travel_fee" in sanitized ||
      "address_latitude" in sanitized ||
      "address_line1" in sanitized ||
      "location_type" in sanitized ||
      "total_price" in sanitized ||
      "package_id" in sanitized ||
      "service_id" in sanitized
    ) {
      const [{ data: existingTotals }, { data: participantRows }] = await Promise.all([
        admin
          .from("group_bookings")
          .select("products, travel_fee, location_type, package_id, location_id, service_id")
          .eq("id", id)
          .eq("provider_id", providerId)
          .maybeSingle(),
        admin.from("booking_participants").select("price, service_id").eq("group_booking_id", id),
      ]);
      const nextProducts = Array.isArray(sanitized.products)
        ? sanitized.products
        : Array.isArray(existingTotals?.products)
          ? existingTotals.products
          : [];
      const nextLocationType = String(
        sanitized.location_type ?? existingTotals?.location_type ?? "at_salon"
      );
      let nextTravelFee = 0;
      if (nextLocationType === "at_home") {
        const { data: addrRow } = await admin
          .from("group_bookings")
          .select(
            "address_line1, address_city, address_state, address_country, address_postal_code, address_latitude, address_longitude",
          )
          .eq("id", id)
          .eq("provider_id", providerId)
          .maybeSingle();
        const travelQuote = await resolveGroupTravelFeeServerSide({
          supabaseAdmin: admin,
          providerId,
          locationType: "at_home",
          address: {
            latitude: sanitized.address_latitude ?? addrRow?.address_latitude,
            longitude: sanitized.address_longitude ?? addrRow?.address_longitude,
            line1: sanitized.address_line1 ?? addrRow?.address_line1,
            city: sanitized.address_city ?? addrRow?.address_city,
            state: sanitized.address_state ?? addrRow?.address_state,
            country: sanitized.address_country ?? addrRow?.address_country,
            postal_code: sanitized.address_postal_code ?? addrRow?.address_postal_code,
          },
          clientTravelFee: sanitized.travel_fee ?? existingTotals?.travel_fee,
          serviceAreaOverride: body?.service_area_override === true,
        });
        if (travelQuote.ok === false) {
          return errorResponse(
            travelQuote.message,
            travelQuote.code,
            travelQuote.code === "SERVICE_UNAVAILABLE" ? 503 : 400,
          );
        }
        nextTravelFee = travelQuote.travelFee;
      }
      const participantTotal = (participantRows ?? []).reduce(
        (sum: number, p: any) => addMoney(sum, Math.max(0, Number(p.price || 0))),
        0
      );
      const productTotal = nextProducts.reduce(
        (sum: number, p: any) => addMoney(sum, groupProductLineTotal(p)),
        0
      );
      const nextPackageId =
        "package_id" in sanitized
          ? ((sanitized.package_id as string | null | undefined) ?? null)
          : ((existingTotals?.package_id as string | null | undefined) ?? null);
      const nextServiceId =
        (sanitized.service_id as string | null | undefined) ??
        (existingTotals?.service_id as string | null | undefined) ??
        null;
      const pkgPricing = await validateAndPriceGroupPackage({
        supabaseAdmin: admin,
        providerId,
        packageId: nextPackageId,
        locationType: nextLocationType,
        locationId:
          nextLocationType === "at_home"
            ? null
            : ((sanitized.location_id as string | null | undefined) ??
              existingTotals?.location_id ??
              null),
        participantRows: (participantRows ?? []) as Array<Record<string, unknown>>,
        fallbackServiceId: nextServiceId,
        productRows: nextProducts,
        participantTotal,
      });
      if (pkgPricing.ok === false) {
        return errorResponse(pkgPricing.message, pkgPricing.code, 400);
      }
      sanitized.products = nextProducts;
      sanitized.travel_fee = nextTravelFee;
      sanitized.total_price = groupPackageTotal({
        participantTotal,
        productTotal,
        travelFee: nextTravelFee,
        packageDiscount: pkgPricing.packageDiscount,
      });
    }

    if ("max_participants" in sanitized) {
      const { count, error: participantCountError } = await admin
        .from("booking_participants")
        .select("id", { count: "exact", head: true })
        .eq("group_booking_id", id);
      if (participantCountError) throw participantCountError;
      const capacity = evaluateGroupCapacity({
        maxParticipants: sanitized.max_participants,
        currentParticipants: count ?? 0,
      });
      if (capacity.ok === false) {
        return errorResponse(
          `Capacity cannot be lower than the current participant count (${capacity.current}).`,
          capacity.code,
          400
        );
      }
    }

    const shouldSyncChildBookings =
      "scheduled_at" in sanitized ||
      "staff_id" in sanitized ||
      "location_id" in sanitized ||
      "location_type" in sanitized ||
      "address_line1" in sanitized ||
      "address_city" in sanitized ||
      "address_state" in sanitized ||
      "address_country" in sanitized ||
      "address_postal_code" in sanitized ||
      "address_latitude" in sanitized ||
      "address_longitude" in sanitized ||
      "travel_fee" in sanitized;

    // Capture the current scheduled_at before the update so we can include it
    // in reschedule notifications after the child bookings are synced.
    let originalScheduledAt: string | null = null;
    if ("scheduled_at" in sanitized) {
      const { data: pre } = await admin
        .from("group_bookings")
        .select("scheduled_at")
        .eq("id", id)
        .eq("provider_id", providerId)
        .maybeSingle();
      originalScheduledAt =
        (pre as { scheduled_at?: string | null } | null)?.scheduled_at ?? null;
    }

    let groupMovingHome = false;
    const salonMoveAdded: Array<{ bookingId: string; resourceId: string }> = [];
    if ("location_type" in sanitized) {
      const { data: locationRow } = await admin
        .from("group_bookings")
        .select("location_type")
        .eq("id", id)
        .eq("provider_id", providerId)
        .maybeSingle();
      const previousGroupLocation = String(
        (locationRow as { location_type?: string | null } | null)?.location_type ?? "at_salon",
      );
      const nextGroupLocation = String(sanitized.location_type ?? previousGroupLocation);
      groupMovingHome = nextGroupLocation === "at_home" && previousGroupLocation !== "at_home";
      if (nextGroupLocation !== "at_home" && previousGroupLocation === "at_home") {
        const { data: openChildren, error: openChildrenError } = await admin
          .from("bookings")
          .select("id")
          .eq("group_booking_id", id)
          .eq("provider_id", providerId)
          .not("status", "in", "(completed,no_show,cancelled)");
        if (openChildrenError) throw openChildrenError;
        const openChildIds = (openChildren ?? []).map((row: { id: string }) => row.id);
        const resourceIdsFor = async (bookingId: string) => {
          const loaded = await admin.from("booking_resources").select("resource_id").eq("booking_id", bookingId);
          return new Set(
            ((loaded.data ?? []) as Array<{ resource_id?: string }>)
              .map((row) => String(row.resource_id ?? ""))
              .filter(Boolean),
          );
        };
        const dropAdded = async () => {
          await Promise.all(
            salonMoveAdded.map((row) =>
              admin.from("booking_resources").delete().eq("booking_id", row.bookingId).eq("resource_id", row.resourceId),
            ),
          );
        };
        for (const childId of openChildIds) {
          const before = await resourceIdsFor(childId);
          const roomHold = await holdRequiredRoomsForScheduledVisit(admin, childId, "at_salon");
          if (!roomHold.ok) {
            await dropAdded();
            return errorResponse(roomHold.message, roomHold.code, roomHold.status);
          }
          const after = await resourceIdsFor(childId);
          for (const resourceId of after) {
            if (!before.has(resourceId)) salonMoveAdded.push({ bookingId: childId, resourceId });
          }
        }
      }
    }

    const { data, error } = await admin
      .from("group_bookings")
      .update(sanitized)
      .eq("id", id)
      .eq("provider_id", providerId)
      .select()
      .single();

    if (error || !data) {
      if (salonMoveAdded.length > 0) {
        await Promise.all(
          salonMoveAdded.map((row) =>
            admin.from("booking_resources").delete().eq("booking_id", row.bookingId).eq("resource_id", row.resourceId),
          ),
        );
      }
      return notFoundResponse("Group booking not found");
    }

    if (slotOnlyTravelFee) {
      const nextTotal = Math.max(
        0,
        Number((data as { total_price?: unknown }).total_price ?? 0) +
          (slotOnlyTravelFee.next - slotOnlyTravelFee.previous),
      );
      const { error: feeError } = await admin
        .from("group_bookings")
        .update({
          travel_fee: slotOnlyTravelFee.next,
          total_price: nextTotal,
          updated_at: new Date().toISOString(),
        })
        .eq("id", id)
        .eq("provider_id", providerId);
      if (feeError) throw feeError;
      (data as { travel_fee?: number }).travel_fee = slotOnlyTravelFee.next;
      (data as { total_price?: number }).total_price = nextTotal;
      await applySessionTravelFeeToCarrier(admin, id, slotOnlyTravelFee.next);
    }

    if ("status" in sanitized) {
      const newStatus = String(sanitized.status ?? "").toLowerCase();
      if (newStatus === "confirmed" || newStatus === "booked") {
        const nowIso = new Date().toISOString();
        const { data: confirmCandidates, error: fetchConfirmCandidatesError } = await admin
          .from("bookings")
          .select("id, status, payment_status")
          .eq("group_booking_id", id)
          .eq("provider_id", providerId)
          .in("status", ["pending", "pending_payment"]);
        if (fetchConfirmCandidatesError) throw fetchConfirmCandidatesError;

        const toConfirm: string[] = [];
        const skippedUnpaidBookingIds: string[] = [];
        for (const child of confirmCandidates ?? []) {
          const childStatus = String(child.status ?? "").toLowerCase();
          if (childStatus === "pending") {
            toConfirm.push(child.id);
            continue;
          }
          if (childStatus === "pending_payment") {
            const ps = String(child.payment_status ?? "").toLowerCase();
            if (ps === "paid" || ps === "partially_paid") {
              toConfirm.push(child.id);
            } else {
              skippedUnpaidBookingIds.push(child.id);
            }
          }
        }

        if (toConfirm.length > 0) {
          const { error: confirmChildrenError } = await admin
            .from("bookings")
            .update({ status: "confirmed", updated_at: nowIso })
            .in("id", toConfirm)
            .eq("group_booking_id", id)
            .eq("provider_id", providerId);
          if (confirmChildrenError) throw confirmChildrenError;
        }

        const syncedStatus = await syncGroupBookingStatusFromChildren(admin, id);
        if (syncedStatus) {
          (data as { status?: string }).status = syncedStatus;
        }
        (data as { skipped_unpaid_booking_ids?: string[] }).skipped_unpaid_booking_ids =
          skippedUnpaidBookingIds;
      }
    }

    if (shouldSyncChildBookings) {
      const childUpdate: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if ("scheduled_at" in sanitized) childUpdate.scheduled_at = sanitized.scheduled_at;
      if ("location_id" in sanitized) childUpdate.location_id = sanitized.location_id;
      if ("location_type" in sanitized) childUpdate.location_type = sanitized.location_type;
      // §Group-booking-qa 2026-05: staff_id was omitted from the child sync
      // list even though shouldSyncChildBookings fires when staff_id changes.
      // Result: changing the assigned staff on a group left every child booking
      // pointing at the old staff member, breaking the calendar and reports.
      if ("staff_id" in sanitized) childUpdate.staff_id = sanitized.staff_id;
      for (const key of [
        "address_line1",
        "address_city",
        "address_state",
        "address_country",
        "address_postal_code",
        "address_latitude",
        "address_longitude",
      ]) {
        if (key in sanitized) childUpdate[key] = sanitized[key];
      }
      const { data: childRows, error: childFetchError } = await admin
        .from("bookings")
        .select("id")
        .eq("group_booking_id", id)
        .eq("provider_id", providerId)
        .not("status", "in", "(completed,no_show,cancelled)");
      if (childFetchError) throw childFetchError;
      if (childRows && childRows.length > 0) {
        const childIds = childRows.map((row: { id: string }) => row.id);
        const { error: childUpdateError } = await admin
          .from("bookings")
          .update(childUpdate)
          .in("id", childIds)
          .eq("provider_id", providerId);
        if (childUpdateError) throw childUpdateError;
        if ("travel_fee" in sanitized) {
          await applySessionTravelFeeToCarrier(
            admin,
            id,
            Math.max(0, Number(sanitized.travel_fee) || 0),
          );
        }
        if (groupMovingHome) {
          await Promise.all(childIds.map((bookingId: string) => releaseSalonFloorResources(admin, bookingId)));
        }
        if ("scheduled_at" in sanitized && typeof sanitized.scheduled_at === "string") {
          await Promise.all(
            childIds.map((bookingId: string) =>
              rescheduleBookingServicesSequential(
                admin,
                bookingId,
                sanitized.scheduled_at as string,
                {
                  ...(typeof sanitized.staff_id === "string"
                    ? { staffId: sanitized.staff_id }
                    : {}),
                }
              )
            )
          );

          // §Group-booking-qa 2026-05: send reschedule notifications to
          // customers on every child booking whose time just changed. Best-
          // effort — a notification failure must never block the PATCH response.
          if (originalScheduledAt) {
            try {
              const { sendRescheduleNotification } = await import(
                "@/lib/bookings/notifications"
              );
              const oldDt = new Date(originalScheduledAt);
              const newDt = new Date(sanitized.scheduled_at as string);
              await Promise.allSettled(
                childIds.map((bId: string) =>
                  sendRescheduleNotification(bId, oldDt, newDt).catch(
                    (e: unknown) =>
                      console.warn(
                        "[provider group PATCH] reschedule notification failed for booking",
                        bId,
                        e
                      )
                  )
                )
              );
            } catch (notifyErr) {
              console.error(
                "[provider group PATCH] reschedule notification dispatch failed:",
                notifyErr
              );
            }
          }
        }
      }
    }

    return successResponse(data);
  } catch (error) {
    return handleApiError(error, "Failed to update group booking");
  }
}

/**
 * POST /api/provider/group-bookings/[id]?action=...
 *
 * Handles synthetic group:<id> actions redirected from the merged bookings
 * endpoints. This keeps provider app/web group rows actionable instead of
 * redirecting POST requests to a route with no POST handler.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id: rawId } = await params;
    const id = normalizeGroupBookingId(rawId);
    const action = new URL(request.url).searchParams.get("action") ?? "";
    const permissionCheck = await requirePermission(
      action === "mark_paid" ? "process_payments" : "edit_appointments",
      request,
    );
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const body = await request.json().catch(() => ({}));
    const supabase = await getSupabaseServer(request);
    const admin = getSupabaseAdmin();
    const providerId = await getProviderIdForUser(user.id, supabase);

    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const scopeGate = await assertCalendarScopeAllowsGroupBooking(
      admin,
      user.id,
      providerId,
      id,
      request,
    );
    if (scopeGate.allowed === false) return scopeGate.response;

    const { data: groupBooking, error: groupError } = await admin
      .from("group_bookings")
      .select("id, status, total_price")
      .eq("id", id)
      .eq("provider_id", providerId)
      .maybeSingle();

    if (groupError) throw groupError;
    if (!groupBooking) return notFoundResponse("Group booking not found");

    const now = new Date().toISOString();

    if (action === "start_service") {
      const { data: childrenToStart, error: childrenError } = await admin
        .from("bookings")
        .select("id")
        .eq("group_booking_id", id)
        .eq("provider_id", providerId)
        .in("status", ["confirmed", "waiting", "checked_in"]);
      if (childrenError) throw childrenError;
      for (const child of (childrenToStart ?? []) as Array<{ id: string }>) {
        const roomHold = await holdRequiredRoomsForScheduledVisit(admin, child.id);
        if (!roomHold.ok) return errorResponse(roomHold.message, roomHold.code, roomHold.status);
      }
      // §Group-booking-audit 2026-05: child booking updates are best-effort
      // so groups created via the web portal (inline participants without
      // booking_id) can still transition to "started". Without this guard,
      // bookings table errors blocked the group from ever changing state.
      const { error: bookingsError } = await admin
        .from("bookings")
        .update({
          status: "in_progress",
          current_stage: "service_started",
          updated_at: now,
        })
        .eq("group_booking_id", id)
        .eq("provider_id", providerId)
        .in("status", ["confirmed", "waiting", "checked_in"]);
      if (bookingsError) {
        console.warn(
          "[provider group start_service] child booking update failed (continuing):",
          bookingsError
        );
      }
      const { data, error: groupUpdateError } = await admin
        .from("group_bookings")
        .update({ status: "started", updated_at: now })
        .eq("id", id)
        .eq("provider_id", providerId)
        .select()
        .single();
      if (groupUpdateError) throw groupUpdateError;
      return successResponse({ group_booking: data, message: "Group service started" });
    }

    if (action === "complete_service") {
      const allowUnpaid = body.allow_unpaid === true || body.allow_unpaid === "true";
      const unpaidReason =
        typeof body.unpaid_reason === "string" ? body.unpaid_reason.trim() : "";
      if (allowUnpaid && !unpaidReason) {
        return errorResponse(
          "A reason is required to complete with an outstanding balance.",
          "BALANCE_DUE_REASON_REQUIRED",
          400,
        );
      }
      if (allowUnpaid) {
        const canOverride = await isProviderOwnerOrManager(user.id, request);
        if (!canOverride) {
          return errorResponse(
            "Only someone who manages the team or the books can complete with an outstanding balance.",
            "FORBIDDEN",
            403,
          );
        }
      }

      const completionCheck = await evaluateGroupCompletion(admin, {
        providerId,
        groupId: id,
        allowUnpaid,
      });
      if (!completionCheck.allowed) {
        const primary = completionCheck.blockers[0]!;
        return errorResponse(primary.message, primary.code, 409, {
          blockers: completionCheck.blockers,
          balance_due: completionCheck.balanceDue,
        });
      }

      const { data: childRows } = await admin
        .from("bookings")
        .select("id, status, payment_status, total_amount, total_paid, total_refunded")
        .eq("group_booking_id", id)
        .eq("provider_id", providerId);

      const eligibleIds = (childRows ?? [])
        .filter((row) => childBookingEligibleForCompletionComplete(row as never))
        .map((row) => row.id);

      const stockTaken = new Map<string, BookingRetailStockLine[]>();
      const putTakenStockBack = async (bookingIds: string[]) => {
        for (const bookingId of bookingIds) {
          try {
            await lineUpBookingStockWithSavedStatus(
              admin,
              bookingId,
              stockTaken.get(bookingId) ?? [],
              [],
            );
          } catch (undoErr) {
            console.error("[group complete] stock could not be lined up:", undoErr);
            return false;
          }
        }
        return true;
      };
      for (const bookingId of eligibleIds) {
        try {
          stockTaken.set(bookingId, await deductBookingRetailStock(admin, bookingId));
        } catch (stockErr) {
          const linedUp = await putTakenStockBack([...stockTaken.keys()]);
          if (!linedUp) {
            return errorResponse(
              "Product stock could not be put back in line with the visits that were kept.",
              "STOCK_ERROR",
              409,
            );
          }
          return errorResponse(
            stockErr instanceof Error ? stockErr.message : "Product stock could not be deducted",
            "STOCK_ERROR",
            409,
          );
        }
      }

      const { data: completedRows, error: bookingsError } =
        eligibleIds.length > 0
          ? await admin
              .from("bookings")
              .update({
                status: "completed",
                current_stage: "service_completed",
                completed_at: now,
                updated_at: now,
              })
              .in("id", eligibleIds)
              .eq("provider_id", providerId)
              .in("status", ["in_progress", "confirmed", "waiting", "checked_in"])
              .select("id")
          : { data: [] as Array<{ id: string }>, error: null };
      const alreadyFinished = (childRows ?? [])
        .filter(
          (row) =>
            eligibleIds.includes(String(row.id)) && String(row.status ?? "") === "completed",
        )
        .map((row) => String(row.id));
      const finishedIds = new Set([
        ...alreadyFinished,
        ...(completedRows ?? []).map((row) => String(row.id)),
      ]);
      if (bookingsError || finishedIds.size !== eligibleIds.length) {
        const missed = eligibleIds.filter((bookingId) => !finishedIds.has(bookingId));
        const linedUp = await putTakenStockBack(bookingsError ? eligibleIds : missed);
        if (!linedUp) {
          return errorResponse(
            "The products were taken, but the appointments could not be marked finished. Try again.",
            "STOCK_ERROR",
            409,
          );
        }
        return errorResponse(
          finishedIds.size > 0
            ? "Some appointments could not be marked finished. Their product stock was put back. The ones that finished stay finished."
            : "The appointments could not be marked finished. Product stock was put back in line with the visits that were kept.",
          "STOCK_ERROR",
          409,
        );
      }
      if (allowUnpaid && unpaidReason && completionCheck.balanceDue > 0.01) {
        for (const bid of finishedIds) {
          await admin.from("booking_events").insert({
            booking_id: bid,
            event_type: "completed_with_balance",
            event_data: {
              reason: unpaidReason,
              group_booking_id: id,
              group_balance_due: completionCheck.balanceDue,
            },
            created_by: user.id,
          });
        }
      }
      await releaseFinishedVisitTails(admin, [...finishedIds], new Date(now));
      const { data, error } = await admin
        .from("group_bookings")
        .update({ status: "completed", updated_at: now })
        .eq("id", id)
        .eq("provider_id", providerId)
        .select()
        .single();
      if (error) throw error;
      const productsStillOpen = await countOpenProductOrdersForBookings(
        admin,
        [...finishedIds],
        providerId,
      );
      return successResponse({
        group_booking: data,
        message: "Group service completed",
        products_still_open: productsStillOpen > 0 ? productsStillOpen : undefined,
      });
    }

    if (action === "mark_paid") {
      const paymentMethod = body.payment_method === "mobile" ? "other" : body.payment_method;
      if (
        paymentMethod === "paystack_terminal" ||
        body.payment_provider === "paystack_terminal" ||
        body.payment_provider === "paystack_virtual_terminal"
      ) {
        return errorResponse(
          "Paystack Terminal group payments must be verified by Paystack and allocated from the terminal payment inbox.",
          "PAYSTACK_TERMINAL_ALLOCATION_REQUIRED",
          400
        );
      }
      if (!["cash", "card", "bank_transfer", "other", "yoco"].includes(paymentMethod)) {
        return errorResponse(
          "Valid payment_method is required (cash, card, bank_transfer, other, yoco)",
          "VALIDATION_ERROR",
          400
        );
      }

      const manualCardGate = await requireManualCardEnabledForProvider(supabase, providerId, {
        payment_method: paymentMethod,
        payment_provider: body.payment_provider,
      });
      if (manualCardGate) return manualCardGate;

      const paymentReference =
        typeof body.reference === "string" ? body.reference.trim() : "";
      const idempotencyKey = request.headers.get("Idempotency-Key")?.trim() ?? "";
      if (paymentMethod === "yoco" && !paymentReference && !idempotencyKey) {
        return errorResponse(
          "A payment reference or Idempotency-Key is required when recording Yoco payments.",
          "VALIDATION_ERROR",
          400,
        );
      }
      if (paymentMethod === "card" && !paymentReference && !idempotencyKey) {
        return errorResponse(
          "A payment reference is required when recording manual card payments.",
          "VALIDATION_ERROR",
          400,
        );
      }

      const tenantId = await resolveTenantIdWithZaFallback(request);
      const childBookingsSelect =
        "id, tenant_id, location_id, total_amount, total_paid, total_refunded, wallet_amount, gift_card_amount, status, booking_source, additional_charges(amount,status)";
      let { data: bookings, error: bookingsError } = await admin
        .from("bookings")
        .select(childBookingsSelect)
        .eq("group_booking_id", id)
        .eq("provider_id", providerId)
        .not("status", "in", "(cancelled,no_show)");
      if (bookingsError) throw bookingsError;

      const childBookingIds = (bookings ?? []).map((b: { id?: string }) => String(b.id ?? ""));
      // A Yoco finalize records the very charge that may still be pending until the webhook lands.
      const isYocoFinalize = paymentMethod === "yoco" || body.payment_provider === "yoco";
      const openTerminal = (
        await findOpenTerminalPayments(admin, {
          providerId,
          groupBookingId: id,
          bookingIds: childBookingIds,
        })
      ).filter((p) => !(isYocoFinalize && p.provider === "yoco"));
      if (openTerminal.length > 0) {
        const cancelOpen =
          body.cancel_open_terminal === true || body.cancel_open_terminal === "true";
        if (!cancelOpen) {
          return errorResponse(
            "A card machine charge is still open for this group. Cancel it or confirm cancel_open_terminal.",
            "ENTITY_IN_FLIGHT",
            409,
            { open_terminal_payments: openTerminal },
          );
        }
        const cancelResult = await cancelOpenTerminalPaymentsForEntity(admin, providerId, openTerminal);
        if (cancelResult.errors.length > 0) {
          return errorResponse(
            "Could not cancel the open card machine charge. Check the machine before recording payment.",
            "ENTITY_IN_FLIGHT",
            409,
            { open_terminal_payments: openTerminal, cancel_errors: cancelResult.errors },
          );
        }
      }

      // §Group-booking self-heal 2026-05: a group with ZERO child bookings but
      // roster-only participants (booking_participants w/ booking_id null — web
      // walk-in / inline adds) previously dead-ended at NOT_INVOICED with no way
      // for the provider to proceed. Auto-create the per-participant invoices so
      // recording payment works end-to-end. Scoped to zero-child-booking groups
      // so customer online group bookings (primary child booking + guest roster)
      // are never charged per-guest.
      const hasOnlineChild = (bookings ?? []).some(
        (row) => String((row as { booking_source?: string | null }).booking_source ?? "") === "online",
      );
      // Customer online groups keep guest rows uninvoiced on purpose: the
      // organiser booking already includes those services. Provider groups
      // invoice every participant, including people added after create.
      if (!hasOnlineChild) {
        const tenantRegion = await getTenantRegionConfig(tenantId);
        const groupCurrency = tenantRegion?.defaultCurrency ?? LAST_RESORT_CURRENCY;
        const healed = await autoInvoiceInlineGroupParticipants(admin, {
          groupId: id,
          providerId,
          staffUserId: user.id,
          tenantId,
          currency: groupCurrency,
        });
        if (healed.createdCount > 0) {
          const reload = await admin
            .from("bookings")
            .select(childBookingsSelect)
            .eq("group_booking_id", id)
            .eq("provider_id", providerId)
            .not("status", "in", "(cancelled,no_show)");
          if (reload.error) throw reload.error;
          bookings = reload.data;
        }
      }

      await repairUnpaidProviderGroupChildTotals(admin, id).catch((repairErr) => {
        console.warn("[group booking] unpaid total repair failed", repairErr);
      });
      {
        const reload = await admin
          .from("bookings")
          .select(childBookingsSelect)
          .eq("group_booking_id", id)
          .eq("provider_id", providerId)
          .not("status", "in", "(cancelled,no_show)");
        if (reload.error) throw reload.error;
        bookings = reload.data;
      }

      for (const booking of bookings ?? []) {
        const bookingMarketMismatch = bookingTenantMismatchResponse(
          tenantId,
          (booking as { tenant_id?: string | null }).tenant_id
        );
        if (bookingMarketMismatch) return bookingMarketMismatch;

        const branchAccess = await assertProviderUserCanAccessBookingBranch(
          admin,
          permissionCheck.user.id,
          permissionCheck.user.role,
          providerId,
          (booking as { location_id?: string | null }).location_id ?? null
        );
        if (branchAccess.allowed === false) {
          return errorResponse(branchAccess.message, "FORBIDDEN", 403);
        }
      }

      const paymentProvider =
        paymentMethod === "cash" ? "cash" : paymentMethod === "yoco" ? "yoco" : "other";
      const pendingByBooking = new Map<string, number>();
      for (const booking of bookings ?? []) {
        const bookingId = String((booking as { id?: string }).id ?? "");
        if (!bookingId) continue;
        pendingByBooking.set(
          bookingId,
          await sumPendingWalletGiftBookingPayments(admin, bookingId),
        );
      }
      const rows = (bookings ?? [])
        .map((booking: any) => {
          const unpaidAdditionalCharges = Array.isArray(booking.additional_charges)
            ? booking.additional_charges
                .filter((charge: any) => isChargeOutstanding(charge?.status))
                .reduce((sum: number, charge: any) => addMoney(sum, Number(charge?.amount || 0)), 0)
            : 0;
          const remaining = computeWalletGiftCoverageOutstanding({
            totalAmount: Number(booking.total_amount ?? 0),
            totalPaid: Number(booking.total_paid ?? 0),
            totalRefunded: Number(booking.total_refunded ?? 0),
            walletAmount: Number(booking.wallet_amount ?? 0),
            giftCardAmount: Number(booking.gift_card_amount ?? 0),
            unpaidAdditionalCharges,
            pendingWalletGiftAmount: pendingByBooking.get(String(booking.id ?? "")) ?? 0,
          });
          if (remaining <= 0) return null;
          return {
            booking_id: booking.id,
            tenant_id: booking.tenant_id ?? null,
            amount: remaining,
            payment_method: paymentMethod,
            payment_provider: paymentProvider,
            status: "completed",
            notes: body.notes || `Group payment received via ${paymentMethod}`,
            created_by: user.id,
          };
        })
        .filter(Boolean);

      if (rows.length === 0) {
        // §Group-booking-audit 2026-05: distinguish three states the previous
        // single ALREADY_PAID message hid:
        //   • No child bookings at all (web inline participants, or mobile
        //     flow that rolled back before linking) → NOT_INVOICED. Tell the
        //     provider to add a participant booking first.
        //   • Child bookings exist but each one is already settled → keep
        //     ALREADY_PAID so the receipt UI shows the historical paid state.
        const hasChildBookings = (bookings ?? []).length > 0;
        if (!hasChildBookings) {
          // Check for participants without booking_id so the error message is
          // specific: portal/waitlist-style groups need a participant booking
          // to invoice before payment can be recorded.
          const { count: participantCount } = await admin
            .from("booking_participants")
            .select("id", { count: "exact", head: true })
            .eq("group_booking_id", id);
          if ((participantCount ?? 0) > 0) {
            return errorResponse(
              "These participants couldn't be invoiced automatically. Make sure each participant has a service selected, then record payment again.",
              "NOT_INVOICED",
              400
            );
          }
          return errorResponse(
            "Add at least one participant before recording payment.",
            "NOT_INVOICED",
            400
          );
        }
        return errorResponse("Group booking is already fully paid", "ALREADY_PAID", 400);
      }

      const { data: payments, error: paymentsError } = await admin
        .from("booking_payments")
        .insert(rows)
        .select();
      if (paymentsError) throw paymentsError;

      const paidAt = new Date().toISOString();
      await admin
        .from("group_bookings")
        .update({ updated_at: paidAt })
        .eq("id", id)
        .eq("provider_id", providerId);

      return successResponse({ payments, message: "Group booking payments recorded" });
    }

    if (action === "refund") {
      return errorResponse(
        "Group booking refunds must be issued from the individual participant bookings so wallet credits and audit trails stay accurate.",
        "GROUP_REFUND_UNSUPPORTED",
        400
      );
    }

    return errorResponse("Unsupported group booking action", "UNSUPPORTED_ACTION", 400);
  } catch (error) {
    return handleApiError(error, "Failed to apply group booking action");
  }
}

/**
 * DELETE /api/provider/group-bookings/[id]
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const permissionCheck = await requireAnyPermission(
      ["cancel_appointments", "edit_appointments"],
      request,
    );
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const { id: rawId } = await params;
    const id = normalizeGroupBookingId(rawId);
    const body = await request.json().catch(() => ({}) as Record<string, unknown>);
    const cancellationReasonFromClient =
      typeof body?.cancellation_reason === "string" && body.cancellation_reason.trim().length > 0
        ? body.cancellation_reason.trim()
        : null;
    const supabase = await getSupabaseServer(request);
    const admin = getSupabaseAdmin();
    const providerId = await getProviderIdForUser(user.id, supabase);

    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const scopeGate = await assertCalendarScopeAllowsGroupBooking(
      admin,
      user.id,
      providerId,
      id,
      request,
    );
    if (scopeGate.allowed === false) return scopeGate.response;

    const { data: groupBooking, error: groupError } = await admin
      .from("group_bookings")
      .select("id, status")
      .eq("id", id)
      .eq("provider_id", providerId)
      .maybeSingle();

    if (groupError) {
      throw groupError;
    }
    if (!groupBooking) {
      return notFoundResponse("Group booking not found");
    }

    const childCancellationReason =
      cancellationReasonFromClient ?? "Group booking cancelled by provider";

    const childSettlements = await cancelGroupBooking(admin, id, user.id, childCancellationReason, {
      settleFinance: true,
      financeActor: "provider",
      matchWaitlist: false,
    });

    if (childSettlements.length) {
      after(async () => {
        try {
          const { getGroupBookingParticipantsForCancellation } = await import("@/lib/bookings/group-booking-cancellation");
          const { notifyGroupGuestsWithoutAccountsOfCancellation } = await import("@/lib/bookings/group-booking-notifications");
          const { data: groupRef } = await admin
            .from("group_bookings")
            .select("ref_number")
            .eq("id", id)
            .maybeSingle();
          await notifyGroupGuestsWithoutAccountsOfCancellation(admin, {
            participants: await getGroupBookingParticipantsForCancellation(admin, id),
            providerId,
            bookingRef: (groupRef as { ref_number?: string | null } | null)?.ref_number || id,
            cancelledBy: "provider",
            guestCardRefundPending: childSettlements.some((child) => child.guestShareRefundFailed),
          });
        } catch (guestNotifyErr) {
          console.warn("[provider group cancel] guest notice failed:", guestNotifyErr);
        }
        try {
          const { sendCancellationNotification } = await import("@/lib/bookings/notifications");
          const { cancellationNoticeFromGroupChild } = await import(
            "@/lib/bookings/cancellation-outcome-bridge"
          );
          const { matchWaitlistOnCancellation } = await import("@/lib/waitlist/matching");
          await Promise.allSettled(
            childSettlements.map(async (child) => {
              const bookingId = child.bookingId;
              const notice = cancellationNoticeFromGroupChild(child);
              await sendCancellationNotification(bookingId, {
                cancelledBy: "provider",
                refundInfo: notice.refundInfo,
                walletRefund: notice.walletRefund,
                currency: child.currency,
              }).catch(
                (e: unknown) =>
                  console.warn("[provider group cancel] notification failed for booking", bookingId, e)
              );
              await matchWaitlistOnCancellation(admin, bookingId).catch((e: unknown) =>
                console.warn("[provider group cancel] waitlist match failed for booking", bookingId, e)
              );
            })
          );
        } catch (notifyErr) {
          console.error("[provider group cancel] notification dispatch failed:", notifyErr);
        }
      });
    }

    return successResponse({
      success: true,
      message: "Group booking cancelled",
      children: childSettlements.map((c) => ({
        booking_id: c.bookingId,
        wallet_refund: c.walletRefund,
        in_person_refund_due: c.inPersonRefundDue,
      })),
    });
  } catch (error) {
    return handleApiError(error, "Failed to delete group booking");
  }
}
