import { NextRequest } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { successResponse, handleApiError, requireAuthInApi } from "@/lib/supabase/api-helpers";
import { rescheduleGroupBooking, isPrimaryContact, getGroupBooking } from "@/lib/bookings/group-booking";
import { evaluateProviderSlotAgainstGrid } from "@/lib/provider-booking/compute-provider-slot-grid";
import {
  evaluateCustomerReschedule,
  evaluateCustomerRescheduleWithLivePolicy,
  messageForCustomerRescheduleBlock,
} from "@/lib/bookings/reschedule-core";
import { z } from "zod";
import { calculateTravelFeeForHold } from "@/lib/travel/calculateTravelFeeForHold";
import { applySessionTravelFeeToCarrier } from "@/lib/bookings/group-participant-server-pricing";
import {
  loadEffectiveOnlineBookingWindows,
  publicOnlineBookingWindowViolation,
} from "@/lib/provider-booking/public-online-booking-windows";

const rescheduleSchema = z.object({
  new_datetime: z.string().datetime("Invalid datetime format"),
  accept_travel_fee_change: z.boolean().optional(),
});

/**
 * POST /api/me/group-bookings/[id]/reschedule
 * 
 * Reschedule an entire group booking (only primary contact can do this)
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { user } = await requireAuthInApi(request);
    const { id: groupBookingId } = await params;
    const body = await request.json();

    // Validate input
    const validated = rescheduleSchema.parse(body);
    const newDatetime = new Date(validated.new_datetime);

    const adminSupabase = getSupabaseAdmin();

    // Load group booking
    const groupBooking = await getGroupBooking(adminSupabase, groupBookingId);
    if (!groupBooking) {
      return handleApiError(
        new Error("Group booking not found"),
        "Group booking not found",
        "NOT_FOUND",
        404
      );
    }

    // Verify user is primary contact
    const isPrimary = await isPrimaryContact(adminSupabase, user.id, groupBookingId);
    if (!isPrimary) {
      return handleApiError(
        new Error("Unauthorized"),
        "Only the primary contact can reschedule group bookings",
        "UNAUTHORIZED",
        403
      );
    }

    const bookings = groupBooking.bookings || [];
    const originalScheduledAt = new Date(groupBooking.scheduled_at);

    const groupStatus = String((groupBooking as { status?: string }).status ?? "").toLowerCase();
    if (groupStatus === "cancelled" || groupStatus === "completed") {
      return handleApiError(
        new Error("Group booking cannot be rescheduled"),
        "This group session can no longer be rescheduled online.",
        "RESCHEDULE_BLOCKED",
        403,
      );
    }

    for (const child of bookings) {
      const childStatus = String((child as { status?: string }).status ?? "").toLowerCase();
      if (childStatus === "cancelled") continue;
      const providerId = String(
        (child as { provider_id?: string }).provider_id ??
          (groupBooking as { provider_id?: string }).provider_id ??
          "",
      );
      const locationType =
        ((child as { location_type?: string }).location_type as "at_salon" | "at_home") || "at_salon";
      const childInput = {
        id: (child as { id: string }).id,
        status: childStatus,
        payment_status: (child as { payment_status?: string }).payment_status,
        current_stage: (child as { current_stage?: string }).current_stage,
        created_at: (child as { created_at: string }).created_at,
        scheduled_at: (child as { scheduled_at: string }).scheduled_at,
        location_type: locationType,
        cancellation_policy_snapshot: (child as { cancellation_policy_snapshot?: unknown })
          .cancellation_policy_snapshot,
      };
      const gate = providerId
        ? await evaluateCustomerRescheduleWithLivePolicy(adminSupabase, providerId, childInput)
        : evaluateCustomerReschedule(childInput, null);
      if (!gate.allowed) {
        return handleApiError(
          new Error(messageForCustomerRescheduleBlock(gate as { allowed: false })),
          messageForCustomerRescheduleBlock(gate as { allowed: false }),
          "RESCHEDULE_BLOCKED",
          403,
        );
      }
    }

    // §Cross-app audit 2026-04: route through the shared engine that the
    // provider new-booking / single-booking reschedule surfaces already use.
    // This way a customer reschedule respects the SAME rules as a provider
    // reschedule — resources, blocks, holds, staff days-off, travel buffer.
    let nextGroupTravelFee: number | null = null;
    if (bookings.length > 0) {
      const providerIdForGroup = (groupBooking as { provider_id?: string }).provider_id;
      if (!providerIdForGroup) {
        return handleApiError(
          new Error("Group booking missing provider_id"),
          "Unable to verify availability for this group booking.",
          "UNAVAILABLE",
          409,
        );
      }

      // Preserve each booking's original offset inside the group so the
      // check runs per-booking at the shifted time.
      const timeOffsetMs = newDatetime.getTime() - originalScheduledAt.getTime();
      const groupAtHome = (groupBooking as { location_type?: string }).location_type === "at_home";
      let groupTravelBuffer = "0";
      if (groupAtHome) {
        const lat = Number((groupBooking as { address_latitude?: unknown }).address_latitude);
        const lng = Number((groupBooking as { address_longitude?: unknown }).address_longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
          return handleApiError(
            new Error("missing coordinates"),
            "This house-call group is missing a service location.",
            "VALIDATION_ERROR",
            400,
          );
        }
        const quote = await calculateTravelFeeForHold(adminSupabase, providerIdForGroup, {
          latitude: lat,
          longitude: lng,
          line1: (groupBooking as { address_line1?: string }).address_line1,
          city: (groupBooking as { address_city?: string }).address_city,
          country: (groupBooking as { address_country?: string }).address_country,
          postal_code: (groupBooking as { address_postal_code?: string }).address_postal_code,
        });
        if (!quote.withinServiceArea) {
          return handleApiError(
            new Error(quote.errorCode ?? "OUTSIDE_SERVICE_AREA"),
            "This address is no longer in the provider's service area.",
            quote.errorCode ?? "OUTSIDE_SERVICE_AREA",
            quote.errorCode === "SERVICE_UNAVAILABLE" ? 503 : 400,
          );
        }
        groupTravelBuffer = String(quote.bufferMinutes ?? 0);
        const previousFee = Math.max(0, Number((groupBooking as { travel_fee?: unknown }).travel_fee) || 0);
        const nextFee = Math.max(0, Number(quote.travelFee) || 0);
        if (Math.abs(nextFee - previousFee) > 0.009 && validated.accept_travel_fee_change !== true) {
          const feeMessage = `The travel fee for this house call changes from ${previousFee.toFixed(2)} to ${nextFee.toFixed(2)}. Confirm to keep this time.`;
          return handleApiError(new Error(feeMessage), feeMessage, "TRAVEL_FEE_CHANGED", 409);
        }
        nextGroupTravelFee = nextFee;
      }

      const windowViolation = await publicOnlineBookingWindowViolation(
        adminSupabase,
        providerIdForGroup,
        newDatetime,
      );
      if (windowViolation) {
        return handleApiError(
          new Error(windowViolation.message),
          windowViolation.message,
          windowViolation.code,
          409,
        );
      }
      const onlineWindows = await loadEffectiveOnlineBookingWindows(
        adminSupabase,
        providerIdForGroup,
      );

      for (const booking of bookings) {
        const bookingScheduled = new Date(
          (booking as { scheduled_at?: string }).scheduled_at ?? originalScheduledAt.toISOString(),
        );
        const shifted = new Date(bookingScheduled.getTime() + timeOffsetMs);

        const { data: services } = await adminSupabase
          .from("booking_services")
          .select("staff_id, duration_minutes, offering_id, offerings(buffer_minutes)")
          .eq("booking_id", (booking as { id: string }).id);

        type ServiceRow = {
          staff_id?: string | null;
          duration_minutes?: number | null;
          offering_id?: string | null;
          offerings?: { buffer_minutes?: number } | { buffer_minutes?: number }[];
        };
        const rows = (services as ServiceRow[] | null) ?? [];
        let totalDuration = 0;
        for (const r of rows) {
          const dur = r.duration_minutes ?? 60;
          const off = Array.isArray(r.offerings) ? r.offerings[0] : r.offerings;
          const buf = off?.buffer_minutes ?? 0;
          totalDuration += dur + buf;
        }
        if (totalDuration <= 0) totalDuration = 60;

        const staffIds = [...new Set(rows.map((r) => r.staff_id).filter(Boolean) as string[])];
        const offeringIds = [
          ...new Set(rows.map((r) => r.offering_id).filter(Boolean) as string[]),
        ];
        const locationType = (booking as { location_type?: string | null }).location_type ?? null;
        const locationId = (booking as { location_id?: string | null }).location_id ?? null;
        const atHome = locationType === "at_home" || locationType === "customer_address";

        const check = await evaluateProviderSlotAgainstGrid(adminSupabase, {
          providerId: providerIdForGroup,
          scheduledAt: shifted,
          durationMinutes: totalDuration,
          staffIdsCsv: staffIds.length > 0 ? staffIds.join(",") : null,
          locationId: !atHome && locationId ? locationId : null,
          excludeBookingId: (booking as { id: string }).id,
          excludeGroupBookingId: groupBookingId,
          mode: atHome ? "mobile" : "salon",
          travelBufferRaw: atHome ? groupTravelBuffer : "0",
          minNoticeMinutes: onlineWindows.minNoticeMinutes,
          maxAdvanceDays: onlineWindows.maxAdvanceDays,
          resourceOfferingIds: offeringIds,
        });

        if (!check.ok) {
          return handleApiError(
            new Error("Selected time slot is not available for all bookings"),
            check.conflicts.join("; ") ||
              "Selected time slot is not available. Please choose another time.",
            "SLOT_NOT_AVAILABLE",
            409,
          );
        }
      }
    }

    // Reschedule the group booking
    await rescheduleGroupBooking(adminSupabase, groupBookingId, newDatetime);

    if (nextGroupTravelFee != null) {
      const previousFee = Math.max(0, Number((groupBooking as { travel_fee?: unknown }).travel_fee) || 0);
      if (Math.abs(nextGroupTravelFee - previousFee) > 0.009) {
        const previousTotal = Math.max(0, Number((groupBooking as { total_price?: unknown }).total_price) || 0);
        const { error: feeError } = await adminSupabase
          .from("group_bookings")
          .update({
            travel_fee: nextGroupTravelFee,
            total_price: Math.max(0, previousTotal + (nextGroupTravelFee - previousFee)),
            updated_at: new Date().toISOString(),
          })
          .eq("id", groupBookingId);
        if (feeError) throw feeError;
        await applySessionTravelFeeToCarrier(adminSupabase, groupBookingId, nextGroupTravelFee);
      }
    }

    const { syncProviderCalendarAfterBookingChange } = await import(
      "@/lib/provider-portal/booking-calendar-change"
    );
    for (const booking of bookings) {
      await syncProviderCalendarAfterBookingChange(adminSupabase, booking.id, "rescheduled");
    }

    // Create booking events for all bookings
    for (const booking of bookings) {
      await adminSupabase.from('booking_events').insert({
        booking_id: booking.id,
        event_type: 'rescheduled',
        event_data: {
          old_datetime: groupBooking.scheduled_at,
          new_datetime: newDatetime.toISOString(),
          rescheduled_by: user.id,
          group_booking_id: groupBookingId,
        },
        created_by: user.id,
      });
    }

    // Send reschedule notifications
    const { sendRescheduleNotification } = await import('@/lib/bookings/notifications');
    for (const booking of bookings) {
      await sendRescheduleNotification(
        booking.id,
        originalScheduledAt,
        newDatetime
      );
    }

    return successResponse({
      message: "Group booking rescheduled successfully",
      group_booking_id: groupBookingId,
      new_scheduled_at: newDatetime.toISOString(),
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return handleApiError(
        new Error(error.issues.map(e => e.message).join(", ")),
        "Validation failed",
        "VALIDATION_ERROR",
        400
      );
    }
    const message = error instanceof Error ? error.message : "";
    if (message.includes("RESOURCE_CONFLICT")) {
      return handleApiError(
        error,
        "A required room or piece of equipment is full for this time. Choose another time.",
        "RESOURCE_CONFLICT",
        409,
      );
    }
    return handleApiError(error, "Failed to reschedule group booking");
  }
}
