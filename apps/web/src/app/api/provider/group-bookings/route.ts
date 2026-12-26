import { isChargeOutstanding } from "@/lib/bookings/charge-outstanding";
import { NextRequest } from "next/server";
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
import { requirePermission, requireAnyPermission } from "@/lib/auth/requirePermission";
import { emptyCalendarScopeId, getCalendarScopeForUser, visibleGroupBookingIdsForStaff } from "@/lib/auth/calendar-scope";
import { chunkIds, fetchInIdChunks } from "@/lib/provider-ops/postgrest-unbounded";
import { hasPermission } from "@/lib/auth/permissions";
import { redactBookingCustomerContact, redactBookingCustomerContacts } from "@/lib/provider/redact-booking-customer-contact";
import { evaluateProviderSlotAgainstGrid } from "@/lib/provider-booking/compute-provider-slot-grid";
import { canOverrideDoubleBooking, checkActiveHoldOverlap } from "@/lib/bookings/conflict-check";
import { dateRangeBoundsUtc, wallClockPartsInTz } from "@/lib/dates/provider-tz";
import { getProviderReportContext } from "@/lib/reports/provider-report-utils";
import {
  allocateGroupPackageDiscount,
  groupPackageTotal,
  groupProductLineTotal,
  validateAndPriceGroupPackage,
} from "@/lib/bookings/group-booking-package-pricing";
import {
  resolveGroupParticipantServerPrices,
  resolveGroupTravelFeeServerSide,
} from "@/lib/bookings/group-participant-server-pricing";
import { evaluateGroupCapacity, normalizeGroupCapacity } from "@/lib/bookings/group-capacity";
import { computeBookingOutstandingDisplay } from "@/lib/bookings/display-invariants";
import { sumPendingWalletGiftByBookingIds } from "@/lib/bookings/ensure-wallet-gift-booking-payments";
import { subtractMoney, addMoney, computeCatalogPackageServiceDiscount } from "@beautonomi/utils";
import {
  findGroupBookingIdsByParticipantContactSearch,
  MAX_INLINE_MATCH_IDS,
} from "@/lib/provider/client-contact-search";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import { resolveTenantIdWithZaFallback } from "@/lib/tenant/resolve-tenant-from-db";
import { getTenantRegionConfig } from "@/lib/regions/config";
import {
  createGroupParticipantChildBooking,
  notifyGroupParticipantBooking,
  repairUnpaidProviderGroupChildTotals,
} from "@/lib/bookings/create-group-participant-booking";
import { createOrResolveShadowCustomer } from "@/lib/users/create-shadow-customer";
import { sendBookingPaymentLink } from "@/lib/bookings/send-booking-payment-link";
import { isFeatureEnabledServer } from "@/lib/server/feature-flags";
import { FEATURE_FLAG_KEYS } from "@/lib/server/feature-flag-keys";
import { computeGroupPaymentRollupFields } from "@/lib/bookings/group-booking-payment-rollup";
import { computeCompletedGroupBookingStats } from "@/lib/bookings/group-booking-completed-stats";

// POST creates every participant's child booking sequentially; 30s was too tight for larger groups.
export const maxDuration = 60;

async function generateGroupBookingRef(admin: ReturnType<typeof getSupabaseAdmin>) {
  const { data, error } = await admin.rpc("generate_group_booking_ref");
  if (!error && typeof data === "string" && data.trim()) return data.trim();
  return `GB-${Date.now().toString().slice(-10)}`;
}

/**
 * List/detail queries use the service-role client so provider_staff and
 * embedded `booking_participants` rows are visible consistently (RLS on
 * `group_bookings` is owner-centric; participant inserts often use admin).
 */

/**
 * GET /api/provider/group-bookings
 *
 * Get provider's group bookings with optional filters.
 */
export async function GET(request: NextRequest) {
  try {
    const permissionCheck = await requirePermission("view_calendar", request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const canViewClients =
      user.role === "superadmin" ||
      (await hasPermission(user.id, "view_clients", undefined, request));

    const supabase = await getSupabaseServer(request);
    const searchParams = request.nextUrl.searchParams;
    const status = searchParams.get("status");
    const dateFrom = searchParams.get("date_from");
    const dateTo = searchParams.get("date_to");
    const search = searchParams.get("search")?.trim();
    const page = parseInt(searchParams.get("page") || "1");
    const limit = parseInt(searchParams.get("limit") || "20");
    const includeStats = searchParams.get("include_stats") === "1";
    const offset = (page - 1) * limit;

    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const admin = getSupabaseAdmin();
    const { scope: calendarScope, staffId: scopeStaffId } = await getCalendarScopeForUser(user.id, request);
    const visibleGroupIds =
      calendarScope !== "all" && scopeStaffId
        ? await visibleGroupBookingIdsForStaff(admin, providerId, scopeStaffId)
        : null;
    const { timezone: tz } = await getProviderReportContext(admin, providerId);
    const ymdParam = /^\d{4}-\d{2}-\d{2}$/;
    const emptyAggregateStats = {
      completed_count: 0,
      session_booked_gross: 0,
      participant_booked_gross: 0,
      recognized_earnings: 0,
    };

    let groupBookings: any[] = [];
    let total = 0;
    let aggregateStats = emptyAggregateStats;

    try {
      let query = admin
        .from("group_bookings")
        .select(
          "*, service_packages:package_id(id, name, price, discount_percentage), booking_participants(id, booking_id, participant_name, participant_email, participant_phone, is_primary_contact, service_id, service_name, price, duration_minutes, addons, notes, checked_in_at, checked_out_at)",
          { count: "exact" }
        )
        .eq("provider_id", providerId)
        .order("scheduled_at", { ascending: false })
        .order("id", { ascending: false });

      if (status) {
        query = query.eq("status", status);
      }

      if (dateFrom && ymdParam.test(dateFrom.slice(0, 10))) {
        const d0 = dateFrom.slice(0, 10);
        query = query.gte("scheduled_at", dateRangeBoundsUtc(d0, d0, tz).fromIso);
      }
      if (dateTo && ymdParam.test(dateTo.slice(0, 10))) {
        const d1 = dateTo.slice(0, 10);
        query = query.lte("scheduled_at", dateRangeBoundsUtc(d1, d1, tz).toIso);
      }

      const visibleIdSlices = visibleGroupIds
        ? chunkIds(visibleGroupIds.length > 0 ? visibleGroupIds : [emptyCalendarScopeId()])
        : [null as string[] | null];
      let chunkedList: { data: unknown[]; count: number; error: { code?: string; message?: string } | null } | null =
        null;
      if (visibleIdSlices.length <= 1) {
        if (visibleIdSlices[0]) query = query.in("id", visibleIdSlices[0]);
      } else {
        const indexed: Array<{ id?: string; scheduled_at?: string }> = [];
        let chunkError: { code?: string; message?: string } | null = null;
        let searchOr: string | null = null;
        if (search) {
          const safe = search.replace(/[%_,()]/g, "");
          const participantGroupIds = await findGroupBookingIdsByParticipantContactSearch(
            admin,
            providerId,
            search,
            { nameOnly: !canViewClients },
          );
          const orParts = [`ref_number.ilike.%${safe}%`, `title.ilike.%${safe}%`];
          if (participantGroupIds.length > 0) {
            orParts.push(`id.in.(${participantGroupIds.slice(0, MAX_INLINE_MATCH_IDS).join(",")})`);
          }
          searchOr = orParts.join(",");
        }
        for (const slice of visibleIdSlices) {
          let chunkQuery = admin
            .from("group_bookings")
            .select("id, scheduled_at")
            .eq("provider_id", providerId)
            .in("id", slice);
          if (status) chunkQuery = chunkQuery.eq("status", status);
          if (dateFrom && ymdParam.test(dateFrom.slice(0, 10))) {
            const d0 = dateFrom.slice(0, 10);
            chunkQuery = chunkQuery.gte("scheduled_at", dateRangeBoundsUtc(d0, d0, tz).fromIso);
          }
          if (dateTo && ymdParam.test(dateTo.slice(0, 10))) {
            const d1 = dateTo.slice(0, 10);
            chunkQuery = chunkQuery.lte("scheduled_at", dateRangeBoundsUtc(d1, d1, tz).toIso);
          }
          if (searchOr) chunkQuery = chunkQuery.or(searchOr);
          const chunk = await chunkQuery;
          if (chunk.error) {
            chunkError = chunk.error;
            break;
          }
          indexed.push(...((chunk.data ?? []) as Array<{ id?: string; scheduled_at?: string }>));
        }
        if (!chunkError) {
          indexed.sort((a, b) => {
            const byTime = new Date(b.scheduled_at ?? 0).getTime() - new Date(a.scheduled_at ?? 0).getTime();
            if (byTime !== 0) return byTime;
            return String(b.id ?? "").localeCompare(String(a.id ?? ""));
          });
          const pageIds = indexed
            .slice(offset, offset + limit)
            .map((row) => row.id)
            .filter((id): id is string => Boolean(id));
          const fullRows = pageIds.length
            ? await fetchInIdChunks<Record<string, unknown>>(pageIds, (slice) =>
                admin
                  .from("group_bookings")
                  .select(
                    "*, service_packages:package_id(id, name, price, discount_percentage), booking_participants(id, booking_id, participant_name, participant_email, participant_phone, is_primary_contact, service_id, service_name, price, duration_minutes, addons, notes, checked_in_at, checked_out_at)",
                  )
                  .eq("provider_id", providerId)
                  .in("id", slice),
                { throwOnError: true },
              )
            : [];
          const order = new Map(pageIds.map((id, index) => [id, index]));
          fullRows.sort(
            (a, b) => (order.get(String(a.id ?? "")) ?? 0) - (order.get(String(b.id ?? "")) ?? 0),
          );
          chunkedList = { data: fullRows, count: indexed.length, error: null };
        } else {
          chunkedList = { data: [], count: 0, error: chunkError };
        }
      }

      if (search) {
        const safe = search.replace(/[%_,()]/g, "");
        const participantGroupIds = await findGroupBookingIdsByParticipantContactSearch(
          admin,
          providerId,
          search,
          { nameOnly: !canViewClients },
        );
        const orParts = [`ref_number.ilike.%${safe}%`, `title.ilike.%${safe}%`];
        if (participantGroupIds.length > 0) {
          orParts.push(`id.in.(${participantGroupIds.slice(0, MAX_INLINE_MATCH_IDS).join(",")})`);
        }
        query = query.or(orParts.join(","));
      }

      if (!chunkedList) query = query.range(offset, offset + limit - 1);

      const [listResult, statsResult] = await Promise.all([
        chunkedList ? Promise.resolve(chunkedList) : query,
        page === 1 && includeStats
          ? computeCompletedGroupBookingStats(admin, providerId, visibleGroupIds)
          : Promise.resolve(null),
      ]);
      const { data, error, count } = listResult;
      if (statsResult) {
        aggregateStats = statsResult;
      }

      if (error) {
        if (
          error.code === "42P01" ||
          error.code === "42703" ||
          error.message?.includes("does not exist")
        ) {
          return successResponse({
            data: [],
            total: 0,
            page,
            limit,
            total_pages: 0,
            stats: aggregateStats,
          });
        }
        throw error;
      }

      const raw = data || [];
      await Promise.all(
        raw.map((row: { id?: string }) =>
          row.id
            ? repairUnpaidProviderGroupChildTotals(admin, row.id).catch((repairErr) => {
                console.warn("[provider group list] unpaid total repair failed", repairErr);
              })
            : Promise.resolve(),
        ),
      );
      const serviceIds = [...new Set(raw.map((r: any) => r.service_id).filter(Boolean))];
      const staffIds = [...new Set(raw.map((r: any) => r.staff_id).filter(Boolean))];
      const [offeringsRes, staffRes] = await Promise.all([
        serviceIds.length > 0
          ? admin.from("offerings").select("id, title").in("id", serviceIds)
          : Promise.resolve({ data: [] as { id: string; title: string }[], error: null }),
        staffIds.length > 0
          ? admin.from("provider_staff").select("id, name").in("id", staffIds)
          : Promise.resolve({ data: [] as { id: string; name: string | null }[], error: null }),
      ]);
      const offeringTitle = new Map((offeringsRes.data || []).map((o: any) => [o.id, o.title]));
      const staffName = new Map((staffRes.data || []).map((s: any) => [s.id, s.name]));

      const groupIds = raw.map((r: any) => r.id).filter(Boolean);
      const childBookingsByGroupId = new Map<string, any[]>();
      const childBookingsForRollup =
        groupIds.length > 0
          ? await fetchInIdChunks<any>(groupIds, (slice) =>
              admin
                .from("bookings")
                .select(
                  "id, group_booking_id, status, total_amount, total_paid, total_refunded, wallet_amount, gift_card_amount, payment_status, tip_amount, additional_charges(amount,status)",
                )
                .in("group_booking_id", slice),
            )
          : [];
      for (const child of childBookingsForRollup) {
        const gid = (child as { group_booking_id?: string | null }).group_booking_id;
        if (!gid) continue;
        const bucket = childBookingsByGroupId.get(gid) ?? [];
        bucket.push(child);
        childBookingsByGroupId.set(gid, bucket);
      }

      const pendingWalletGiftByChild = await sumPendingWalletGiftByBookingIds(
        admin,
        childBookingsForRollup.map((booking: { id?: string }) => String(booking.id ?? "")),
      );
      const participantPaymentByBookingId = new Map(
        childBookingsForRollup.map((booking: any) => {
          const paidAfterRefunds = Math.max(
            0,
            subtractMoney(Number(booking.total_paid ?? 0), Number(booking.total_refunded ?? 0)),
          );
          const walletGiftCoverage =
            addMoney(Number(booking.wallet_amount ?? 0), Number(booking.gift_card_amount ?? 0));
          const coverage = Math.max(paidAfterRefunds, walletGiftCoverage);
          const unpaidAdditionalCharges = Array.isArray(booking.additional_charges)
            ? booking.additional_charges
                .filter((charge: any) => isChargeOutstanding(charge?.status))
                .reduce((sum: number, charge: any) => addMoney(sum, Number(charge?.amount || 0)), 0)
            : 0;
          const balanceDue = computeBookingOutstandingDisplay({
            totalAmount: Number(booking.total_amount ?? 0),
            totalPaid: Number(booking.total_paid ?? 0),
            totalRefunded: Number(booking.total_refunded ?? 0),
            walletAmount: Number(booking.wallet_amount ?? 0),
            giftCardAmount: Number(booking.gift_card_amount ?? 0),
            unpaidAdditionalCharges,
            paymentStatus: booking.payment_status ?? null,
            pendingWalletGiftAmount:
              pendingWalletGiftByChild.get(String(booking.id ?? "")) ?? 0,
          });
          return [
            booking.id,
            {
              total_amount: Number(booking.total_amount ?? 0),
              total_paid: Number(booking.total_paid ?? 0),
              total_refunded: Number(booking.total_refunded ?? 0),
              wallet_gift_coverage: walletGiftCoverage,
              balance_due: balanceDue,
              payment_status:
                booking.payment_status ||
                (balanceDue <= 0 && Number(booking.total_amount ?? 0) > 0
                  ? "paid"
                  : coverage > 0
                    ? "partially_paid"
                    : "pending"),
              paid: Number(booking.total_amount ?? 0) > 0 && balanceDue <= 0,
            },
          ];
        }),
      );
      const participantBookingTotalById = new Map(
        childBookingsForRollup.map((booking: any) => [
          booking.id,
          Number(booking.total_amount ?? 0) || 0,
        ]),
      );

      groupBookings = raw.map((row: any) => {
        const at = row.scheduled_at ? new Date(row.scheduled_at) : null;
        const participants = (row.booking_participants || []).map((p: any) => {
          const payment = p.booking_id ? participantPaymentByBookingId.get(p.booking_id) : null;
          return {
            id: p.id,
            booking_id: p.booking_id,
            group_booking_id: row.id,
            client_name: p.participant_name || "—",
            client_email: p.participant_email,
            client_phone: p.participant_phone,
            service_id: p.service_id || "",
            service_name: p.service_name || "—",
            price: Number(p.price) || 0,
            duration_minutes: p.duration_minutes,
            addons: p.addons || [],
            notes: p.notes ?? null,
            checked_in: !!p.checked_in_at,
            checked_in_time: p.checked_in_at,
            checked_out: !!p.checked_out_at,
            checked_out_time: p.checked_out_at,
            payment_status: payment?.payment_status ?? "pending",
            paid: payment?.paid ?? false,
            balance_due: payment?.balance_due ?? (Number(p.price) || 0),
            total_paid: payment?.total_paid ?? 0,
            total_refunded: payment?.total_refunded ?? 0,
          };
        });
        const uniqueParticipantBookingIds: string[] = Array.from(
          new Set(
            participants
              .map((participant: { booking_id?: string | null }) => participant.booking_id)
              .filter(
                (bookingId): bookingId is string =>
                  typeof bookingId === "string" && bookingId.length > 0
              )
          )
        );
        const linkedParticipantInvoiceTotal = uniqueParticipantBookingIds.reduce(
          (sum: number, bookingId: string) =>
            addMoney(sum, participantBookingTotalById.get(bookingId) ?? 0),
          0
        );
        const participantTotal = participants.reduce(
          (sum: number, p: any) => addMoney(sum, Number(p.price) || 0),
          0
        );
        const productTotal = Array.isArray(row.products)
          ? row.products.reduce((sum: number, p: any) => addMoney(sum, groupProductLineTotal(p)), 0)
          : 0;
        const pkg = Array.isArray(row.service_packages)
          ? row.service_packages[0]
          : row.service_packages;
        const packageDiscount = pkg
          ? computeCatalogPackageServiceDiscount(pkg, participantTotal)
          : 0;
        const computedGroupSessionTotal = groupPackageTotal({
          participantTotal,
          productTotal,
          travelFee: Number(row.travel_fee) || 0,
          packageDiscount,
        });
        const totalPrice =
          linkedParticipantInvoiceTotal > 0
            ? Math.max(
                linkedParticipantInvoiceTotal,
                row.total_price != null ? Number(row.total_price) || 0 : computedGroupSessionTotal
              )
            : row.total_price != null
              ? Number(row.total_price) || 0
              : computedGroupSessionTotal;
        const sid = row.service_id as string | null | undefined;
        const tid = row.staff_id as string | null | undefined;
        const groupPayment = computeGroupPaymentRollupFields(
          row.id,
          childBookingsByGroupId.get(row.id) ?? [],
          totalPrice,
        );
        return {
          ...row,
          service_name: row.service_name || (sid ? offeringTitle.get(sid) : null) || null,
          team_member_id: tid ?? null,
          team_member_name: tid ? (staffName.get(tid) ?? null) : null,
          current_participants: participants.length,
          total_price: totalPrice,
          package_name: pkg?.name ?? null,
          package_discount_amount: packageDiscount,
          ...wallClockPartsInTz(at, tz),
          participants,
          ...groupPayment,
        };
      });
      total = count || 0;
    } catch (error: any) {
      if (
        error.code === "42P01" ||
        error.code === "42703" ||
        error.message?.includes("does not exist")
      ) {
        return successResponse({
          data: [],
          total: 0,
          page,
          limit,
          total_pages: 0,
          stats: aggregateStats,
        });
      }
      throw error;
    }

    return successResponse({
      data: redactBookingCustomerContacts(groupBookings, canViewClients),
      total,
      page,
      limit,
      total_pages: Math.ceil(total / limit),
      stats: aggregateStats,
    });
  } catch (error) {
    return handleApiError(error, "Failed to fetch group bookings");
  }
}

/**
 * POST /api/provider/group-bookings
 *
 * Create a group booking from the provider portal.
 * Accepts: title, scheduled_at, service_id, staff_id, location_id,
 *          max_participants, duration_minutes, notes, participants[]
 */
export async function POST(request: NextRequest) {
  try {
    const permissionCheck = await requirePermission("create_appointments", request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const canViewClients =
      user.role === "superadmin" ||
      (await hasPermission(user.id, "view_clients", undefined, request));

    const supabase = await getSupabaseServer(request);
    const admin = getSupabaseAdmin();

    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const { assertProviderStaffGroupBookingsEnabled } = await import(
      "@/lib/bookings/assert-provider-group-bookings-enabled"
    );
    if (!(await assertProviderStaffGroupBookingsEnabled(admin, providerId))) {
      return errorResponse(
        "Group appointments are disabled for this business. Enable them in settings.",
        "GROUP_BOOKINGS_DISABLED",
        403,
      );
    }

    const tenantId = await resolveTenantIdWithZaFallback(request);
    const tenantRegion = await getTenantRegionConfig(tenantId);
    const groupBookingCurrency = tenantRegion?.defaultCurrency ?? LAST_RESORT_CURRENCY;

    const body = await request.json();
    const {
      title,
      scheduled_at,
      service_id,
      staff_id,
      location_id,
      location_type,
      address_line1,
      address_city,
      address_state,
      address_country,
      address_postal_code,
      address_latitude,
      address_longitude,
      address_place_name,
      travel_fee,
      products,
      max_participants,
      duration_minutes,
      notes,
      participants,
      // §Provider-audit 2026-04 (packages round 2): persist the link to the
      // catalog service_package so reporting/discount math can be applied.
      package_id,
    } = body;

    if (!scheduled_at) {
      return errorResponse("scheduled_at is required", "VALIDATION_ERROR", 400);
    }

    const { normalizeGroupClientRequestId, resolveGroupBookingCreateByClientRequestId } =
      await import("@/lib/bookings/group-booking-create-idempotency");
    const clientRequestId = normalizeGroupClientRequestId(body?.client_request_id);
    const rawParticipantsEarly: unknown[] = Array.isArray(participants) ? participants : [];
    if (clientRequestId) {
      const existingResponse = await resolveGroupBookingCreateByClientRequestId(
        admin,
        providerId,
        clientRequestId,
        rawParticipantsEarly.length,
      );
      if (existingResponse) return existingResponse;
    }

    // Commit-time availability check (same engine as single-booking create).
    // Only run when we have enough inputs to reason about; if staff/location
    // are missing we fall back to pending-creation (the provider can still
    // assign staff later and the calendar will show the row).
    const bodyOverride = body?.allow_override === true;
    const effectiveDuration = Number.isFinite(Number(duration_minutes))
      ? Number(duration_minutes)
      : 60;
    const scheduledAtDate = new Date(scheduled_at);
    if (Number.isNaN(scheduledAtDate.getTime())) {
      return errorResponse("Invalid scheduled_at", "VALIDATION_ERROR", 400);
    }
    const normalizedProducts = Array.isArray(products) ? products : [];
    const rawParticipants: any[] = Array.isArray(participants) ? participants : [];
    const normalizedMaxParticipants = normalizeGroupCapacity(max_participants, 10);
    const capacityCheck = evaluateGroupCapacity({
      maxParticipants: normalizedMaxParticipants,
      currentParticipants: rawParticipants.length,
    });
    if (capacityCheck.ok === false) {
      return errorResponse(capacityCheck.message, capacityCheck.code, 400);
    }
    // F4-04: participant prices and the at-home travel fee are derived server-side.
    // Client-supplied `price` / `travel_fee` are ignored (a warning is logged when they differ).
    const participantPricing = await resolveGroupParticipantServerPrices({
      supabaseAdmin: admin,
      providerId,
      participants: rawParticipants,
      fallbackServiceId: service_id ? String(service_id) : null,
    });
    if (participantPricing.ok === false) {
      return errorResponse(participantPricing.message, participantPricing.code, 400);
    }
    const normalizedParticipants: any[] = participantPricing.participants;
    const participantTotal = participantPricing.participantTotal;
    if (body?.service_area_override === true) {
      const canOverride = await hasPermission(user.id, "edit_appointments", undefined, request);
      if (!canOverride) {
        return errorResponse(
          "You do not have permission to override the service area.",
          "FORBIDDEN",
          403,
        );
      }
      const overrideReason = String(body?.service_area_override_reason ?? "").trim();
      if (!overrideReason) {
        return errorResponse("A reason is required to override the service area.", "VALIDATION_ERROR", 400);
      }
    }
    const travelQuote = await resolveGroupTravelFeeServerSide({
      supabaseAdmin: admin,
      providerId,
      locationType: location_type === "at_home" ? "at_home" : "at_salon",
      address: {
        latitude: address_latitude,
        longitude: address_longitude,
        line1: address_line1,
        city: address_city,
        state: address_state,
        country: address_country,
        postal_code: address_postal_code,
      },
      clientTravelFee: travel_fee,
      serviceAreaOverride: body?.service_area_override === true,
    });
    if (travelQuote.ok === false) {
      return errorResponse(
        travelQuote.message,
        travelQuote.code,
        travelQuote.code === "SERVICE_UNAVAILABLE" ? 503 : 400,
      );
    }
    const serverTravelFee = travelQuote.travelFee;
    const travelBufferMinutes = travelQuote.bufferMinutes;
    const productTotal = normalizedProducts.reduce(
      (sum: number, p: any) => addMoney(sum, groupProductLineTotal(p)),
      0
    );
    const groupPackagePricing = await validateAndPriceGroupPackage({
      supabaseAdmin: admin,
      providerId,
      packageId: package_id || null,
      locationType: location_type === "at_home" ? "at_home" : "at_salon",
      locationId: location_type === "at_home" ? null : location_id || null,
      participantRows: normalizedParticipants,
      fallbackServiceId: service_id || null,
      productRows: normalizedProducts,
      participantTotal,
      // Provider mobile creates the group row first, then POSTs participants — package lines validate then.
      allowEmptyServices: true,
    });
    if (groupPackagePricing.ok === false) {
      return errorResponse(groupPackagePricing.message, groupPackagePricing.code, 400);
    }
    const serverTotalPrice = groupPackageTotal({
      participantTotal,
      productTotal,
      travelFee: serverTravelFee,
      packageDiscount: groupPackagePricing.packageDiscount,
    });

    let resolvedGroupStaffId: string | null =
      staff_id != null && String(staff_id).trim() !== "" ? String(staff_id).trim() : null;
    {
      const { resolveProviderAnyStaffToken } = await import(
        "@/lib/provider-booking/resolve-provider-any-staff-on-create"
      );
      const providerTimezone =
        resolvedGroupStaffId === "any"
          ? (await getProviderReportContext(admin, providerId)).timezone
          : null;
      const staffResolved = await resolveProviderAnyStaffToken({
        supabaseAdmin: admin,
        providerId,
        locationId: location_type === "at_home" ? null : location_id ? String(location_id) : null,
        providerTimeZone: providerTimezone,
        scheduledAt: scheduled_at,
        durationMinutes: effectiveDuration,
        offeringId: service_id ? String(service_id) : null,
        locationType: location_type === "at_home" ? "at_home" : "at_salon",
        rawStaffId: resolvedGroupStaffId,
      });
      if (staffResolved.ok === false) {
        return errorResponse(
          staffResolved.message,
          staffResolved.code,
          staffResolved.code === "INVALID_STAFF" ? 400 : 409,
        );
      }
      resolvedGroupStaffId = staffResolved.staffId;
    }

    if (!bodyOverride) {
      const salonAllowsOverlap = await canOverrideDoubleBooking(admin, providerId);
      const holdEnd = addMinutes(
        scheduledAtDate,
        effectiveDuration + (location_type === "at_home" ? travelBufferMinutes : 0)
      );
      const holdIdRaw = (body as { hold_id?: unknown }).hold_id;
      const excludeHoldId =
        typeof holdIdRaw === "string" && /^[0-9a-f-]{36}$/i.test(holdIdRaw.trim())
          ? holdIdRaw.trim()
          : undefined;
      const holdOverlap = await checkActiveHoldOverlap(
        admin,
        providerId,
        scheduledAtDate,
        holdEnd,
        {
          dbStaffId: resolvedGroupStaffId,
          ...(excludeHoldId ? { excludeHoldId } : {}),
        }
      );
      if (holdOverlap && !salonAllowsOverlap) {
        return errorResponse(
          "This time slot is no longer available. Please select another time.",
          "CONFLICT",
          409
        );
      }

      const check = await evaluateProviderSlotAgainstGrid(admin, {
        providerId,
        scheduledAt: scheduledAtDate,
        durationMinutes: effectiveDuration,
        staffIdsCsv: resolvedGroupStaffId,
        locationId: location_type === "at_home" ? null : location_id ? String(location_id) : null,
        excludeBookingId: undefined,
        mode: location_type === "at_home" ? "mobile" : "salon",
        travelBufferRaw: location_type === "at_home" ? String(travelBufferMinutes) : null,
        minNoticeMinutes: 0,
        maxAdvanceDays: 365,
        resourceOfferingIds: service_id ? [String(service_id)] : [],
      });
      if (!check.ok) {
        return errorResponse(
          check.conflicts.join("; ") || "Slot is not available",
          "SLOT_NOT_AVAILABLE",
          409
        );
      }

      const participantOfferings = normalizedParticipants
        .map((participant: { service_id?: string | null }) => {
          const offeringId = participant.service_id || service_id;
          return offeringId ? [String(offeringId)] : [];
        })
        .filter((ids: string[]) => ids.length > 0);
      if (participantOfferings.length > 1) {
        const { checkResourceAvailability, getActiveOfferingResourceLinks, seatCountsForParticipantOfferings, linksForVisitMode } =
          await import("@/lib/resources/assignment");
        const offeringIds = [...new Set(participantOfferings.flat())];
        const links = linksForVisitMode(
          await getActiveOfferingResourceLinks(admin, offeringIds),
          location_type === "at_home" ? "at_home" : "at_salon",
        );
        const partySeats = seatCountsForParticipantOfferings(participantOfferings, links);
        const roomIds = Object.keys(partySeats);
        if (roomIds.length > 0) {
          const roomCheck = await checkResourceAvailability(
            admin,
            roomIds,
            scheduledAtDate,
            addMinutes(scheduledAtDate, effectiveDuration),
            undefined,
            undefined,
            partySeats,
          );
          if (!roomCheck.available) {
            return errorResponse(
              "A required room or piece of equipment is full for this time. Choose another time.",
              "RESOURCE_CONFLICT",
              409,
            );
          }
        }
      }
    }

    const refNumber = await generateGroupBookingRef(admin);

    let { data: groupBooking, error: gbError } = await admin
      .from("group_bookings")
      .insert({
        provider_id: providerId,
        ref_number: refNumber,
        title: title || "Group Session",
        scheduled_at,
        service_id: service_id || null,
        staff_id: resolvedGroupStaffId,
        location_id: location_type === "at_home" ? null : location_id || null,
        location_type: location_type === "at_home" ? "at_home" : "at_salon",
        address_line1: location_type === "at_home" ? address_line1 || null : null,
        address_city: location_type === "at_home" ? address_city || null : null,
        address_state: location_type === "at_home" ? address_state || null : null,
        address_country: location_type === "at_home" ? address_country || null : null,
        address_postal_code: location_type === "at_home" ? address_postal_code || null : null,
        address_latitude:
          location_type === "at_home" && address_latitude != null ? Number(address_latitude) : null,
        address_longitude:
          location_type === "at_home" && address_longitude != null
            ? Number(address_longitude)
            : null,
        address_place_name: location_type === "at_home" ? address_place_name || null : null,
        travel_fee: serverTravelFee,
        products: normalizedProducts,
        total_price: serverTotalPrice,
        max_participants: normalizedMaxParticipants,
        duration_minutes: duration_minutes || 60,
        notes: notes || null,
        status: "confirmed",
        created_by: user.id,
        ...(clientRequestId ? { client_request_id: clientRequestId } : {}),
        ...(package_id ? { package_id } : {}),
      })
      .select()
      .single();

    if (gbError) {
      const missingClientRequestId =
        clientRequestId &&
        (gbError.code === "42703" || /client_request_id/i.test(String(gbError.message ?? "")));
      if (missingClientRequestId) {
        const retryPayload = {
          provider_id: providerId,
          ref_number: refNumber,
          title: title || "Group Session",
          scheduled_at,
          service_id: service_id || null,
          staff_id: resolvedGroupStaffId,
          location_id: location_type === "at_home" ? null : location_id || null,
          location_type: location_type === "at_home" ? "at_home" : "at_salon",
          address_line1: location_type === "at_home" ? address_line1 || null : null,
          address_city: location_type === "at_home" ? address_city || null : null,
          address_state: location_type === "at_home" ? address_state || null : null,
          address_country: location_type === "at_home" ? address_country || null : null,
          address_postal_code: location_type === "at_home" ? address_postal_code || null : null,
          address_latitude:
            location_type === "at_home" && address_latitude != null ? Number(address_latitude) : null,
          address_longitude:
            location_type === "at_home" && address_longitude != null
              ? Number(address_longitude)
              : null,
          address_place_name: location_type === "at_home" ? address_place_name || null : null,
          travel_fee: serverTravelFee,
          products: normalizedProducts,
          total_price: serverTotalPrice,
          max_participants: normalizedMaxParticipants,
          duration_minutes: duration_minutes || 60,
          notes: notes || null,
          status: "confirmed",
          created_by: user.id,
          ...(package_id ? { package_id } : {}),
        };
        const retry = await admin.from("group_bookings").insert(retryPayload).select().single();
        if (retry.error) throw retry.error;
        groupBooking = retry.data;
        gbError = null;
      } else if (gbError.code === "42P01" || gbError.message?.includes("does not exist")) {
        return errorResponse(
          "Group bookings table is not yet set up. Please run the database migrations.",
          "TABLE_NOT_FOUND",
          503
        );
      } else if (clientRequestId && gbError.code === "23505") {
        const raced = await resolveGroupBookingCreateByClientRequestId(
          admin,
          providerId,
          clientRequestId,
          rawParticipants.length,
        );
        if (raced) return raced;
        throw gbError;
      } else {
        throw gbError;
      }
    }
    if (!groupBooking) {
      throw new Error("Failed to create group booking");
    }

    /** Non-fatal problems surfaced to the provider alongside the created group. */
    const groupWarnings: string[] = [];

    // Add participants if provided (booking_id is nullable after migration 485).
    //
    // §Group-booking-audit 2026-05: previously a participant insert failure
    // was silently swallowed with `console.warn`, leaving an orphan group with
    // R 0,00 services + travel fee — exactly the "Participants (0) / Total R
    // 100" receipt the user reported. We now roll back the group on participant
    // failure and surface the Postgres error (FK violation on service_id,
    // unique violation on booking_id, etc.) so the operator can fix the
    // underlying input instead of being stranded with a half-created group.
    if (normalizedParticipants.length > 0) {
      // §Group-booking-audit 2026-05 (primary normalize): guarantee exactly
      // one participant is marked primary. The previous `?? idx === 0`
      // fallback failed when every payload explicitly set `is_primary_contact:
      // false`, leaving the group with no primary contact → downstream
      // reschedule/cancel notify routes returned 400 "no primary contact yet".
      const explicitPrimaryIdx = normalizedParticipants.findIndex(
        (p: any) => p?.is_primary_contact === true
      );
      const primaryIdxResolved = explicitPrimaryIdx >= 0 ? explicitPrimaryIdx : 0;

      const sessionContext = {
        providerId,
        groupBookingId: groupBooking.id,
        groupRef: refNumber,
        scheduledAt: scheduled_at,
        staffId: resolvedGroupStaffId,
        locationId: location_type === "at_home" ? null : location_id ? String(location_id) : null,
        locationType: (location_type === "at_home" ? "at_home" : "at_salon") as
          | "at_home"
          | "at_salon",
        address:
          location_type === "at_home"
            ? {
                line1: address_line1 || null,
                city: address_city || null,
                state: address_state || null,
                country: address_country || null,
                postal_code: address_postal_code || null,
                latitude: address_latitude != null ? Number(address_latitude) : null,
                longitude: address_longitude != null ? Number(address_longitude) : null,
              }
            : undefined,
        travelFee: serverTravelFee,
        currency: groupBookingCurrency,
        tenantId: tenantId ?? null,
      };

      const participantsWithBookings = [...normalizedParticipants] as any[];
      const newlyCreatedBookingIds: string[] = [];
      // The at-home travel fee is charged once, on the primary (key payer's)
      // child booking, so it's collected via mark_paid and refundable. Track
      // whether it landed; if the primary never gets a child booking (e.g. a
      // walk-in with no customer_id) we attach it to the first created booking
      // below so it's never stranded on the group row uncollected.
      const wantsTravelFee = location_type === "at_home" && Number(serverTravelFee) > 0;
      let travelFeeApplied = false;
      const packageDiscountShares = allocateGroupPackageDiscount(
        participantsWithBookings.map((row: { price?: unknown }) => Math.max(0, Number(row.price) || 0)),
        groupPackagePricing.packageDiscount,
      );
      for (let idx = 0; idx < participantsWithBookings.length; idx++) {
        const p = participantsWithBookings[idx];
        if (p.booking_id) continue;
        let customerId =
          typeof p.customer_id === "string" && p.customer_id.trim().length > 0
            ? p.customer_id.trim()
            : null;
        const svcId = p.service_id || service_id || null;
        if (!svcId) continue;

        // §Group-parity: roster-only participants (name + phone/email, no
        // selected account) still get a shadow customer so they receive a
        // child booking, confirmation, and the walk-in app nudge — matching
        // single-booking walk-in behaviour.
        if (!customerId) {
          const participantName =
            (p.name || p.participant_name || p.client_name || "").toString().trim();
          const participantPhone =
            (p.phone || p.participant_phone || p.client_phone || "").toString().trim();
          const participantEmail =
            (p.email || p.participant_email || p.client_email || "").toString().trim();
          if (participantName) {
            try {
              const tenantPhoneDial = (tenantRegion?.phoneCountryCode ?? "+27").replace(/^\+/, "");
              const shadow = await createOrResolveShadowCustomer({
                supabaseAdmin: admin,
                fullName: participantName,
                email: participantEmail || null,
                phone: participantPhone || null,
                phoneCountryCode: tenantPhoneDial,
                providerId,
                shadowSource: "group_booking",
                createdByUserId: user.id,
              });
              if (shadow.ok) {
                customerId = shadow.customerId;
                participantsWithBookings[idx] = { ...p, customer_id: customerId };
              }
            } catch (shadowErr) {
              console.warn("Group participant shadow customer creation failed:", shadowErr);
            }
          }
          if (!customerId) continue;
        }

        const carriesTravelFee = wantsTravelFee && idx === primaryIdxResolved;
        let participantStaffRaw =
          (typeof p.staff_id === "string" && p.staff_id.trim()) ||
          (typeof p.staffId === "string" && p.staffId.trim()) ||
          sessionContext.staffId ||
          null;
        if (participantStaffRaw === "any") {
          const { resolveProviderAnyStaffToken } = await import(
            "@/lib/provider-booking/resolve-provider-any-staff-on-create"
          );
          const { timezone: providerTimezone } = await getProviderReportContext(admin, providerId);
          const pDuration =
            typeof p.duration_minutes === "number"
              ? p.duration_minutes
              : duration_minutes || 60;
          const pStaff = await resolveProviderAnyStaffToken({
            supabaseAdmin: admin,
            providerId,
            locationId: sessionContext.locationId,
            providerTimeZone: providerTimezone,
            scheduledAt: scheduled_at,
            durationMinutes: pDuration,
            offeringId: String(svcId),
            locationType: sessionContext.locationType,
            rawStaffId: participantStaffRaw,
          });
          if (pStaff.ok === false) {
            if (newlyCreatedBookingIds.length > 0) {
              await admin.from("bookings").delete().in("id", newlyCreatedBookingIds);
            }
            await admin.from("group_bookings").delete().eq("id", groupBooking.id);
            return errorResponse(pStaff.message, pStaff.code, pStaff.code === "INVALID_STAFF" ? 400 : 409);
          }
          participantStaffRaw = pStaff.staffId;
        }
        const participantStaffId = participantStaffRaw;
        const created = await createGroupParticipantChildBooking(admin, sessionContext, {
          customerId,
          serviceId: String(svcId),
          serviceName: p.service_name || null,
          price: typeof p.price === "number" ? p.price : 0,
          durationMinutes:
            typeof p.duration_minutes === "number"
              ? p.duration_minutes
              : duration_minutes || 60,
          addons: Array.isArray(p.addons) ? p.addons : [],
          staffId: participantStaffId,
          notes:
            typeof p.notes === "string" && p.notes.trim().length > 0 ? p.notes.trim() : null,
          products:
            idx === primaryIdxResolved && normalizedProducts.length > 0
              ? normalizedProducts
              : Array.isArray(p.products)
                ? p.products
                : [],
          discountAmount: packageDiscountShares[idx] ?? 0,
          includeSessionTravelFee: carriesTravelFee,
        });
        if ("error" in created) {
          console.error("Failed to create participant booking for group", groupBooking.id, created.error);
          // Roll back any child bookings created before this failure, then the group row.
          if (newlyCreatedBookingIds.length > 0) {
            await admin.from("bookings").delete().in("id", newlyCreatedBookingIds);
          }
          await admin.from("group_bookings").delete().eq("id", groupBooking.id);
          return errorResponse(
            `Could not create booking for participant ${p.name || p.participant_name || idx + 1}: ${created.error}`,
            "PARTICIPANT_BOOKING_FAILED",
            400
          );
        }
        if (carriesTravelFee) travelFeeApplied = true;
        newlyCreatedBookingIds.push(created.bookingId);
        participantsWithBookings[idx] = { ...p, booking_id: created.bookingId };
      }

      // Fallback: the primary participant didn't produce a child booking, so
      // attach the travel fee to the first created booking instead.
      if (wantsTravelFee && !travelFeeApplied && newlyCreatedBookingIds.length > 0) {
        const fallbackId = newlyCreatedBookingIds[0];
        const { data: fb } = await admin
          .from("bookings")
          .select("total_amount")
          .eq("id", fallbackId)
          .maybeSingle();
        const currentTotal = Number((fb as { total_amount?: number } | null)?.total_amount ?? 0);
        await admin
          .from("bookings")
          .update({
            travel_fee: Number(serverTravelFee),
            total_amount: addMoney(currentTotal, Number(serverTravelFee)),
            updated_at: new Date().toISOString(),
          })
          .eq("id", fallbackId);
      }

      const participantRows = participantsWithBookings.map((p: any, idx: number) => ({
        group_booking_id: groupBooking.id,
        booking_id: p.booking_id || null,
        // §Group-booking-audit 2026-05: store customer_id when an existing
        // client was selected via search so receipts and future history
        // lookups can join to the correct user profile.
        customer_id: p.customer_id || null,
        participant_name: p.name || p.participant_name || p.client_name || "—",
        participant_email: p.email || p.participant_email || p.client_email || null,
        participant_phone: p.phone || p.participant_phone || p.client_phone || null,
        is_primary_contact: idx === primaryIdxResolved,
        service_id: p.service_id || service_id || null,
        service_name: p.service_name || null,
        price: typeof p.price === "number" ? p.price : 0,
        duration_minutes:
          typeof p.duration_minutes === "number" ? p.duration_minutes : duration_minutes || null,
        addons: Array.isArray(p.addons) ? p.addons : [],
        notes:
          typeof p.notes === "string" && p.notes.trim().length > 0 ? p.notes.trim() : null,
      }));

      const { error: pError } = await admin.from("booking_participants").insert(participantRows);

      if (pError) {
        console.error("Failed to insert participants for group", groupBooking.id, pError);
        // Roll back child bookings created during this request, then the group row.
        if (newlyCreatedBookingIds.length > 0) {
          await admin.from("bookings").delete().in("id", newlyCreatedBookingIds);
        }
        await admin.from("group_bookings").delete().eq("id", groupBooking.id);

        const dbCode = (pError as { code?: string }).code ?? null;
        const dbMessage = (pError as { message?: string }).message ?? "";
        const dbHint = (pError as { hint?: string }).hint ?? null;
        const dbDetail = (pError as { details?: string }).details ?? null;
        const friendly = dbMessage
          ? `Group created, but participants could not be saved: ${dbMessage}`
          : "Group created, but participants could not be saved. The group has been rolled back. Please retry.";
        return errorResponse(
          friendly,
          dbCode === "23503"
            ? "PARTICIPANT_FK_VIOLATION"
            : dbCode === "23505"
              ? "PARTICIPANT_UNIQUE_VIOLATION"
              : dbCode === "23514"
                ? "PARTICIPANT_CHECK_VIOLATION"
                : "PARTICIPANT_DB_ERROR",
          400,
          { db_code: dbCode, hint: dbHint, detail: dbDetail }
        );
      }

      const linkedBookingIds = participantRows
        .map((p: any) => p.booking_id)
        .filter((id: unknown): id is string => typeof id === "string" && id.length > 0);
      if (linkedBookingIds.length > 0) {
        const { error: linkError } = await admin
          .from("bookings")
          .update({
            group_booking_id: groupBooking.id,
            is_group_booking: true,
            updated_at: new Date().toISOString(),
          })
          .eq("provider_id", providerId)
          .in("id", linkedBookingIds);
        if (linkError) {
          console.warn("Failed to link existing bookings to group:", linkError);
        }
      }

      // §Group-booking-audit 2026-05 (primary booking_id link): record the
      // primary contact's booking on `group_bookings.primary_contact_booking_id`
      // so notify-reschedule / notify-cancellation can route through the real
      // bookings row that carries the customer.
      const primaryParticipantInput = participantsWithBookings[primaryIdxResolved];
      const primaryBookingId: string | null = primaryParticipantInput?.booking_id ?? null;
      if (primaryBookingId) {
        const { error: linkPrimaryErr } = await admin
          .from("group_bookings")
          .update({
            primary_contact_booking_id: primaryBookingId,
            updated_at: new Date().toISOString(),
          })
          .eq("id", groupBooking.id);
        if (linkPrimaryErr) {
          console.warn("Failed to set primary_contact_booking_id on group:", linkPrimaryErr);
        }
      }

      const shouldNotifyParticipants = body?.send_notification !== false;
      if (shouldNotifyParticipants) {
        const notifiedCustomerIds = new Set<string>();
        for (const p of participantsWithBookings) {
          const bookingId =
            typeof p.booking_id === "string" && p.booking_id.length > 0 ? p.booking_id : null;
          const customerId =
            typeof p.customer_id === "string" && p.customer_id.trim().length > 0
              ? p.customer_id.trim()
              : null;
          if (!bookingId || !customerId || notifiedCustomerIds.has(customerId)) continue;
          notifiedCustomerIds.add(customerId);
          void notifyGroupParticipantBooking(bookingId, customerId, providerId);
        }
      }

      // Payment link is a per-participant tender: each guest pays their own
      // child booking, so the link goes out per child booking rather than once
      // for the group. Without this the review step offered "Payment link" and
      // then sent nothing.
      if (body?.payment_method === "payment_link") {
        const paymentLinkEnabled = await isFeatureEnabledServer(
          FEATURE_FLAG_KEYS.PAYMENT_LINK,
          tenantId ?? null,
        );
        if (!paymentLinkEnabled) {
          groupWarnings.push(
            "Payment link is disabled, so no links were sent. Collect payment another way.",
          );
        } else if (!shouldNotifyParticipants) {
          groupWarnings.push(
            "Payment links were not sent because participant notifications are turned off.",
          );
        } else {
          for (const p of participantsWithBookings) {
            const bookingId =
              typeof p.booking_id === "string" && p.booking_id.length > 0 ? p.booking_id : null;
            const customerId =
              typeof p.customer_id === "string" && p.customer_id.trim().length > 0
                ? p.customer_id.trim()
                : null;
            if (!bookingId || !customerId) continue;

            const { data: childBooking } = await admin
              .from("bookings")
              .select(
                "booking_number, currency, total_amount, total_paid, total_refunded, wallet_amount, gift_card_amount, payment_status",
              )
              .eq("id", bookingId)
              .maybeSingle();
            const child = (childBooking ?? {}) as Record<string, unknown>;

            const linkResult = await sendBookingPaymentLink(admin, {
              bookingId,
              bookingRef:
                (child.booking_number as string | null) || bookingId.slice(0, 8).toUpperCase(),
              customerId,
              tenantId: tenantId ?? null,
              source: "provider_group_booking_create",
              amounts: {
                totalAmount: Number(child.total_amount ?? 0),
                totalPaid: Number(child.total_paid ?? 0),
                totalRefunded: Number(child.total_refunded ?? 0),
                walletAmount: Number(child.wallet_amount ?? 0),
                giftCardAmount: Number(child.gift_card_amount ?? 0),
                currency: (child.currency as string | null) ?? undefined,
                paymentStatus: (child.payment_status as string | null) ?? null,
              },
            });
            groupWarnings.push(...linkResult.warnings);
          }
        }
      }
    }

    // Refetch with participants joined (include new service/pricing columns)
    const { data: fullBooking } = await admin
      .from("group_bookings")
      .select(
        "*, service_packages:package_id(id, name), booking_participants(id, participant_name, participant_email, participant_phone, is_primary_contact, service_id, service_name, price, duration_minutes, addons, notes, checked_in_at, checked_out_at)"
      )
      .eq("id", groupBooking.id)
      .single();

    const result = fullBooking || groupBooking;
    const at = result.scheduled_at ? new Date(result.scheduled_at) : null;
    const { timezone: responseTz } = await getProviderReportContext(admin, providerId);

    return successResponse(redactBookingCustomerContact({
      ...result,
      package_discount_amount: groupPackagePricing.packageDiscount,
      package_name:
        (Array.isArray((result as any).service_packages)
          ? (result as any).service_packages[0]?.name
          : (result as any).service_packages?.name) ?? null,
      ...wallClockPartsInTz(at, responseTz),
      participants: (result.booking_participants || []).map((p: any) => ({
        id: p.id,
        group_booking_id: result.id,
        client_name: p.participant_name || "—",
        client_email: p.participant_email,
        client_phone: p.participant_phone,
        service_id: p.service_id || "",
        service_name: p.service_name || "—",
        price: p.price || 0,
        duration_minutes: p.duration_minutes,
        addons: p.addons || [],
        notes: p.notes ?? null,
        checked_in: !!p.checked_in_at,
        checked_in_time: p.checked_in_at,
        checked_out: !!p.checked_out_at,
        checked_out_time: p.checked_out_at,
      })),
      // Per-participant loops can raise the same warning many times over.
      ...(groupWarnings.length > 0 ? { _warnings: Array.from(new Set(groupWarnings)) } : {}),
    }, canViewClients));
  } catch (error) {
    return handleApiError(error, "Failed to create group booking");
  }
}
