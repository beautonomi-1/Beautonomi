import { NextRequest } from "next/server";
import { isUuidString, SYNTHETIC_PROVIDER_STAFF_PREFIX } from "@beautonomi/utils";
import {
  availabilitySlotsAsTimeSlots,
  computePublicSlugAvailabilitySlots,
} from "@/lib/availability/public-slug-availability-engine";
import { parseSyntheticProviderStaffId } from "@/lib/availability/load-constraints";
import { normalizeProviderTimezone } from "@/lib/availability/time-utils";
import { DEFAULT_BOOKING_DISPLAY_TIMEZONE } from "@/lib/bookings/display-invariants";
import {
  filterPublicSlotsByMinNotice,
  isDateBeyondMaxAdvance,
  loadEffectiveOnlineBookingWindows,
} from "@/lib/provider-booking/public-online-booking-windows";
import type { TimeSlot } from "@/lib/availability/types";
import {
  getProviderIdForUser,
  handleApiError,
  successResponse,
} from "@/lib/supabase/api-helpers";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { calculateTravelFeeForHold } from "@/lib/travel/calculateTravelFeeForHold";
import { parseCoordinateParams } from "@/lib/travel/parse-coordinate-params";
import { HOUSE_CALL_CONFIG } from "@/lib/config/house-call-config";
import {
  isStaffInLocationScope,
  listActiveServiceProviderStaffIdsForLocation,
  listPubliclyBookableStaffIdsForLocation,
  isStaffPubliclyBookableForProvider,
  resolveStaffLocationScope,
} from "@/lib/provider/staff-location-scope";

/**
 * GET /api/availability
 *
 * Available time slots for a staff member on a specific date.
 *
 * B12: this route now delegates to the same engine as the public-slug
 * availability endpoint (`/api/public/providers/[slug]/availability`) and the
 * portal reschedule endpoint (`/api/portal/availability`) via
 * {@link computePublicSlugAvailabilitySlots}. We flatten the shared
 * `AvailabilitySlot[]` contract back to the legacy `{ time, available }` shape
 * for existing callers (`/booking` step-calendar, mobile `AvailabilitySlotPicker`)
 * through {@link availabilitySlotsAsTimeSlots}. New callers should use
 * `/api/public/providers/[slug]/availability` directly (ISO start/end + staff_id).
 *
 * Query params: staffId, providerId, date, mode, duration, travelBuffer,
 *   avoidGaps (unused — now honoured via providerSettings.avoidGaps),
 *   excludeHoldId, locationId, excludeBookingId.
 *
 * **`staffId=any` (or omitted):** returns **no slots** unless **`providerId`** (provider UUID)
 * is passed — then slots are the **union** of availability across active staff
 * (or the synthetic solo `provider-{uuid}` staff when the provider has no
 * `provider_staff` rows), matching the public slug endpoint.
 */
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const staffIdRaw = searchParams.get("staffId");
    const providerIdParam = searchParams.get("providerId")?.trim() || undefined;
    const date = searchParams.get("date");
    const mode = searchParams.get("mode") || "salon";
    const duration = parseInt(searchParams.get("duration") || "60", 10);
    const travelBuffer = parseInt(searchParams.get("travelBuffer") || "0", 10);
    const excludeHoldId =
      searchParams.get("excludeHoldId")?.trim() || undefined;
    const excludeBookingId =
      searchParams.get("exclude_booking_id")?.trim() || undefined;
    const locationId =
      mode === "mobile" ? undefined : searchParams.get("locationId")?.trim() || undefined;
    const audiencePublic = searchParams.get("audience")?.trim() === "public";

    if (!date) {
      return successResponse({ date, slots: [] });
    }

    const supabase = await getSupabaseServer();
    if (!supabase) {
      return handleApiError(
        new Error("Database connection failed"),
        "Failed to connect to database",
      );
    }

    let authenticatedProviderId: string | null = null;
    try {
      const {
        data: { user },
      } = await supabase.auth.getUser();
      if (user) {
        authenticatedProviderId = await getProviderIdForUser(user.id, supabase);
      }
    } catch {
      // Auth is optional — swallow errors and continue as public
    }

    const staffIdTrim = staffIdRaw?.trim() ?? "";
    const wantsAnyStaff = !staffIdTrim || staffIdTrim === "any";

    // Resolve the provider id the shared engine needs. For explicit staff ids
    // we look up the provider row so settings (avoid_gaps, timezone) and
    // calendar-parity data are honoured. For any-staff requests the caller
    // must pass providerId (same rule as before).
    let providerIdForEngine: string | undefined = providerIdParam;
    if (!providerIdForEngine && !wantsAnyStaff) {
      const synthetic = parseSyntheticProviderStaffId(staffIdTrim);
      if (synthetic) {
        providerIdForEngine = synthetic;
      } else if (!staffIdTrim.startsWith(SYNTHETIC_PROVIDER_STAFF_PREFIX)) {
        const admin = getSupabaseAdmin();
        const { data: staffRow } = await admin
          .from("provider_staff")
          .select("provider_id")
          .eq("id", staffIdTrim)
          .maybeSingle();
        providerIdForEngine = staffRow?.provider_id ?? undefined;
      }
    }

    // Any-staff requires providerId (same contract as before).
    if (wantsAnyStaff && (!providerIdForEngine || !isUuidString(providerIdForEngine))) {
      return successResponse({ date, slots: [] });
    }

    let activeStaffRows: Array<{ id: string }> = [];
    const adminForScope = getSupabaseAdmin();
    if (!wantsAnyStaff && providerIdForEngine && locationId && staffIdTrim) {
      const scope = await resolveStaffLocationScope(
        adminForScope,
        providerIdForEngine,
        locationId,
      );
      if (!isStaffInLocationScope(staffIdTrim, scope)) {
        return successResponse({ date, slots: [] });
      }
    }

    if (!providerIdForEngine) {
      // No provider context available — the shared engine requires it.
      return successResponse({ date, slots: [] });
    }

    // §Release-audit 2026-04: load the provider's IANA timezone so slot
    // instants are correctly anchored to the provider's wall clock rather
    // than the server's TZ. Without this the engine emits HH:MM as if UTC,
    // and the booking flow's `parseSelectedDatetimeInProviderTz` then
    // interprets that HH:MM as provider-local — shifting the instant and
    // triggering "invalid time / slot taken" in non-UTC deployments.
    let providerTimeZone: string | null = null;
    let providerTimeZoneRaw: string | null = null;
    try {
      const admin = getSupabaseAdmin();
      const { data: providerRow } = await admin
        .from("providers")
        .select("timezone")
        .eq("id", providerIdForEngine)
        .maybeSingle();
      providerTimeZoneRaw = (providerRow as { timezone?: string | null } | null)?.timezone ?? null;
      // `normalizeProviderTimezone` maps common offset forms (e.g. "GMT+2" →
      // "Etc/GMT-2"). If the provider has no usable timezone, use the same SA
      // marketplace default as `combineDateAndTime`; otherwise `public_slots`
      // would be generated in Africa/Johannesburg while legacy `slots[].time`
      // labels were recovered as raw UTC, creating the visible +2h/-2h drift.
      const normalizedProviderTimeZone = normalizeProviderTimezone(providerTimeZoneRaw);
      providerTimeZone = normalizedProviderTimeZone ?? DEFAULT_BOOKING_DISPLAY_TIMEZONE;
      if (providerTimeZoneRaw && !normalizedProviderTimeZone) {
        console.warn(
          `[availability] provider ${providerIdForEngine} has invalid timezone ` +
            `"${providerTimeZoneRaw}"; falling back to ${DEFAULT_BOOKING_DISPLAY_TIMEZONE}. ` +
            `Update providers.timezone to an IANA identifier (e.g. Africa/Johannesburg).`
        );
      }
    } catch {
      providerTimeZone = DEFAULT_BOOKING_DISPLAY_TIMEZONE;
    }

    if (wantsAnyStaff && providerIdForEngine) {
      const scopedIds = audiencePublic
        ? await listPubliclyBookableStaffIdsForLocation(
            adminForScope,
            providerIdForEngine,
            locationId,
            providerTimeZone,
          )
        : await listActiveServiceProviderStaffIdsForLocation(
            adminForScope,
            providerIdForEngine,
            locationId,
          );
      activeStaffRows = scopedIds.map((id) => ({ id }));
    } else if (
      audiencePublic &&
      !wantsAnyStaff &&
      providerIdForEngine &&
      staffIdTrim &&
      !staffIdTrim.startsWith(SYNTHETIC_PROVIDER_STAFF_PREFIX)
    ) {
      const bookable = await isStaffPubliclyBookableForProvider(
        adminForScope,
        staffIdTrim,
        providerIdForEngine,
        providerTimeZone,
      );
      if (!bookable) {
        return successResponse({ date, slots: [] });
      }
    }

    const adminForWindows = getSupabaseAdmin();
    const onlineWindows = await loadEffectiveOnlineBookingWindows(
      adminForWindows,
      providerIdForEngine,
    );
    const effectiveMaxAdvance = onlineWindows.maxAdvanceDays;

    // Max-advance guard (provider business-day math).
    if (isDateBeyondMaxAdvance(date, effectiveMaxAdvance, providerTimeZone)) {
      return successResponse({ date, slots: [] });
    }

    const serviceIdParamEarly = searchParams.get("service_id")?.trim() || null;
    const serviceIdsParamEarly = searchParams.get("service_ids");
    const orderedOfferingIdsEarly =
      serviceIdsParamEarly
        ?.split(",")
        .map((s) => s.trim())
        .filter(Boolean) ?? [];
    const offeringFilterIdsEarly =
      orderedOfferingIdsEarly.length > 0
        ? orderedOfferingIdsEarly
        : serviceIdParamEarly
          ? [serviceIdParamEarly]
          : [];
    if (
      offeringFilterIdsEarly.length > 0 &&
      wantsAnyStaff &&
      activeStaffRows.length > 0
    ) {
      const { staffIdsEligibleForOfferings } = await import(
        "@/lib/provider/staff-ids-eligible-for-offerings"
      );
      const eligible = await staffIdsEligibleForOfferings(
        adminForScope,
        activeStaffRows.map((s) => s.id),
        offeringFilterIdsEarly,
      );
      const allowed = new Set(eligible);
      activeStaffRows = activeStaffRows.filter((s) => allowed.has(s.id));
    }

    const houseCall = mode === "mobile";
    let travelBufferMinutes =
      houseCall && Number.isFinite(travelBuffer) && travelBuffer >= 0
        ? Math.min(360, travelBuffer)
        : houseCall
          ? HOUSE_CALL_CONFIG.DEFAULT_TRAVEL_BUFFER_MINUTES
          : 0;
    if (houseCall && providerIdForEngine) {
      const coords = parseCoordinateParams(
        searchParams.get("latitude") ?? searchParams.get("lat"),
        searchParams.get("longitude") ?? searchParams.get("lng"),
      );
      if (coords) {
        const quote = await calculateTravelFeeForHold(getSupabaseAdmin(), providerIdForEngine, {
          latitude: coords.latitude,
          longitude: coords.longitude,
          line1: searchParams.get("address_line1") ?? undefined,
          city: searchParams.get("city") ?? undefined,
          country: searchParams.get("country") ?? undefined,
          postal_code: searchParams.get("postal_code") ?? undefined,
        });
        if (!quote.withinServiceArea) {
          return successResponse({
            date,
            slots: [],
            public_slots: [],
            travel_quote_code: quote.errorCode ?? "OUTSIDE_SERVICE_AREA",
          });
        }
        if (quote.bufferMinutes != null) travelBufferMinutes = quote.bufferMinutes;
      }
    }

    let publicSlots = await computePublicSlugAvailabilitySlots({
      supabase,
      providerId: providerIdForEngine,
      date,
      totalBlockedMinutes: Number.isFinite(duration) && duration > 0 ? duration : 60,
      travelBufferMinutes,
      locationId: locationId ?? null,
      atHome: mode === "mobile",
      staffIdParam: wantsAnyStaff ? "any" : staffIdTrim,
      activeStaffRows,
      excludeHoldId,
      excludeBookingId,
      providerTimeZone,
    });

    publicSlots = filterPublicSlotsByMinNotice(publicSlots, onlineWindows.minNoticeMinutes);

    // §Release-audit 2026-04: resource filtering parity. When the caller
    // passed service_ids / service_id we run the same resource-availability
    // filter as the slug route so required-resource slots are marked/dropped
    // consistently.
    const serviceIdParam = searchParams.get("service_id")?.trim() || null;
    const serviceIdsParam = searchParams.get("service_ids");
    const orderedOfferingIds =
      serviceIdsParam
        ?.split(",")
        .map((s) => s.trim())
        .filter(Boolean) ?? [];
    const partyOfferingIds = (searchParams.get("participant_services") ?? "")
      .split(",")
      .flatMap((person) => person.split("|").map((id) => id.trim()).filter(Boolean));
    const resourceCheckOfferingIds = [
      ...new Set([
        ...(orderedOfferingIds.length > 0 ? orderedOfferingIds : serviceIdParam ? [serviceIdParam] : []),
        ...partyOfferingIds,
      ]),
    ];

    if (resourceCheckOfferingIds.length > 0 && publicSlots.length > 0) {
      const admin = getSupabaseAdmin();
      const { data: ownedOfferings } = await admin
        .from("offerings")
        .select("id")
        .eq("provider_id", providerIdForEngine)
        .in("id", resourceCheckOfferingIds);
      const validOfferingIds = (ownedOfferings || []).map((o: { id: string }) => o.id);
      if (validOfferingIds.length > 0) {
        const {
          getActiveOfferingResourceLinks,
          resolveBookingResourceIds,
          checkResourceAvailability,
          parseParticipantServicesParam,
          seatCountsForParticipantOfferings,
          linksForVisitMode,
        } = await import("@/lib/resources/assignment");
        const resourceLinks = linksForVisitMode(
          await getActiveOfferingResourceLinks(admin, validOfferingIds),
          mode,
        );
        const resourceIds = resolveBookingResourceIds(resourceLinks);
        const partySeats = seatCountsForParticipantOfferings(
          parseParticipantServicesParam(searchParams.get("participant_services")),
          resourceLinks,
        );
        if (resourceIds.length > 0) {
          const filtered = [] as typeof publicSlots;
          for (const slot of publicSlots) {
            const startAt = new Date(slot.start);
            const endAt = new Date(slot.end);
            const check = await checkResourceAvailability(
              admin,
              resourceIds,
              startAt,
              endAt,
              undefined,
              undefined,
              partySeats,
            );
            if (check.available) {
              filtered.push(slot);
            } else {
              filtered.push({ ...slot, is_available: false });
            }
          }
          publicSlots = filtered;
        }
      }
    }

    const slots: TimeSlot[] = availabilitySlotsAsTimeSlots(publicSlots, providerTimeZone);

    const response: Record<string, unknown> = {
      date,
      slots,
      // §Release-audit 2026-04: surface the full public slot shape so the web
      // booking flow can carry ISO start/end through state instead of
      // re-deriving an instant from the HH:MM label (which historically
      // double-translated the timezone).
      public_slots: publicSlots,
      provider_timezone: providerTimeZone,
    };

    if (authenticatedProviderId) {
      response.provider_context = {
        provider_id: authenticatedProviderId,
        is_own_staff: true,
        slot_count: slots.length,
      };
    }

    return successResponse(response);
  } catch (error) {
    console.error("Error calculating availability:", error);
    return handleApiError(error, "Failed to fetch availability");
  }
}
