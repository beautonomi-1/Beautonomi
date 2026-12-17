import { NextRequest } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { requireRoleInApi, successResponse, notFoundResponse, handleApiError, userHasProviderAccessAdmin } from "@/lib/supabase/api-helpers";

/**
 * GET /api/me/bookings/[id]/additional-charges
 * 
 * Get additional charges for a customer's booking
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { user } = await requireRoleInApi(['customer', 'provider_owner', 'provider_staff', 'superadmin'], request);
    const { id } = await params;

    // Verify booking belongs to customer (or user is provider/admin)
    const { data: booking, error: bookingError } = await getSupabaseAdmin()
      .from("bookings")
      .select("id, customer_id, provider_id")
      .eq("id", id)
      .single();

    if (bookingError || !booking) {
      return notFoundResponse("Booking not found");
    }

    // Service role bypasses row policies, so access is decided here.
    // Customer: this booking is theirs. Salon: owner or active staff of this salon. Admin: support.
    const isAdmin = user.role === "superadmin";
    const isCustomer = booking.customer_id === user.id;
    const isProvider =
      !isAdmin &&
      !isCustomer &&
      (await userHasProviderAccessAdmin(getSupabaseAdmin(), user.id, booking.provider_id));

    if (!isCustomer && !isProvider && !isAdmin) {
      return notFoundResponse("Booking not found");
    }

    // Get additional charges
    const { data: charges, error: chargesError } = await getSupabaseAdmin()
      .from("additional_charges")
      .select("*")
      .eq("booking_id", id)
      .order("created_at", { ascending: false });

    if (chargesError) {
      throw chargesError;
    }

    return successResponse({ charges: charges || [] });
  } catch (error) {
    return handleApiError(error, "Failed to fetch additional charges");
  }
}
