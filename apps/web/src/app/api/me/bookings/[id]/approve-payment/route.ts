import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import {
  requireRoleInApi,
  handleApiError,
  successResponse,
  notFoundResponse,
  errorResponse,
} from "@/lib/supabase/api-helpers";
import { insertNotification } from "@/lib/notifications/insert-notification";
import { z } from "zod";
import type { Booking } from "@/types/beautonomi";

const approvePaymentSchema = z.object({
  charge_id: z.string().uuid(),
  approved: z.boolean(),
});

/**
 * POST /api/me/bookings/[id]/approve-payment
 *
 * Customer approves or rejects additional payment request.
 * @tenant-hint Booking is loaded with the user-scoped client and .eq("customer_id", user.id).
 * Service role only reads providers.user_id for that booking's provider_id to notify the owner.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { user } = await requireRoleInApi(['customer', 'provider_owner', 'provider_staff', 'superadmin'], request);

    const supabase = await getSupabaseServer(request);
    const { id } = await params;
    const body = await request.json();

    const validationResult = approvePaymentSchema.safeParse(body);
    if (!validationResult.success) {
      return errorResponse(
        "Validation failed",
        "VALIDATION_ERROR",
        400,
        validationResult.error.issues
      );
    }

    const { charge_id, approved } = validationResult.data;

    // Ensure booking belongs to customer
    const { data: booking, error: bookingError } = await supabase
      .from("bookings")
      .select("id")
      .eq("id", id)
      .eq("customer_id", user.id)
      .single();

    if (bookingError || !booking) {
      return notFoundResponse("Booking not found");
    }

    // Only a pending charge can be approved/rejected; the status filter makes the transition atomic.
    const { data: chargeRow, error: chargeError } = await (getSupabaseAdmin()
      .from("additional_charges") as any)
      .update({
        status: approved ? "approved" : "rejected",
        approved_at: approved ? new Date().toISOString() : null,
        approved_by: approved ? user.id : null,
      })
      .eq("id", charge_id)
      .eq("booking_id", id)
      .eq("status", "pending")
      .select("*")
      .maybeSingle();

    if (chargeError) {
      return handleApiError(chargeError, "Failed to approve payment");
    }
    if (!chargeRow) {
      const { data: existingCharge } = await (getSupabaseAdmin()
        .from("additional_charges") as any)
        .select("id, status")
        .eq("id", charge_id)
        .eq("booking_id", id)
        .maybeSingle();
      if (!existingCharge) {
        return notFoundResponse("Charge not found");
      }
      return errorResponse(
        `This payment request is already ${String(existingCharge.status ?? "processed")} and can no longer be ${approved ? "approved" : "rejected"}.`,
        "CHARGE_NOT_PENDING",
        409,
      );
    }

    // Notify provider owner
    try {
      const { sendToUser } = await import("@/lib/notifications/onesignal");
      const { data: bookingRow } = await supabase
        .from("bookings")
        .select("provider_id, booking_number")
        .eq("id", id)
        .single();

      const providerId = (bookingRow as any)?.provider_id;
      if (providerId) {
        const { data: providerRow } = await getSupabaseAdmin()
          .from("providers")
          .select("user_id")
          .eq("id", providerId)
          .single();

        const providerUserId = (providerRow as any)?.user_id;
        if (providerUserId) {
          const providerBookingUrl = `/provider/bookings/${id}?charge_id=${encodeURIComponent(charge_id)}`;
          const notificationType = approved ? "additional_payment_approved" : "additional_payment_rejected";
          const notificationMessage = `Customer has ${approved ? "approved" : "rejected"} an additional payment request for booking ${(bookingRow as any)?.booking_number || ""}.`;
          await insertNotification({
            user_id: providerUserId,
            type: notificationType,
            title: "Additional Payment Update",
            message: notificationMessage,
            // Rows fall back to type "system" until the enum has these values; template_key keeps routing exact.
            data: { type: notificationType, template_key: notificationType, booking_id: id, charge_id },
            action_url: providerBookingUrl,
          });
          await sendToUser(
            providerUserId,
            {
              title: "Additional Payment Update",
              message: notificationMessage,
              data: {
                type: notificationType,
                booking_id: id,
                charge_id,
              },
              url: providerBookingUrl,
            },
            ["push"],
            { appType: "provider" }
          );
        }
      }
    } catch (notifError) {
      console.error("Error notifying provider about approval:", notifError);
    }

    // Create booking event
    await supabase
      .from("booking_events")
      .insert({
        booking_id: id,
        event_type: approved ? "additional_payment_approved" : "additional_payment_rejected",
        event_data: {
          charge_id,
          approved,
        },
        created_by: user.id,
      });

    // Fetch updated booking
    const { data: updatedBooking } = await supabase
      .from("bookings")
      .select("*")
      .eq("id", id)
      .single();

    return successResponse({
      booking: updatedBooking as Booking,
      message: approved ? "Payment request approved" : "Payment request rejected",
    });
  } catch (error) {
    return handleApiError(error, "Failed to approve payment");
  }
}
