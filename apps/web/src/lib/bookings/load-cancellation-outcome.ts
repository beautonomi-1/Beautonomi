import type { SupabaseClient } from "@supabase/supabase-js";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { getCancellationPolicy } from "@/lib/bookings/cancellation-policy";
import {
  fetchBookingPaymentsForRefundCap,
  fetchCompletedInPersonRefundsTotal,
  fetchCompletedStoreCreditRefundsTotal,
} from "@/lib/bookings/booking-refund-limits";
import { platformRefundedKeepingGiftForSweep, visitClosedForGiftReturn } from "@/lib/bookings/gift-value-still-due";
import { splitCollectedByRail } from "@/lib/bookings/payment-collected-classifier";
import {
  resolveCancellationOutcome,
  type CancelActor,
  outcomeToPreviewPayload,
} from "@/lib/bookings/resolve-cancellation-outcome";
import { computeLeadCancellationAmounts } from "@/lib/bookings/compute-lead-cancellation-amounts";
import { listGroupGuestSharePayments } from "@/lib/bookings/group-guest-refunds";
import { addMoney } from "@beautonomi/utils";

/**
 * Reads with the service-role client so payment rows are never hidden by RLS (a hidden payment
 * would understate platform-collected money and the refund). Callers must authorize access to
 * the returned booking (customer_id / provider_id / portal token) before acting on it.
 */
export async function loadCancellationOutcomeForBooking(
  _callerClient: SupabaseClient,
  bookingId: string,
  actor: CancelActor,
  opts?: { explicitCancellationFee?: number | null; now?: Date },
) {
  const supabase = getSupabaseAdmin();
  const { data: booking, error } = await supabase
    .from("bookings")
    .select(
      "id, provider_id, location_id, location_type, scheduled_at, created_at, status, customer_id, total_amount, tip_amount, total_paid, total_refunded, gift_card_amount, currency, current_stage, cancellation_policy_snapshot, provider_rescheduled_at, cancellation_settlement_error",
    )
    .eq("id", bookingId)
    .single();

  if (error || !booking) {
    return { booking: null, outcome: null, error: "NOT_FOUND" as const };
  }

  const { data: providerRow } = await supabase
    .from("providers")
    .select("no_show_fee_enabled, no_show_fee_amount")
    .eq("id", booking.provider_id)
    .maybeSingle();

  const policy = await getCancellationPolicy(
    supabase,
    booking.provider_id,
    booking.location_type as "at_salon" | "at_home",
  );

  const payments = await fetchBookingPaymentsForRefundCap(supabase, bookingId);
  const [inPersonRefunded, storeCreditRefunded] = await Promise.all([
    fetchCompletedInPersonRefundsTotal(supabase, bookingId),
    fetchCompletedStoreCreditRefundsTotal(supabase, bookingId),
  ]);
  const platformRefunded = platformRefundedKeepingGiftForSweep(
    storeCreditRefunded,
    (booking as { cancellation_settlement_error?: string | null }).cancellation_settlement_error,
    {
      giftCardAmount: Number((booking as { gift_card_amount?: number | null }).gift_card_amount ?? 0),
      visitClosed: visitClosedForGiftReturn((booking as { status?: string | null }).status),
    },
  );

  const outcome = resolveCancellationOutcome({
    booking: booking as Parameters<typeof resolveCancellationOutcome>[0]["booking"],
    payments,
    currentPolicy: policy,
    providerNoShow: {
      enabled: Boolean(providerRow?.no_show_fee_enabled),
      amount: Number(providerRow?.no_show_fee_amount ?? 0),
    },
    actor,
    now: opts?.now,
    explicitCancellationFee: opts?.explicitCancellationFee,
    platformRefunded,
    inPersonRefunded,
  });

  const bookingCurrency = (booking as { currency?: string | null }).currency;
  const guestPayments = await listGroupGuestSharePayments(supabase, bookingId, null, bookingCurrency);
  const guestSharesHeld = guestPayments.reduce(
    (s, p) => addMoney(s, p.net, bookingCurrency ?? undefined),
    0,
  );
  const lead = computeLeadCancellationAmounts({
    platformCollected: outcome.platformCollected,
    guestSharesHeld,
    feeRetained: outcome.feeRetained,
    walletRefund: outcome.walletRefund,
    currency: bookingCurrency,
  });
  const outcomeWithLead = { ...outcome, ...lead };

  return { booking, outcome: outcomeWithLead, preview: outcomeToPreviewPayload(outcomeWithLead) };
}

export async function computePlatformCollectedForBooking(
  _callerClient: SupabaseClient,
  bookingId: string,
): Promise<number> {
  const supabase = getSupabaseAdmin();
  const payments = await fetchBookingPaymentsForRefundCap(supabase, bookingId);
  const inPersonRefunded = await fetchCompletedInPersonRefundsTotal(supabase, bookingId);
  return splitCollectedByRail(payments, 0, inPersonRefunded).platformCollected;
}
