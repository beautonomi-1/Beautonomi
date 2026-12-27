import type { SupabaseClient } from "@supabase/supabase-js";
import { computeBookingOutstandingDisplay } from "@/lib/bookings/display-invariants";
import { addMoney, computeDepositDue, isAwaitingDeposit, subtractMoney } from "@beautonomi/utils";
import { sumPendingWalletGiftBookingPayments } from "@/lib/bookings/ensure-wallet-gift-booking-payments";
import { getTenantMoneyFormatter } from "@/lib/money/tenant-intl-format";
import { getAppBaseUrl } from "@/lib/env/app-url";
import { getPaymentProviderForTenant } from "@/lib/payments/provider/registry";
import { getEffectiveCheckoutMethods } from "@/lib/payments/provider-checkout-methods";
import {
  clearUncollectedProviderPortalPlatformFeeIfNeeded,
  type BookingFeeClearRow,
} from "@/lib/bookings/provider-booking-platform-fee";

export interface SendBookingPaymentLinkInput {
  bookingId: string;
  /** Human-facing reference shown in the notification (booking number / ref). */
  bookingRef: string;
  customerId: string;
  tenantId: string | null;
  /** Recorded on the notification payload so support can trace where a link came from. */
  source: string;
  amounts: {
    totalAmount: number;
    totalPaid?: number;
    totalRefunded?: number;
    walletAmount?: number;
    giftCardAmount?: number;
    paymentStatus?: string | null;
    currency?: string | null;
  };
}

export interface SendBookingPaymentLinkResult {
  ok: boolean;
  paymentLink: string | null;
  amountDue: number;
  /** Provider-facing messages to bubble up in the API response. */
  warnings: string[];
}

/**
 * Create the in-app payment-link notification for a booking and push it out over
 * push / email / SMS.
 *
 * Callers are responsible for the payment-link feature flag and for deciding
 * whether the customer should be notified at all; this only does the send, and
 * reports delivery problems as warnings rather than throwing, because a booking
 * that already exists must never be failed by a notification hiccup.
 */
export async function sendBookingPaymentLink(
  supabaseAdmin: SupabaseClient,
  input: SendBookingPaymentLinkInput,
): Promise<SendBookingPaymentLinkResult> {
  const warnings: string[] = [];

  const { repairUnpaidGroupTotalsForBooking } = await import(
    "@/lib/bookings/create-group-participant-booking"
  );
  await repairUnpaidGroupTotalsForBooking(supabaseAdmin, input.bookingId).catch((repairErr) => {
    console.warn("[sendBookingPaymentLink] group total repair failed", repairErr);
  });

  const { data: bookingForClear } = await supabaseAdmin
    .from("bookings")
    .select(
      "id, booking_source, total_amount, total_paid, total_refunded, wallet_amount, gift_card_amount, payment_status, payment_reference, platform_fee_amount, service_fee_amount, platform_fee_percentage, service_fee_percentage, platform_fee_paid_by, service_fee_paid_by, deposit_amount, deposit_required, payment_option, status, deposit_due_at, currency",
    )
    .eq("id", input.bookingId)
    .maybeSingle();

  let totalAmountForLink = Number(
    (bookingForClear as { total_amount?: number | null } | null)?.total_amount ??
      input.amounts.totalAmount ??
      0,
  );
  if (bookingForClear) {
    const cleared = await clearUncollectedProviderPortalPlatformFeeIfNeeded(
      supabaseAdmin,
      bookingForClear as BookingFeeClearRow,
    );
    if (cleared.cleared) {
      totalAmountForLink = Number(cleared.booking.total_amount ?? totalAmountForLink);
    }
  }

  const linkCurrency = input.amounts.currency ?? undefined;
  const pendingWalletGift = await sumPendingWalletGiftBookingPayments(
    supabaseAdmin,
    input.bookingId,
    linkCurrency,
  );
  const amountDue = computeBookingOutstandingDisplay({
    totalAmount: totalAmountForLink,
    totalPaid: Number(input.amounts.totalPaid ?? 0),
    totalRefunded: Number(input.amounts.totalRefunded ?? 0),
    walletAmount: Number(input.amounts.walletAmount ?? 0),
    giftCardAmount: Number(input.amounts.giftCardAmount ?? 0),
    unpaidAdditionalCharges: 0,
    paymentStatus: input.amounts.paymentStatus ?? undefined,
    pendingWalletGiftAmount: pendingWalletGift,
    currency: linkCurrency,
  });

  const rowForDeposit = (bookingForClear ?? {}) as {
    status?: string | null;
    deposit_due_at?: string | null;
    payment_option?: string | null;
    deposit_required?: boolean | null;
    deposit_amount?: number | null;
    total_paid?: number | null;
    total_refunded?: number | null;
    wallet_amount?: number | null;
    gift_card_amount?: number | null;
  };
  const totalPaidLink = Number(rowForDeposit.total_paid ?? input.amounts.totalPaid ?? 0);
  const totalRefundedLink = Number(rowForDeposit.total_refunded ?? input.amounts.totalRefunded ?? 0);
  const walletLink = Number(rowForDeposit.wallet_amount ?? input.amounts.walletAmount ?? 0);
  const giftLink = Number(rowForDeposit.gift_card_amount ?? input.amounts.giftCardAmount ?? 0);
  const coveredLink = Math.max(
    Math.max(0, subtractMoney(totalPaidLink, totalRefundedLink, linkCurrency)),
    addMoney(walletLink, giftLink, linkCurrency),
  );
  const depositDue = computeDepositDue({
    paymentOption: rowForDeposit.payment_option,
    depositRequired: rowForDeposit.deposit_required,
    depositAmount: rowForDeposit.deposit_amount,
    covered: coveredLink,
    outstanding: amountDue,
    currency: linkCurrency,
  });
  const requestDeposit =
    isAwaitingDeposit(rowForDeposit) && depositDue > 0.01;
  const collectibleAmount = requestDeposit ? depositDue : amountDue;
  const balanceAfterDeposit = requestDeposit
    ? Math.max(0, subtractMoney(amountDue, depositDue, linkCurrency))
    : 0;

  if (amountDue <= 0) {
    return { ok: false, paymentLink: null, amountDue, warnings };
  }

  const { data: bookingRow } = await supabaseAdmin
    .from("bookings")
    .select("provider_id")
    .eq("id", input.bookingId)
    .maybeSingle();
  const providerId = (bookingRow as { provider_id?: string } | null)?.provider_id;
  if (providerId && input.tenantId) {
    const methods = await getEffectiveCheckoutMethods({
      supabase: supabaseAdmin,
      tenantId: input.tenantId,
      providerId,
    });
    if (!methods.online) {
      return {
        ok: false,
        paymentLink: null,
        amountDue,
        warnings: ["This provider is not accepting online payments."],
      };
    }
  }

  let appBase = "";
  try {
    appBase = getAppBaseUrl().replace(/\/$/, "");
  } catch {
    appBase = (process.env.NEXT_PUBLIC_APP_URL || "").replace(/\/$/, "");
  }
  const paymentLink = `${appBase}/bookings/${input.bookingId}/pay`;
  if (!appBase) {
    // A relative path still resolves inside the app, but it is dead in an SMS
    // or email — say so rather than letting the customer hit a broken link.
    warnings.push(
      "The payment link was sent without a full web address, so it may not open from email or SMS. Set the app URL in your environment settings.",
    );
  }

  try {
    const { format: formatMoney } = await getTenantMoneyFormatter(input.tenantId);

    const { data: customerContact } = await supabaseAdmin
      .from("users")
      .select("email, phone")
      .eq("id", input.customerId)
      .maybeSingle();
    const customerEmail = (customerContact as { email?: string | null } | null)?.email;
    const customerPhone = (customerContact as { phone?: string | null } | null)?.phone;

    const { insertNotification } = await import("@/lib/notifications/insert-notification");
    const paymentMessage = requestDeposit
      ? `Pay ${formatMoney(collectibleAmount)} deposit for booking ${input.bookingRef}. ${formatMoney(balanceAfterDeposit)} is due at the visit. Open: ${paymentLink}`
      : `Pay ${formatMoney(collectibleAmount)} for booking ${input.bookingRef}. Open: ${paymentLink}`;

    await insertNotification({
      user_id: input.customerId,
      type: "payment_link_sent",
      title: requestDeposit ? "Deposit payment link" : "Payment Link Ready",
      message: paymentMessage,
      data: {
        booking_id: input.bookingId,
        booking_ref: input.bookingRef,
        amount: collectibleAmount,
        payment_link: paymentLink,
        source: input.source,
        ...(requestDeposit ? { amount_type: "deposit" as const } : {}),
      },
      action_url: paymentLink,
    });

    try {
      const { sendTemplateNotification } = await import("@/lib/notifications/onesignal");
      const channels: ("push" | "email" | "sms")[] = ["push"];
      if (customerEmail) channels.push("email");
      if (customerPhone) channels.push("sms");
      const psp = await getPaymentProviderForTenant(input.tenantId ?? undefined);
      await sendTemplateNotification(
        "payment_pending",
        [input.customerId],
        {
          amount: formatMoney(collectibleAmount),
          booking_number: String(input.bookingRef),
          payment_method: psp?.provider.id ?? "paystack",
          booking_id: input.bookingId,
          payment_link: paymentLink,
          ...(requestDeposit && balanceAfterDeposit > 0.01
            ? { balance_after_deposit: formatMoney(balanceAfterDeposit) }
            : {}),
        },
        channels,
        // In-app bell row inserted manually above; skip template auto-insert.
        { appType: "customer", skipInApp: true },
      );
    } catch (pushError) {
      console.warn("[sendBookingPaymentLink] delivery failed:", pushError);
      warnings.push(
        "Payment link was created, but push/email/SMS delivery could not be confirmed.",
      );
    }

    return { ok: true, paymentLink, amountDue, warnings };
  } catch (error) {
    console.warn("[sendBookingPaymentLink] failed:", error);
    warnings.push(
      "Booking was created, but the payment link could not be sent automatically. Send it from booking details.",
    );
    return { ok: false, paymentLink, amountDue, warnings };
  }
}
