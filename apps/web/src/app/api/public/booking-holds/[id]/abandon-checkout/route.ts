/**
 * POST /api/public/booking-holds/[id]/abandon-checkout
 *
 * The booking customer gives up on an unpaid hosted checkout created from this hold.
 * The gateway is asked first: a paid checkout settles, an in-flight one is left alone,
 * and only an unpaid one is released (slot freed, wallet / gift / loyalty / package returned).
 */

import { NextRequest } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { getSupabaseServer } from "@/lib/supabase/server";
import { successResponse, handleApiError } from "@/lib/supabase/api-helpers";
import { withNoStore } from "@/lib/http/no-store";
import { settleOrReleasePendingCheckout } from "@/app/api/public/bookings/_helpers/release-own-open-checkouts";

export const POST = withNoStore(handlePost);

async function handlePost(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id: holdId } = await params;
    if (!holdId) {
      return handleApiError(new Error("Hold ID is required"), "Hold ID is required", "VALIDATION_ERROR", 400);
    }

    const authClient = await getSupabaseServer(request);
    const {
      data: { user },
    } = await authClient.auth.getUser();
    if (!user?.id) {
      return handleApiError(new Error("Authentication required"), "Please sign in", "AUTH_REQUIRED", 401);
    }

    const admin = getSupabaseAdmin();
    const { data: hold } = await admin
      .from("booking_holds")
      .select("id, hold_status, metadata")
      .eq("id", holdId)
      .maybeSingle();
    const meta = ((hold as { metadata?: Record<string, unknown> | null } | null)?.metadata ?? {}) as Record<
      string,
      unknown
    >;
    const bookingId =
      (hold as { hold_status?: string } | null)?.hold_status === "consumed" && typeof meta.booking_id === "string"
        ? meta.booking_id.trim()
        : "";
    const notFound = () =>
      handleApiError(new Error("Checkout not found"), "This checkout is no longer open.", "CHECKOUT_NOT_OPEN", 404);
    if (!bookingId) return notFound();

    const { data: booking } = await admin
      .from("bookings")
      .select(
        "id, status, payment_status, customer_id, customer_package_entitlement_id, rescheduled_from_booking_id, payment_reference, payment_provider, tenant_id",
      )
      .eq("id", bookingId)
      .eq("customer_id", user.id)
      .maybeSingle();
    if (!booking) return notFound();

    const row = booking as {
      id: string;
      status?: string | null;
      payment_status?: string | null;
      customer_id?: string | null;
      customer_package_entitlement_id?: string | null;
      rescheduled_from_booking_id?: string | null;
      payment_reference?: string | null;
      payment_provider?: string | null;
      tenant_id?: string | null;
    };
    const status = String(row.status ?? "").toLowerCase();
    const payStatus = String(row.payment_status ?? "").toLowerCase();
    if (payStatus === "paid" || payStatus === "succeeded") {
      return successResponse({ action: "settled", booking_id: row.id });
    }
    // Only hosted online checkouts are abandonable; pay-at-venue bookings have no gateway reference.
    const openOnline =
      payStatus === "pending" &&
      (status === "pending_payment" || status === "pending" || status === "confirmed") &&
      String(row.payment_reference ?? "").trim().length > 0;
    if (!openOnline) return notFound();

    const outcome = await settleOrReleasePendingCheckout(admin, row, user.id);
    return successResponse({ action: outcome.action, booking_id: row.id });
  } catch (error) {
    return handleApiError(error, "Failed to cancel checkout");
  }
}
