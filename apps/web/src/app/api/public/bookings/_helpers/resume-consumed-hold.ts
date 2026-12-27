import type { SupabaseClient } from "@supabase/supabase-js";
import { errorResponse, successResponse } from "@/lib/supabase/api-helpers";
import { resolveCachedBookingCheckout } from "./resolve-cached-booking-checkout";

/** Null means the hold is not a consumed hold with a booking; the caller continues normally. */
export async function resumeConsumedHold(
  admin: SupabaseClient,
  holdId: string,
  userId: string,
): Promise<Response | null> {
  const { data: hold, error } = await admin
    .from("booking_holds")
    .select("id, hold_status, metadata")
    .eq("id", holdId)
    .maybeSingle();
  if (error) throw error;
  const meta = ((hold as { metadata?: unknown } | null)?.metadata ?? {}) as Record<string, unknown>;
  const bookingId = typeof meta.booking_id === "string" ? meta.booking_id.trim() : "";
  if ((hold as { hold_status?: string } | null)?.hold_status !== "consumed" || !bookingId) {
    return null;
  }

  const resolved = await resolveCachedBookingCheckout(
    admin,
    bookingId,
    userId,
    typeof meta.payment_url === "string" ? meta.payment_url : null,
  );
  if (resolved.kind === "dead") {
    return errorResponse(
      "This checkout is no longer available. Please start a new booking.",
      "CHECKOUT_NO_LONGER_PAYABLE",
      409,
    );
  }
  return successResponse({
    booking_id: resolved.bookingId,
    payment_url: resolved.paymentUrl,
    payment_reference: resolved.paymentReference,
    ...(resolved.kind === "already_paid" ? { already_paid: true } : {}),
  });
}