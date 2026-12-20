import { NextRequest } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { getProviderIdForUser, successResponse, notFoundResponse, handleApiError, errorResponse } from "@/lib/supabase/api-helpers";
import { requirePermission } from "@/lib/auth/requirePermission";
import { assertCalendarScopeAllowsBooking } from "@/lib/auth/calendar-scope";
import { hasPermission } from "@/lib/auth/permissions";
import { redactBookingCustomerContact } from "@/lib/provider/redact-booking-customer-contact";
import { z } from "zod";
import {
  mapBookingEmbedToWaitingRoomEntry,
  WAITING_ROOM_BOOKING_SELECT,
  type WaitingRoomBookingEmbedRow,
} from "@/lib/provider-waiting-room/booking-to-waiting-room-entry";
import {
  deductBookingRetailStock,
  restoreBookingRetailStock,
  lineUpBookingStockWithSavedStatus,
  type BookingRetailStockLine,
} from "@/lib/bookings/deduct-booking-retail-stock";
import { returnPackageSessionAfterCancel } from "@/lib/bookings/return-package-session-after-cancel";
import { seatWaitingClient } from "@/lib/provider-waiting-room/seat-waiting-client";
import { releaseFinishedVisitTail } from "@/lib/bookings/release-finished-visit-tail";

const updateWaitingRoomEntrySchema = z.object({
  status: z.enum(["waiting", "in_service", "completed", "left"]).optional(),
  estimated_wait_time: z.number().optional(),
  position: z.number().optional(),
  notes: z.string().optional(),
});

/**
 * GET /api/provider/waiting-room/[id]
 * Get a specific waiting room entry (by appointment/booking ID)
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const permissionCheck = await requirePermission("view_calendar", request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const canViewClients =
      user.role === "superadmin" ||
      (await hasPermission(user.id, "view_clients", undefined, request));
    const supabase = getSupabaseAdmin();
    const { id } = await params;
    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }
    const scopeGate = await assertCalendarScopeAllowsBooking(supabase, user.id, providerId, id, request);
    if (scopeGate.allowed === false) return scopeGate.response;

    const { data: booking, error } = await supabase
      .from("bookings")
      .select(WAITING_ROOM_BOOKING_SELECT)
      .eq("id", id)
      .eq("provider_id", providerId)
      .single();

    if (error || !booking) {
      return notFoundResponse("Waiting room entry not found");
    }

    const row = booking as unknown as WaitingRoomBookingEmbedRow;
    return successResponse(redactBookingCustomerContact(mapBookingEmbedToWaitingRoomEntry(row), canViewClients));
  } catch (error) {
    return handleApiError(error, "Failed to fetch waiting room entry");
  }
}

/**
 * PATCH /api/provider/waiting-room/[id]
 * Update waiting room entry status (updates the booking status)
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const permissionCheck = await requirePermission("edit_appointments", request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const canViewClients =
      user.role === "superadmin" ||
      (await hasPermission(user.id, "view_clients", undefined, request));
    const supabase = getSupabaseAdmin();
    const { id } = await params;
    const body = await request.json();

    const validationResult = updateWaitingRoomEntrySchema.safeParse(body);
    if (!validationResult.success) {
      return errorResponse(
        "Validation failed",
        "VALIDATION_ERROR",
        400,
        validationResult.error.issues
      );
    }

    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }
    const scopeGate = await assertCalendarScopeAllowsBooking(supabase, user.id, providerId, id, request);
    if (scopeGate.allowed === false) return scopeGate.response;

    // Verify booking belongs to provider
    const { data: booking } = await supabase
      .from("bookings")
      .select("id, status, checked_in_time")
      .eq("id", id)
      .eq("provider_id", providerId)
      .single();

    if (!booking) {
      return notFoundResponse("Waiting room entry not found");
    }

    // Map waiting room status to booking status
    let bookingStatus = booking.status;
    if (validationResult.data.status === "in_service") {
      bookingStatus = "in_progress";
    } else if (validationResult.data.status === "completed") {
      bookingStatus = "completed";
    } else if (validationResult.data.status === "waiting") {
      bookingStatus = "waiting";
    }

    // Update booking
    const updateData: any = {
      status: bookingStatus,
    };

    // If marking as in service and not already checked in, set checked_in_time
    if (validationResult.data.status === "in_service" && !booking.checked_in_time) {
      updateData.checked_in_time = new Date().toISOString();
    }

    if (validationResult.data.status === "in_service" && booking.status !== "in_progress") {
      const seat = await seatWaitingClient(supabase, { bookingId: id, providerId });
      if (!seat.ok) return errorResponse(seat.message, seat.code, seat.status);
      if (seat.scheduledAt) updateData.scheduled_at = seat.scheduledAt;
    }

    const stockTaken: BookingRetailStockLine[] = [];
    if (validationResult.data.status === "completed" && booking.status !== "completed") {
      try {
        stockTaken.push(...(await deductBookingRetailStock(supabase, id)));
      } catch (stockErr) {
        return errorResponse(
          stockErr instanceof Error ? stockErr.message : "Product stock could not be deducted",
          "STOCK_ERROR",
          409,
        );
      }
      updateData.completed_at = new Date().toISOString();
    } else if (validationResult.data.status === "completed") {
      updateData.completed_at = new Date().toISOString();
    }

    const { data: updatedBooking, error } = await supabase
      .from("bookings")
      .update(updateData)
      .eq("id", id)
      .select(WAITING_ROOM_BOOKING_SELECT)
      .single();

    if (!error && validationResult.data.status === "completed" && booking.status !== "completed") {
      await releaseFinishedVisitTail(supabase, id, new Date());
    }

    if (error) {
      try {
        await lineUpBookingStockWithSavedStatus(supabase, id, stockTaken, []);
      } catch (undoErr) {
        console.error("[waiting-room] stock could not be lined up after the visit was not saved:", undoErr);
        return errorResponse(
          "This booking changed, and the product stock could not be put back in line with it.",
          "STOCK_ERROR",
          409,
        );
      }
      throw error;
    }

    const updRow = updatedBooking as unknown as WaitingRoomBookingEmbedRow;
    return successResponse(
      redactBookingCustomerContact(mapBookingEmbedToWaitingRoomEntry(updRow), canViewClients),
    );
  } catch (error) {
    return handleApiError(error, "Failed to update waiting room entry");
  }
}

/**
 * DELETE /api/provider/waiting-room/[id]
 * Remove entry from waiting room (marks appointment as left/cancelled)
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const permissionCheck = await requirePermission("cancel_appointments", request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const supabase = getSupabaseAdmin();
    const { id } = await params;
    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }
    const scopeGate = await assertCalendarScopeAllowsBooking(supabase, user.id, providerId, id, request);
    if (scopeGate.allowed === false) return scopeGate.response;

    // Verify booking belongs to provider
    const { data: booking } = await supabase
      .from("bookings")
      .select("id")
      .eq("id", id)
      .eq("provider_id", providerId)
      .single();

    if (!booking) {
      return notFoundResponse("Waiting room entry not found");
    }

    let stockReturned: BookingRetailStockLine[] = [];
    try {
      stockReturned = await restoreBookingRetailStock(supabase, id);
    } catch (stockErr) {
      return errorResponse(
        stockErr instanceof Error ? stockErr.message : "Product stock could not be restored",
        "STOCK_ERROR",
        409,
      );
    }

    // Mark as cancelled/left (don't actually delete the booking)
    const { data: cancelledRows, error } = await supabase
      .from("bookings")
      .update({
        status: "cancelled",
        cancelled_at: new Date().toISOString(),
        cancelled_by: user.id,
        cancellation_reason: "Client left waiting room",
      })
      .eq("id", id)
      .select("id");

    if (error || !cancelledRows?.length) {
      try {
        await lineUpBookingStockWithSavedStatus(supabase, id, [], stockReturned);
      } catch (undoErr) {
        console.error("[waiting-room cancel] stock could not be lined up after the visit was not saved:", undoErr);
        return errorResponse(
          "This booking changed, and the product stock could not be put back in line with it.",
          "STOCK_ERROR",
          409,
        );
      }
      if (error) throw error;
      return errorResponse("This booking changed, reload", "CONFLICT", 409);
    }
    await returnPackageSessionAfterCancel(supabase, id);
    const { syncProviderCalendarAfterBookingChange } = await import(
      "@/lib/provider-portal/booking-calendar-change"
    );
    await syncProviderCalendarAfterBookingChange(supabase, id, "cancelled");

    try {
      const { matchWaitlistOnCancellation } = await import("@/lib/waitlist/matching");
      await matchWaitlistOnCancellation(supabase, id);
    } catch (waitlistErr) {
      console.error("[waiting-room cancel] waitlist matching failed:", waitlistErr);
    }

    return successResponse({ success: true });
  } catch (error) {
    return handleApiError(error, "Failed to remove from waiting room");
  }
}
