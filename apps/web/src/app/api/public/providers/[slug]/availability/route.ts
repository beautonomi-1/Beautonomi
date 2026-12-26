import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { requirePublicTenant } from "@/lib/tenant/require-public-tenant";
import type { AvailabilitySlot } from "@/types/beautonomi";
import {
  publicSlugSpanParamsFromSlices,
  type OfferingTimingSlice,
} from "@/lib/booking-slot-math/blocked-window-minutes";
import { computePublicSlugAvailabilitySlots } from "@/lib/availability/public-slug-availability-engine";
import { normalizeProviderTimezone } from "@/lib/availability/time-utils";
import { DEFAULT_BOOKING_DISPLAY_TIMEZONE } from "@/lib/bookings/display-invariants";
import {
  filterPublicSlotsByMinNotice,
  isDateBeyondMaxAdvance,
  loadEffectiveOnlineBookingWindows,
} from "@/lib/provider-booking/public-online-booking-windows";
import {
  isStaffInLocationScope,
  listPubliclyBookableStaffIdsForLocation,
  isStaffPubliclyBookableForProvider,
  resolveStaffLocationScope,
} from "@/lib/provider/staff-location-scope";
import { calculateTravelFeeForHold } from "@/lib/travel/calculateTravelFeeForHold";
import { parseCoordinateParams } from "@/lib/travel/parse-coordinate-params";
import { HOUSE_CALL_CONFIG } from "@/lib/config/house-call-config";

/**
 * GET /api/public/providers/[slug]/availability
 *
 * Get available time slots for the public book flow (express/online booking).
 * Accepts duration_minutes and buffer_minutes so multi-service and group
 * bookings can pass total span. Optional `service_ids` (comma-separated UUIDs)
 * unions required resources across offerings for multi-service carts; when omitted,
 * `service_id` alone is used for resource rules.
 * Uses the same engine as portal and `/api/availability`:
 * `loadAvailabilityConstraints` + `calculateAvailableSlots` (see /api/portal/availability).
 * Applies provider online-booking min-notice / max-advance windows when listing slots.
 * Optional `travel_buffer_minutes` (at-home) is passed through like `/api/availability`.
 *
 * When `service_ids` (comma-separated offering UUIDs) is present, **duration_minutes** and
 * **buffer_minutes** are recomputed server-side from `offerings` in query order using
 * {@link publicSlugSpanParamsFromSlices} so the blocked window matches `validateBooking` /
 * `sumChainedBlockedMinutes` (client params are ignored for that split when all ids resolve).
 */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ slug: string }> }
) {
  try {
    const tenantRes = await requirePublicTenant(request);
    if (tenantRes instanceof Response) return tenantRes;
    const { tenantId } = tenantRes;

    const supabase = getSupabaseAdmin();
    const rawSlug = (await params).slug;
    let slug: string;
    try { slug = decodeURIComponent(rawSlug); } catch { slug = rawSlug; }
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(slug);
    const { searchParams } = new URL(request.url);

    const date = searchParams.get("date");
    const serviceId = searchParams.get("service_id");
    const staffId = searchParams.get("staff_id");
    const visitModeRaw = (searchParams.get("location_type") || searchParams.get("mode") || "").toLowerCase();
    const houseCall = visitModeRaw === "at_home" || visitModeRaw === "mobile";
    const locationId = houseCall ? null : searchParams.get("location_id");
    const paramDuration = searchParams.get("duration_minutes");
    const paramBuffer = searchParams.get("buffer_minutes");
    const addonDurationParam = parseInt(searchParams.get("addon_duration_minutes") || "0", 10);
    const excludeHoldId = searchParams.get("excludeHoldId")?.trim() || undefined;
    const excludeBookingId = searchParams.get("exclude_booking_id")?.trim() || undefined;

    if (!date) {
      return NextResponse.json(
        {
          data: null,
          error: {
            message: "Date parameter is required",
            code: "VALIDATION_ERROR",
          },
        },
        { status: 400 }
      );
    }

    // Use admin client to bypass RLS — consistent with the SSR profile loader
    const { data: provider, error: providerError } = await supabase
      .from("providers")
      .select("id, timezone")
      .eq("tenant_id", tenantId)
      .eq(isUuid ? "id" : "slug", slug)
      .maybeSingle();

    if (providerError || !provider) {
      return NextResponse.json(
        {
          data: null,
          error: {
            message: "Provider not found",
            code: "NOT_FOUND",
          },
        },
        { status: 404 }
      );
    }

    // Online booking windows from provider settings (fallback: public policy).
    const onlineWindows = await loadEffectiveOnlineBookingWindows(supabase, provider.id);
    const effectiveMaxAdvance = onlineWindows.maxAdvanceDays;

    // Duration and buffer: prefer authoritative chain from `service_ids` + DB; else query params; else single offering.
    let durationMinutes = paramDuration != null ? parseInt(paramDuration, 10) : NaN;
    let bufferMinutes = paramBuffer != null ? parseInt(paramBuffer, 10) : NaN;

    const serviceIdsParam = searchParams.get("service_ids");
    const orderedOfferingIds =
      serviceIdsParam
        ?.split(",")
        .map((s) => s.trim())
        .filter(Boolean) ?? [];

    if (orderedOfferingIds.length > 0) {
      const { data: offRows, error: offErr } = await supabase
        .from("offerings")
        .select("id, duration_minutes, buffer_minutes, is_active")
        .eq("provider_id", provider.id)
        .eq("is_active", true)
        .in("id", orderedOfferingIds);

      if (!offErr && offRows?.length) {
        const byId = new Map(offRows.map((o) => [o.id, o]));
        const slices: OfferingTimingSlice[] = [];
        let allResolved = true;
        for (const oid of orderedOfferingIds) {
          const o = byId.get(oid);
          if (!o) {
            allResolved = false;
            break;
          }
          slices.push({
            durationMinutes: Number(o.duration_minutes) || 60,
            bufferAfterMinutes: Math.max(0, Number(o.buffer_minutes) || 0),
          });
        }
        if (allResolved && slices.length === orderedOfferingIds.length) {
          const span = publicSlugSpanParamsFromSlices(slices);
          durationMinutes = span.durationMinutes;
          bufferMinutes = span.bufferMinutes;
        }
      }
    }

    if (serviceId) {
      const { data: offering, error: offeringError } = await supabase
        .from("offerings")
        .select("id, provider_id, duration_minutes, buffer_minutes, is_active")
        .eq("id", serviceId)
        .single();
      if (!offeringError && offering && offering.provider_id === provider.id && offering.is_active) {
        if (Number.isNaN(durationMinutes) || durationMinutes <= 0)
          durationMinutes = Number(offering.duration_minutes) || 60;
        // Always use the authoritative DB buffer when a service_id is resolved so the
        // listing engine and validate-booking agree on the effective segment end.
        // Client-supplied buffer_minutes is only trusted when no offering can be resolved
        // (e.g. custom multi-service params without a leading service_id).
        bufferMinutes = Number(offering.buffer_minutes) || 0;
      }
    }
    if (Number.isNaN(durationMinutes) || durationMinutes <= 0) durationMinutes = 60;
    if (Number.isNaN(bufferMinutes) || bufferMinutes < 0) bufferMinutes = 0;
    const addonDurationMinutes =
      Number.isFinite(addonDurationParam) && addonDurationParam > 0
        ? Math.min(24 * 60, addonDurationParam)
        : 0;
    durationMinutes += addonDurationMinutes;

    const anyoneMode =
      staffId === "any" ||
      staffId === "" ||
      (typeof staffId === "string" && staffId.startsWith("provider-"));

    const rawProviderTimeZone =
      typeof (provider as { timezone?: string | null }).timezone === "string"
        ? (provider as { timezone?: string | null }).timezone
        : null;
    const normalizedProviderTimeZone = normalizeProviderTimezone(rawProviderTimeZone);
    const providerTimeZone = normalizedProviderTimeZone ?? DEFAULT_BOOKING_DISPLAY_TIMEZONE;
    if (rawProviderTimeZone && !normalizedProviderTimeZone) {
      console.warn(
        `[public-availability] provider ${provider.id} has invalid timezone ` +
          `"${rawProviderTimeZone}"; falling back to ${DEFAULT_BOOKING_DISPLAY_TIMEZONE}.`
      );
    }

    let staffList: Array<{ id: string }> = [] as Array<{ id: string }>;
    if (anyoneMode) {
      const scopedIds = await listPubliclyBookableStaffIdsForLocation(
        supabase,
        provider.id,
        locationId,
        providerTimeZone,
      );
      staffList = scopedIds.map((id) => ({ id })).sort((a, b) => a.id.localeCompare(b.id));
    } else if (staffId && !staffId.startsWith("provider-")) {
      if (locationId) {
        const scope = await resolveStaffLocationScope(supabase, provider.id, locationId);
        if (!isStaffInLocationScope(staffId, scope)) {
          return NextResponse.json({ data: { slots: [] }, error: null });
        }
      }
      const bookable = await isStaffPubliclyBookableForProvider(
        supabase,
        staffId,
        provider.id,
        providerTimeZone,
      );
      if (!bookable) {
        return NextResponse.json({ data: { slots: [] }, error: null });
      }
    }

    if (isDateBeyondMaxAdvance(date, effectiveMaxAdvance, providerTimeZone)) {
      return NextResponse.json({ data: { slots: [] }, error: null });
    }

    const totalBlockedMinutes = durationMinutes + bufferMinutes;
    const travelBufferParam = parseInt(searchParams.get("travel_buffer_minutes") || "", 10);
    let travelBufferMinutes =
      Number.isFinite(travelBufferParam) && travelBufferParam >= 0
        ? Math.min(360, travelBufferParam)
        : houseCall
          ? HOUSE_CALL_CONFIG.DEFAULT_TRAVEL_BUFFER_MINUTES
          : 0;
    if (houseCall) {
      const coords = parseCoordinateParams(
        searchParams.get("latitude") ?? searchParams.get("lat"),
        searchParams.get("longitude") ?? searchParams.get("lng"),
      );
      if (coords) {
        const quote = await calculateTravelFeeForHold(supabase, provider.id, {
          latitude: coords.latitude,
          longitude: coords.longitude,
          line1: searchParams.get("address_line1") ?? undefined,
          city: searchParams.get("city") ?? undefined,
          country: searchParams.get("country") ?? undefined,
          postal_code: searchParams.get("postal_code") ?? undefined,
        });
        if (!quote.withinServiceArea) {
          return NextResponse.json(
            {
              data: { slots: [] },
              error: {
                message: "This address is outside the provider's service area.",
                code: quote.errorCode ?? "OUTSIDE_SERVICE_AREA",
              },
            },
            { status: quote.errorCode === "SERVICE_UNAVAILABLE" ? 503 : 200 },
          );
        }
        travelBufferMinutes = Number(quote.bufferMinutes ?? travelBufferMinutes);
      }
    }

    const offeringFilterIds =
      orderedOfferingIds.length > 0
        ? orderedOfferingIds
        : serviceId
          ? [serviceId]
          : [];
    if (offeringFilterIds.length > 0 && staffList.length > 0) {
      const { staffIdsEligibleForOfferings } = await import(
        "@/lib/provider/staff-ids-eligible-for-offerings"
      );
      const eligible = await staffIdsEligibleForOfferings(
        supabase,
        staffList.map((s) => s.id),
        offeringFilterIds,
      );
      const allowed = new Set(eligible);
      staffList = staffList.filter((s) => allowed.has(s.id));
    }

    let slots = await computePublicSlugAvailabilitySlots({
      supabase,
      providerId: provider.id,
      date,
      totalBlockedMinutes,
      travelBufferMinutes,
      locationId: locationId || null,
      atHome: houseCall,
      staffIdParam: staffId,
      activeStaffRows: staffList,
      excludeHoldId,
      excludeBookingId,
      providerTimeZone,
    });

    slots = filterPublicSlotsByMinNotice(slots, onlineWindows.minNoticeMinutes);

    // Filter by resource availability: union required resources across offerings (multi-service).
    // Include at-home travel buffer in the occupancy window so resource checks match staff conflict windows.
    const partyOfferingIds = (searchParams.get("participant_services") ?? "")
      .split(",")
      .flatMap((person) => person.split("|").map((id) => id.trim()).filter(Boolean));
    const resourceCheckOfferingIds = [
      ...new Set([
        ...(orderedOfferingIds.length > 0 ? orderedOfferingIds : serviceId ? [serviceId] : []),
        ...partyOfferingIds,
      ]),
    ];

    if (resourceCheckOfferingIds.length > 0 && slots.length > 0) {
      const { data: ownedOfferings } = await supabase
        .from("offerings")
        .select("id")
        .eq("provider_id", provider.id)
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
        const visitMode = searchParams.get("location_type") || searchParams.get("mode") || "salon";
        const resourceLinks = linksForVisitMode(
          await getActiveOfferingResourceLinks(supabase, validOfferingIds),
          visitMode,
        );
        const resourceIds = resolveBookingResourceIds(resourceLinks);
        const partySeats = seatCountsForParticipantOfferings(
          parseParticipantServicesParam(searchParams.get("participant_services")),
          resourceLinks,
        );
        if (resourceIds.length > 0) {
          const availableSlots: AvailabilitySlot[] = [];
          for (const slot of slots) {
            const startAt = new Date(slot.start);
            const endAt = new Date(new Date(slot.end).getTime() + travelBufferMinutes * 60000);
            const check = await checkResourceAvailability(
              supabase,
              resourceIds,
              startAt,
              endAt,
              undefined,
              undefined,
              partySeats,
            );
            if (check.available) {
              availableSlots.push(slot);
            } else {
              availableSlots.push({ ...slot, is_available: false });
            }
          }
          slots = availableSlots;
        }
      }
    }

    return NextResponse.json({
      data: {
        slots: slots,
      },
      error: null,
    });
  } catch (error) {
    console.error("Unexpected error in /api/public/providers/[slug]/availability:", error);
    return NextResponse.json(
      {
        data: null,
        error: {
          message: "Failed to fetch availability",
          code: "INTERNAL_ERROR",
        },
      },
      { status: 500 }
    );
  }
}
