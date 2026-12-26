/**
 * POST /api/public/booking-holds/[id]/resume-checkout
 *
 * Returns a payable hosted checkout URL for an unpaid booking created from this consumed hold.
 */

import { NextRequest } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { getSupabaseServer } from "@/lib/supabase/server";
import { handleApiError } from "@/lib/supabase/api-helpers";
import { withNoStore } from "@/lib/http/no-store";
import { resumeConsumedHold } from "@/app/api/public/bookings/_helpers/resume-consumed-hold";

export const POST = withNoStore(handlePost);

async function handlePost(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const authClient = await getSupabaseServer(request);
    const {
      data: { user },
    } = await authClient.auth.getUser();
    if (!user?.id) {
      return handleApiError(
        new Error("Please sign in to continue this payment"),
        "Please sign in to continue this payment",
        "AUTH_REQUIRED",
        401,
      );
    }
    const response = await resumeConsumedHold(getSupabaseAdmin(), id, user.id);
    return (
      response ??
      handleApiError(
        new Error("Checkout not found"),
        "This checkout is no longer open.",
        "CHECKOUT_NOT_OPEN",
        404,
      )
    );
  } catch (error) {
    return handleApiError(error, "Failed to resume checkout");
  }
}