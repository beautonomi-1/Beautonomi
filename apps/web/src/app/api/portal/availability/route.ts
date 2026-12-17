import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { successResponse, handleApiError } from "@/lib/supabase/api-helpers";
import { validatePortalToken } from "@/lib/portal/token";
import { loadAvailabilityConstraints } from "@/lib/availability/load-constraints";
import { calculateAvailableSlots } from "@/lib/availability/calculate-slots";
import {
  slicesFromBookingServiceRows,
  sumChainedBlockedMinutes,
} from "@/lib/booking-slot-math/blocked-window-minutes";
import { checkPortalRateLimit } from "@/lib/rate-limit/portal";
import { applyRateLimitHeaders } from "@/lib/rate-limit/headers";
import { normalizeProviderTimezone } from "@/lib/availability/time-utils";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { calculateTravelFeeForHold } from "@/lib/travel/calculateTravelFeeForHold";

/**
 * GET /api/portal/availability
 *
 * Get available time slots for rescheduling via portal token.
 * Uses loadAvailabilityConstraints + calculateAvailableSlots (not the public
 * book flow availability route). Duration includes service buffers so the
 * blocked span matches the booking flow.
 * Query params: token, date, travelBuffer (optional; at-home minutes — align with `/api/availability` + validateBooking)
 */
export async function GET(request: NextRequest) {
  const rate = await checkPortalRateLimit(request);
  const { allowed } = rate;
  if (!allowed) {
    const response = handleApiError(
      new Error("Rate limit exceeded"),
      "Too many requests. Please try again later.",
      "RATE_LIMITED",
      429
    );
    return applyRateLimitHeaders(response, {
      limit: 30,
      remaining: rate.remaining,
      retryAfterSeconds: rate.retryAfterSeconds,
    });
  }

  try {
    const { searchParams } = new URL(request.url);
    const token = searchParams.get("token");
    const date = searchParams.get("date");
    const travelBufferParam = parseInt(searchParams.get("travelBuffer") || "", 10);

    if (!token) {
      return handleApiError(
        new Error("Token required"),
        "Access token is required",
        "TOKEN_REQUIRED",
        400
      );
    }

    if (!date) {
      return successResponse({ date: "", slots: [] });
    }

    const supabase = await getSupabaseServer();
    const validation = await validatePortalToken(supabase, token);

    if (!validation.isValid || !validation.bookingId) {
      return handleApiError(
        new Error(validation.reason || "Invalid token"),
        validation.reason || "Invalid or expired access token",
        "INVALID_TOKEN",
        401
      );
    }

    const { data: booking, error: bookingError } = await supabase
      .from("bookings")
      .select(`
        id,
        provider_id,
        providers (timezone),
        location_id,
        location_type,
        booking_services (
          staff_id,
          duration_minutes,
          offerings (duration_minutes, buffer_minutes)
        )
      `)
      .eq("id", validation.bookingId)
      .single();

    if (bookingError || !booking) {
      return handleApiError(
        new Error("Booking not found"),
        "Booking not found",
        "NOT_FOUND",
        404
      );
    }

    const services = (booking.booking_services || []) as any[];
    const firstService = services[0];
    const staffId = firstService?.staff_id;

    if (!staffId) {
      return successResponse({ date, slots: [] });
    }

    const totalDuration = sumChainedBlockedMinutes(slicesFromBookingServiceRows(services)) || 60;

    const providerId = (booking as { provider_id?: string }).provider_id;
    const atHome = booking.location_type === "at_home";
    const locationId = atHome
      ? null
      : ((booking as { location_id?: string | null }).location_id ?? null);
    const providerTimeZone = normalizeProviderTimezone(
      (booking as { providers?: { timezone?: string | null } | null }).providers?.timezone ?? null,
    );

    const constraints = await loadAvailabilityConstraints(supabase, staffId, date, providerId, {
      excludeBookingId: validation.bookingId,
      publicCalendarParity:
        providerId && staffId
          ? {
              providerId,
              locationId,
              atHome,
              date,
              slotStaffId: staffId,
              staffIdsForTimeOff: [staffId],
              providerTimeZone,
            }
          : undefined,
    });
    let travelBuffer =
      booking.location_type === "at_home"
        ? Number.isFinite(travelBufferParam) && travelBufferParam >= 0
          ? Math.min(360, travelBufferParam)
          : 30
        : 0;
    if (booking.location_type === "at_home" && providerId) {
      const admin = getSupabaseAdmin();
      const { data: addr } = await admin
        .from("bookings")
        .select("address_line1, address_city, address_country, address_postal_code, address_latitude, address_longitude")
        .eq("id", validation.bookingId)
        .maybeSingle();
      const lat = Number(addr?.address_latitude);
      const lng = Number(addr?.address_longitude);
      if (Number.isFinite(lat) && Number.isFinite(lng)) {
        const quote = await calculateTravelFeeForHold(admin, providerId, {
          latitude: lat,
          longitude: lng,
          line1: addr?.address_line1 ?? undefined,
          city: addr?.address_city ?? undefined,
          country: addr?.address_country ?? undefined,
          postal_code: addr?.address_postal_code ?? undefined,
        });
        if (!quote.withinServiceArea) {
          return successResponse({ date, slots: [] });
        }
        if (quote.bufferMinutes != null) {
          travelBuffer = quote.bufferMinutes;
        }
      }
    }

    const slots = calculateAvailableSlots(constraints, totalDuration, date, {
      slotInterval: 15,
      travelBuffer,
      timezone: providerTimeZone ?? undefined,
    });

    return successResponse({ date, slots });
  } catch (error) {
    return handleApiError(error, "Failed to fetch availability");
  }
}
