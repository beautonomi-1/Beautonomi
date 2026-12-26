import type { SupabaseClient } from "@supabase/supabase-js";
import { errorResponse, handleApiError } from "@/lib/supabase/api-helpers";
import { initializeOnlinePayment } from "@/lib/payments/online-payment";
import { convertToSmallestUnit } from "@/lib/payments/paystack";
import { paystackChannelsForInitialize } from "@/lib/payments/resolve-paystack-hosted-callback";
import { revalidateBookingSlotBeforePayment } from "@/lib/bookings/revalidate-booking-slot-before-payment";
import type { PublicBookingValidatedBody } from "@/lib/public-booking/booking-draft-schema";
import type { BookingDraft } from "@/types/beautonomi";
import type { ValidatedBookingData } from "./validate-booking";
export type HostedBookingPaymentInitInput = {
  supabase: SupabaseClient;
  supabaseAdmin: SupabaseClient;
  draft: BookingDraft;
  validatedDraft: PublicBookingValidatedBody;
  v: ValidatedBookingData;
  booking: { id: string; booking_number?: string | null; tenant_id?: string | null };
  flagTenantId: string | null;
  email: string;
  reference: string;
  amountToCollect: number;
  callbackUrl: string;
  bookingCancelAction: string;
  saveCard: boolean;
  setAsDefault: boolean;
  paymentOption: string;
  giftCardAmountApplied: number;
  giftCardCode: string | null;
  walletAmountApplied: number;
  recurringSubscribeEligible: boolean;
  loyaltyPointsRedeemed: number;
};

export type HostedBookingPaymentInitResult = {
  paymentUrl: string | null;
  paymentReference: string;
};

/**
 * Slot revalidation + Paystack/Stripe hosted checkout for a booking that still needs card collection.
 */
export async function initializeHostedBookingPayment(
  input: HostedBookingPaymentInitInput,
): Promise<HostedBookingPaymentInitResult | Response> {
  const {
    supabaseAdmin,
    draft,
    validatedDraft,
    v,
    booking,
    flagTenantId,
    email,
    reference,
    amountToCollect,
    callbackUrl,
    bookingCancelAction,
    saveCard,
    setAsDefault,
    paymentOption,
    giftCardAmountApplied,
    giftCardCode,
    walletAmountApplied,
    recurringSubscribeEligible,
    loyaltyPointsRedeemed,
  } = input;

  const { data: liveBooking } = await supabaseAdmin
    .from("bookings")
    .select("id, status, cancelled_at, cancellation_reason")
    .eq("id", booking.id)
    .maybeSingle();
  const live = liveBooking as {
    status?: string | null;
    cancelled_at?: string | null;
    cancellation_reason?: string | null;
  } | null;
  if (live?.status === "cancelled" && live.cancellation_reason === "Payment failed") {
    await supabaseAdmin
      .from("bookings")
      .update({
        status: "pending_payment",
        payment_status: "pending",
        cancelled_at: null,
        cancelled_by: null,
        cancellation_reason: null,
      })
      .eq("id", booking.id)
      .eq("status", "cancelled")
      .eq("cancellation_reason", "Payment failed");
  } else if (live?.cancelled_at || live?.status === "cancelled") {
    return errorResponse(
      "This booking was cancelled and cannot be paid.",
      "BOOKING_CANCELLED",
      409,
    );
  }

  const slotOk = await revalidateBookingSlotBeforePayment(supabaseAdmin, booking.id);
  if (slotOk.ok === false) {
    return errorResponse(slotOk.message, slotOk.code, 409);
  }

  let onlineInit: Awaited<ReturnType<typeof initializeOnlinePayment>>;
  try {
    onlineInit = await initializeOnlinePayment({
      tenantId: flagTenantId,
      email,
      amountInSmallestUnit: convertToSmallestUnit(amountToCollect, v.currency),
      currency: v.currency,
      reference,
      callbackUrl,
      lineItemName: `Booking ${booking.booking_number || booking.id}`,
      saveCard,
      metadata: {
        booking_id: booking.id,
        customer_id: v.customerId,
        amount_to_collect: amountToCollect,
        booking_total_amount: v.totalAmount,
        payment_option: v.provider.requires_deposit ? paymentOption : "full",
        requires_deposit: Boolean(v.provider.requires_deposit),
        gift_card_amount_applied: giftCardAmountApplied,
        gift_card_code: giftCardCode || null,
        wallet_amount_applied: walletAmountApplied,
        currency: v.currency,
        tip_amount: v.tipAmount,
        tax_amount: v.taxAmount,
        travel_fee: v.travelFee,
        service_fee_amount: v.serviceFeeAmount,
        service_fee_percentage: v.serviceFeePercentage,
        commission_base: v.commissionBase,
        save_card: saveCard,
        set_as_default: setAsDefault,
        hold_id: validatedDraft.hold_id || undefined,
        loyalty_points_used: loyaltyPointsRedeemed > 0 ? loyaltyPointsRedeemed : undefined,
        loyalty_discount_amount:
          v.loyaltyDiscountAmount > 0 ? v.loyaltyDiscountAmount : undefined,
        cancel_action: bookingCancelAction,
        ...(callbackUrl.length <= 500 ? { success_action: callbackUrl } : {}),
        ...(recurringSubscribeEligible
          ? { subscribe_recurring_frequency: validatedDraft.subscribe_recurring!.frequency }
          : {}),
      },
      ...(() => {
        const ch = paystackChannelsForInitialize({ saveCard });
        return ch.channels ? { channels: ch.channels } : {};
      })(),
    });
  } catch (initErr) {
    console.error("[initialize-hosted-booking-payment] initializeOnlinePayment threw:", initErr);
    return handleApiError(
      initErr,
      "Payment provider is temporarily unavailable. Please try again in a moment.",
      "PAYMENT_INIT_FAILED",
      502,
    );
  }

  const { error: bookingRefError } = await (supabaseAdmin.from("bookings") as any)
    .update({
      payment_reference: reference,
      payment_provider: onlineInit.provider,
      payment_status: "pending",
      status: "pending_payment",
    })
    .eq("id", booking.id)
    .eq("customer_id", v.customerId);
  if (bookingRefError) {
    console.error(
      "[initialize-hosted-booking-payment] failed to store payment reference",
      bookingRefError,
    );
    return errorResponse(
      "We could not start card checkout. Please try again.",
      "PAYMENT_REFERENCE_NOT_RECORDED",
      500,
    );
  }

  // `payments` has no customer INSERT policy. The user-scoped client drops this
  // row, and capture then refuses the Paystack success (`no_pending_payment`),
  // leaving checkout on "Still confirming".
  const { error: pendingPaymentError } = await (supabaseAdmin.from("payments") as any).insert({
    booking_id: booking.id,
    user_id: v.customerId,
    provider_id: draft.provider_id,
    payment_number: "",
    amount: amountToCollect,
    currency: v.currency,
    status: "pending",
    payment_provider: onlineInit.provider,
    payment_provider_transaction_id: reference,
    payment_provider_response: onlineInit,
    description: `Payment for booking ${booking.booking_number}`,
    metadata: {
      payment_option: v.provider.requires_deposit ? paymentOption : "full",
      gift_card_amount_applied: giftCardAmountApplied,
      gift_card_code: giftCardCode || null,
      wallet_amount_applied: walletAmountApplied,
      save_card: saveCard,
    },
  });
  if (pendingPaymentError) {
    console.error(
      "[initialize-hosted-booking-payment] failed to store pending payment",
      pendingPaymentError,
    );
    return errorResponse(
      "We could not start card checkout. Please try again.",
      "PENDING_PAYMENT_NOT_RECORDED",
      500,
    );
  }

  return {
    paymentUrl: onlineInit.authorizationUrl || null,
    paymentReference: reference,
  };
}
