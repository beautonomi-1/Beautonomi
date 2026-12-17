import { NextRequest, NextResponse } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { getBookingsAdminClient } from "@/lib/bookings/bookings-admin-write";
import {
  getProviderIdForUser,
  successResponse,
  notFoundResponse,
  handleApiError,
  errorResponse,
} from "@/lib/supabase/api-helpers";
import { requirePermission } from "@/lib/auth/requirePermission";
import { assertProviderUserCanAccessBookingBranch } from "@/lib/provider-booking/booking-branch-access";
import type { Booking } from "@/types/beautonomi";
import { assertCalendarScopeAllowsBooking } from "@/lib/auth/calendar-scope";
import { holdRequiredRoomsForScheduledVisit } from "@/lib/provider-waiting-room/seat-waiting-client";

/**
 * POST /api/provider/bookings/[id]/start-service
 *
 * Mark service as started (after OTP verification for at-home bookings).
 *
 * Requires `edit_appointments`, matching the booking-detail UI action gate.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const permissionCheck = await requirePermission("edit_appointments", request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;

    const supabase = await getSupabaseServer(request);
    const { id } = await params;

    // Proxy group:UUID ids to the group-bookings endpoint (status → started).
    if (id.startsWith("group:")) {
      const groupId = id.slice("group:".length);
      const groupUrl = new URL(`/api/provider/group-bookings/${groupId}`, request.url);
      groupUrl.searchParams.set("action", "start_service");
      return NextResponse.redirect(groupUrl, 307);
    }

    // Get provider ID
    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const scopeGate = await assertCalendarScopeAllowsBooking(supabase, user.id, providerId, id, request);
    if (scopeGate.allowed === false) return scopeGate.response;

    // Get booking
    const { data: booking, error: bookingError } = await supabase
      .from("bookings")
      .select("*")
      .eq("id", id)
      .eq("provider_id", providerId)
      .single();

    if (bookingError || !booking) {
      return notFoundResponse("Booking not found");
    }

    const supabaseAdminBranch = getSupabaseAdmin();
    const branchAccess = await assertProviderUserCanAccessBookingBranch(
      supabaseAdminBranch,
      user.id,
      user.role,
      providerId,
      (booking as { location_id?: string | null }).location_id ?? null
    );
    if (branchAccess.allowed === false) {
      return errorResponse(branchAccess.message, "FORBIDDEN", 403);
    }

    const bookingData = booking as any;
    const startBody = await request.json().catch(() => ({} as Record<string, unknown>));
    const suppressCustomerNotice = startBody.suppress_customer_notice === true;

    // For at-home bookings, check if verification was required and completed
    if (bookingData.location_type === "at_home") {
      // If OTP or QR code exists but not verified, require verification
      // If neither exists (simple confirmation mode), allow service start
      const hasVerificationMethod = bookingData.arrival_otp || bookingData.qr_code_data;
      if (hasVerificationMethod && !bookingData.arrival_otp_verified && !bookingData.qr_code_verified) {
        return errorResponse(
          "Customer must verify provider arrival by PIN or QR before starting service.",
          "VERIFICATION_NOT_COMPLETE",
          400,
          {
            location_type: bookingData.location_type,
            current_stage: bookingData.current_stage,
            arrival_otp_verified: bookingData.arrival_otp_verified === true,
            qr_code_verified: bookingData.qr_code_verified === true,
          },
        );
      }
    }

    // Ready status (confirmed) or at-home arrived stage
    if (
      bookingData.status !== "confirmed" &&
      bookingData.status !== "waiting" &&
      bookingData.status !== "checked_in" &&
      bookingData.current_stage !== "provider_arrived"
    ) {
      return errorResponse(
        "Booking must be confirmed, checked in, or marked arrived before service can start.",
        bookingData.location_type === "at_home" ? "HOUSECALL_STAGE_REQUIRED" : "INVALID_STATUS_TRANSITION",
        400,
        {
          current_status: bookingData.status,
          current_stage: bookingData.current_stage,
          location_type: bookingData.location_type,
          allowed_statuses: ["confirmed", "waiting", "checked_in"],
          allowed_stage: "provider_arrived",
        },
      );
    }

    const bookingsAdminForRooms = getBookingsAdminClient();
    const roomHold = await holdRequiredRoomsForScheduledVisit(bookingsAdminForRooms, id);
    if (!roomHold.ok) {
      return errorResponse(roomHold.message, roomHold.code, roomHold.status);
    }

    // Create booking event
    const { error: eventError } = await supabase
      .from("booking_events")
      .insert({
        booking_id: id,
        event_type: "service_started",
        event_data: {
          started_at: new Date().toISOString(),
        },
        created_by: user.id,
      });

    if (eventError) {
      console.error("Error creating booking event:", eventError);
    }

    // Update booking with version bump
    const currentVersion = (bookingData as { version?: number }).version || 0;
    const bookingsAdmin = getBookingsAdminClient();
    const { data: updatedRows, error: updateError } = await bookingsAdmin
      .from("bookings")
      .update({
        status: "in_progress",
        current_stage: "service_started",
        started_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        version: currentVersion + 1,
      })
      .eq("id", id)
      .eq("provider_id", providerId)
      .eq("version", currentVersion)
      .select("id");

    if (updateError) {
      throw updateError;
    }
    if (!updatedRows?.length) {
      return errorResponse(
        "Booking was modified by another user. Please refresh and try again.",
        "CONFLICT",
        409
      );
    }

    // Fetch updated booking
    const { data: updatedBooking } = await supabase
      .from("bookings")
      .select("*")
      .eq("id", id)
      .single();

    // §Release-audit 2026-04: let the customer know the service has begun.
    // Fire-and-forget — notification failure must not break the provider's
    // start-service action.
    if (!suppressCustomerNotice) {
      try {
        const { sendServiceStartedNotification } = await import(
          "@/lib/bookings/notifications"
        );
        await sendServiceStartedNotification(id);
      } catch (notifyErr) {
        console.error("[start-service] notification failed:", notifyErr);
      }
    }

    return successResponse({
      booking: updatedBooking as Booking,
      message: "Service started successfully",
    });
  } catch (error) {
    return handleApiError(error, "Failed to start service");
  }
}
