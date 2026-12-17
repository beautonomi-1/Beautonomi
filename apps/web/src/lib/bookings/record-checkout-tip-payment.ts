import type { SupabaseClient } from "@supabase/supabase-js";
import { incrementBookingTipAmount } from "@/lib/bookings/increment-booking-tip";
import { roundCurrency } from "@beautonomi/utils";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";

function paymentCurrencyCode(value: string | null | undefined): string | null {
  const code = String(value ?? "").trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : null;
}

/**
 * Record a till tip as its own payment.
 * The ledger trigger posts payment_provider_data.tip and returns, so the tip is
 * not also carved out of a balance payment that only covers part of the booking.
 */
export async function recordCheckoutTipPayment(
  supabase: SupabaseClient,
  params: {
    bookingId: string;
    tenantId: string | null;
    tip: number;
    paymentMethod: string;
    paymentProvider: string;
    processedBy?: string | null;
    providerPaymentId: string;
    currency?: string | null;
  },
): Promise<void> {
  let currency = paymentCurrencyCode(params.currency);
  if (!currency) {
    try {
      const { data } = await supabase
        .from("bookings")
        .select("currency")
        .eq("id", params.bookingId)
        .maybeSingle();
      currency = paymentCurrencyCode((data as { currency?: string | null } | null)?.currency);
    } catch {
      currency = null;
    }
  }
  currency = currency ?? LAST_RESORT_CURRENCY;
  const tip = roundCurrency(Math.max(0, params.tip), currency);
  if (tip <= 0) return;

  const { error } = await supabase.from("booking_payments").insert({
    booking_id: params.bookingId,
    tenant_id: params.tenantId,
    amount: tip,
    currency,
    payment_method: params.paymentMethod,
    payment_provider: params.paymentProvider,
    payment_provider_id: params.providerPaymentId,
    payment_provider_data: {
      tip: true,
      source: "checkout_tip",
    },
    status: "completed",
    notes: `Checkout tip - ${params.providerPaymentId}`,
    created_by: params.processedBy ?? null,
  });
  if (error) {
    if (error.code === "23505") return;
    throw error;
  }

  await incrementBookingTipAmount(supabase, params.bookingId, tip);
}
