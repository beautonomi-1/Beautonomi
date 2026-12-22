import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";

import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { getSupabaseServer } from "@/lib/supabase/server";
import {
  requireRoleInApi,
  handleApiError,
  successResponse,
  notFoundResponse,
  errorResponse,
} from "@/lib/supabase/api-helpers";
import { z } from "zod";
import type { Booking } from "@/types/beautonomi";
import { addMoney } from "@beautonomi/utils";
import { convertToSmallestUnit, generateTransactionReference } from "@/lib/payments/paystack";
import { initializeOnlinePayment } from "@/lib/payments/online-payment";
import { resolvePaymentTenantForBookingRequest } from "@/lib/bookings/resolve-payment-tenant";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { additionalChargeAmountStillDue } from "@/lib/bookings/display-invariants";
import { sumAdditionalChargeTenderLegs } from "@/lib/bookings/ensure-wallet-gift-booking-payments";

const payAdditionalSchema = z.object({
  charge_id: z.string().uuid(),
  payment_method: z.string().optional(),
});

/**
 * POST /api/me/bookings/[id]/pay-additional
 * 
 * Process payment for approved additional charge
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { user } = await requireRoleInApi(['customer', 'provider_owner', 'provider_staff', 'superadmin'], request);

    const supabase = await getSupabaseServer(request);
    const admin = getSupabaseAdmin();
    const { id } = await params;
    const body = await request.json();

    const validationResult = payAdditionalSchema.safeParse(body);
    if (!validationResult.success) {
      return errorResponse(
        "Validation failed",
        "VALIDATION_ERROR",
        400,
        validationResult.error.issues
      );
    }

    const { charge_id, payment_method } = validationResult.data;

    // Get booking
    const { data: booking, error: bookingError } = await supabase
      .from("bookings")
      .select("*")
      .eq("id", id)
      .eq("customer_id", user.id)
      .single();

    if (bookingError || !booking) {
      return notFoundResponse("Booking not found");
    }

    const bookingData = booking as any;
    const tenantResolved = await resolvePaymentTenantForBookingRequest(
      request,
      bookingData.tenant_id as string | null | undefined,
    );
    if (tenantResolved.ok === false) {
      return tenantResolved.response;
    }
    const { paymentTenantId } = tenantResolved;
    const tenantRegion = await getTenantRegionConfig(paymentTenantId);
    const lastResortCurrency = tenantRegion?.defaultCurrency ?? LAST_RESORT_CURRENCY;

    // Get charge row from real table
    const { data: charge, error: chargeError } = await (admin
      .from("additional_charges") as any)
      .select("*")
      .eq("id", charge_id)
      .eq("booking_id", id)
      .single();

    if (chargeError || !charge) {
      return notFoundResponse("Charge not found");
    }

    const chargeStatus = String((charge as any).status || "").toLowerCase();
    if (chargeStatus === "paid") {
      return errorResponse("This charge has already been paid", "ALREADY_PAID", 400);
    }
    if (chargeStatus === "rejected") {
      return errorResponse("This charge has been rejected", "CHARGE_REJECTED", 400);
    }
    if (!["pending", "approved"].includes(chargeStatus)) {
      return errorResponse("This charge cannot be paid in its current status", "INVALID_STATUS", 400);
    }

    // Initialize Paystack payment for the additional charge
    const { data: userEmailRow } = await supabase
      .from("users")
      .select("email")
      .eq("id", bookingData.customer_id)
      .single();

    const {
      data: { user: authUser },
    } = await supabase.auth.getUser();

    const email = userEmailRow?.email || authUser?.email;
    if (!email) {
      return errorResponse("User email is required for payment", "VALIDATION_ERROR", 400);
    }

    const reference = generateTransactionReference("additional", charge_id);
    const addlAppUrl = process.env.NEXT_PUBLIC_APP_URL || "";
    const callbackUrl = `${addlAppUrl}/account-settings/bookings/${encodeURIComponent(id)}/payment-callback?charge_id=${encodeURIComponent(charge_id)}`;
    const addlCancelAction = `${addlAppUrl}/account-settings/bookings/${encodeURIComponent(id)}/pay-additional/${encodeURIComponent(charge_id)}?charge_cancelled=1&charge_id=${encodeURIComponent(charge_id)}`;

    const chargeCurrency =
      (charge as any).currency || bookingData.currency || lastResortCurrency;
    const chargeAmount = Number((charge as any).amount || 0);
    const heldLegs = await sumAdditionalChargeTenderLegs(admin, id, charge_id);
    const cardAmount = additionalChargeAmountStillDue(
      chargeAmount,
      addMoney(heldLegs.wallet, heldLegs.gift, chargeCurrency),
    );
    if (cardAmount <= 0.009) {
      return errorResponse(
        "This charge is already covered by wallet or gift card. Use the charge pay screen to finish.",
        "ALREADY_COVERED",
        400,
      );
    }
    const onlineInit = await initializeOnlinePayment({
      tenantId: paymentTenantId,
      email,
      amountInSmallestUnit: convertToSmallestUnit(cardAmount, chargeCurrency),
      currency: chargeCurrency,
      reference,
      callbackUrl,
      lineItemName: `Additional charge — booking ${bookingData.booking_number || id}`,
      metadata: {
        booking_id: id,
        additional_charge_id: charge_id,
        customer_id: bookingData.customer_id,
        cancel_action: addlCancelAction,
      },
    });

    const paymentUrl = onlineInit.authorizationUrl || null;

    if (chargeStatus === "pending") {
      await admin
        .from("additional_charges")
        .update({ status: "approved" })
        .eq("id", charge_id)
        .eq("booking_id", id);
    }

    // Create a payments row for tracking (do NOT overwrite booking.payment_reference)
    await (admin.from("payments") as any).insert({
      booking_id: id,
      user_id: bookingData.customer_id,
      provider_id: bookingData.provider_id,
      payment_number: "",
      amount: Number((charge as any).amount || 0),
      currency: (charge as any).currency || bookingData.currency || lastResortCurrency,
      status: "pending",
      payment_provider: onlineInit.provider,
      payment_provider_transaction_id: reference,
      payment_provider_response: onlineInit,
      description: `Additional charge for booking ${bookingData.booking_number}`,
      metadata: {
        type: "additional_charge",
        additional_charge_id: charge_id,
        payment_method: payment_method || null,
      },
    });

    // Create booking event
    await admin
      .from("booking_events")
      .insert({
        booking_id: id,
        event_type: "additional_payment_initiated",
        event_data: {
          charge_id,
          amount: (charge as any).amount,
          payment_method,
          reference,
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
      payment_url: paymentUrl,
      reference,
      message: "Additional payment initiated successfully",
    });
  } catch (error) {
    return handleApiError(error, "Failed to process payment");
  }
}
