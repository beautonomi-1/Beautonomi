import { SupabaseClient } from "@supabase/supabase-js";
import { handleApiError, errorResponse } from "@/lib/supabase/api-helpers";
import {
  isWalletEnabledForTenant,
  isGiftCardsEnabledForTenant,
} from "@/lib/subscriptions/entitlements";
import {
  initializeOnlinePayment,
  isOnlineCardEnabledForTenant,
} from "@/lib/payments/online-payment";
import {
  convertFromSmallestUnit,
  convertToSmallestUnit,
  generateTransactionReference,
} from "@/lib/payments/paystack";
import {
  paystackChannelsForInitialize,
  resolveHostedCheckoutCallbacks,
} from "@/lib/payments/resolve-paystack-hosted-callback";
import { chargeAuthorization } from "@/lib/payments/paystack-complete";
import { classifySavedCardChargeStatus } from "@/lib/payments/saved-card-charge-status";
import { getAppointmentSettingsFromDB } from "@/lib/provider-portal/appointment-settings";
import { giftCardCaptureAnswer, giftCardCaptureSucceeded } from "@/lib/bookings/gift-value-still-due";
import type { PublicBookingValidatedBody } from "@/lib/public-booking/booking-draft-schema";
import type { BookingDraft } from "@/types/beautonomi";
import type { ValidatedBookingData } from "./validate-booking";
import { resolveTenantIdForFinanceLedger } from "@/lib/finance/resolve-tenant-id-for-ledger";
import { recordPromotionUsage } from "@/lib/promotions/record-promotion-usage";
import { resolveCommissionPercentageForBooking } from "@/lib/finance/resolve-commission-percentage-for-booking";
import { addMoney, percentOf, roundCurrency, subtractMoney } from "@beautonomi/utils";
import { fetchBookingCommissionContext } from "@/lib/bookings/fetch-booking-commission-context";
import {
  resolveCommissionBaseForBookingPayment,
  sumPendingBookingLevelCatchUpNet,
} from "@/lib/bookings/resolve-commission-base-for-booking-payment";
import { resolvePaymentTenantForBookingRequest } from "@/lib/bookings/resolve-payment-tenant";
import { recordBookingPaystackPayment } from "@/lib/bookings/record-booking-paystack-payment";
import { recordPaystackBookingSettlement } from "@/lib/bookings/record-paystack-booking-settlement";
import { revalidateBookingSlotBeforePayment } from "@/lib/bookings/revalidate-booking-slot-before-payment";
import { syncBookingAfterPaystackSuccess } from "@/lib/bookings/sync-booking-after-paystack-success";
import {
  completeWalletGiftSyntheticPayments,
  ensureWalletGiftBookingPayments,
} from "@/lib/bookings/ensure-wallet-gift-booking-payments";
import { getPlatformPaymentTypesForTenant } from "@/lib/payments/platform-payment-types";
import { getEffectiveCheckoutMethods } from "@/lib/payments/provider-checkout-methods";
import { getPaymentProviderForTenant } from "@/lib/payments/provider/registry";
import { chargeStripeOffSession } from "@/lib/payments/charge-stripe-off-session";
import {
  chargeAndSettleFlutterwaveOffSession,
  isFlutterwaveSavedCardToken,
} from "@/lib/payments/charge-flutterwave-off-session";
import { assertReportingCurrencyReady } from "@/lib/fx/assert-reporting-currency-ready";
import { insertCustomerRecurringSeriesFromPaidBooking } from "@/lib/recurring/insert-customer-recurring-from-paid-booking";
import { subscribeRecurringEligible } from "@/lib/recurring/subscribe-recurring-eligibility";
import {
  appendSignedEmbedReturnToSuccessUrl,
  validateHttpsReturnUrl,
} from "@/lib/booking/embed-return-url";
import { resolvePublicBookingOrigin } from "@/lib/booking/resolve-public-booking-origin";
import { invalidateProviderBookingsReadCache } from "@/lib/bookings/provider-bookings-read-cache";
import { isPaymentMethodExpired } from "@/lib/payments/payment-method-expiry";
import { initializeHostedBookingPayment } from "./initialize-hosted-booking-payment";

// ─── Interfaces ───────────────────────────────────────────────────────────────

export interface PaymentResult {
  paymentUrl: string | null;
  paymentReference?: string | null;
  walletAmountApplied?: number;
  giftCardAmountApplied?: number;
  paystackAmount?: number;
}

/** Fields read from the booking row after `create_booking_with_locking` (and similar). */
export interface PublicBookingPaymentRow {
  id: string;
  booking_number?: string | null;
  tenant_id?: string | null;
}

export interface ProcessPaymentInput {
  supabase: SupabaseClient;
  supabaseAdmin: SupabaseClient;
  draft: BookingDraft;
  validatedDraft: PublicBookingValidatedBody;
  v: ValidatedBookingData;
  booking: PublicBookingPaymentRow;
  /** Request Host → tenant; must align with `booking.tenant_id` for payment routing. */
  request: Request;
  /** Platform-held credit from a checkout reschedule. Reduces the charge; applied after payment. */
  rescheduleCredit?: number;
}

// ─── Main function ────────────────────────────────────────────────────────────

/**
 * Process the payment for a booking.
 *
 * Handles: deposit calculation, gift card reservation, wallet debit,
 * Paystack card payment (new or saved), and cash-payment bookings.
 *
 * Returns either a `PaymentResult` or a NextResponse error.
 */
export async function processPayment(
  input: ProcessPaymentInput
): Promise<PaymentResult | Response> {
  const { supabase, supabaseAdmin, draft, validatedDraft, v, booking, request } = input;

  const tenantResolved = await resolvePaymentTenantForBookingRequest(request, booking.tenant_id);
  if (tenantResolved.ok === false) {
    return tenantResolved.response;
  }
  const flagTenantId = tenantResolved.paymentTenantId;

  const paymentMethod = validatedDraft.payment_method || "card";
  const paymentOption = validatedDraft.payment_option || "deposit";
  const recurringSubscribeEligible = subscribeRecurringEligible({
    subscribe_recurring: validatedDraft.subscribe_recurring,
    reschedule_booking_id: validatedDraft.reschedule_booking_id,
    is_group_booking: validatedDraft.is_group_booking,
    has_group_participants: Boolean(
      validatedDraft.group_participants && validatedDraft.group_participants.length > 0
    ),
  });
  const paymentTypes = await getPlatformPaymentTypesForTenant(supabaseAdmin as any, flagTenantId);
  const checkoutMethods = await getEffectiveCheckoutMethods({
    supabase: supabaseAdmin as any,
    tenantId: flagTenantId,
    providerId: draft.provider_id,
  });

  if (paymentMethod === "cash" && !checkoutMethods.cash) {
    return handleApiError(
      new Error("Cash payments are currently unavailable"),
      "Cash payments are currently unavailable. Please pay online.",
      "FEATURE_DISABLED",
      400
    );
  }

  if (paymentMethod === "card" && !checkoutMethods.online) {
    return handleApiError(
      new Error("Online payments are not available for this provider"),
      "Online payments are not available for this provider.",
      "FEATURE_DISABLED",
      400
    );
  }

  // ── Determine amount to collect ──────────────────────────────────────────
  let amountToCollect = v.totalAmount;
  const providerRequiresDeposit = Boolean(v.provider.requires_deposit);
  const depositPct = Number(v.provider.deposit_percentage || 30);
  const computedDeposit = providerRequiresDeposit ? percentOf(v.totalAmount, depositPct) : 0;
  const isDepositPayment = providerRequiresDeposit && paymentOption !== "full";

  if (providerRequiresDeposit) {
    amountToCollect = isDepositPayment ? computedDeposit : v.totalAmount;
  }

  if (
    v.groupSplit &&
    v.groupPaymentMode === "split" &&
    validatedDraft.is_group_booking
  ) {
    const organizerBase = v.groupSplit.organizerCheckoutAmount;
    if (providerRequiresDeposit) {
      amountToCollect = isDepositPayment
        ? percentOf(organizerBase, depositPct)
        : organizerBase;
    } else {
      amountToCollect = organizerBase;
    }
  }

  const isReschedule = Boolean(validatedDraft.reschedule_booking_id);
  // Only the part of the credit this checkout uses is moved onto the new
  // booking; any surplus stays in the customer's wallet.
  const rescheduleCreditApplied = isReschedule
    ? roundCurrency(
        Math.min(Math.max(0, Number(input.rescheduleCredit ?? 0)), Math.max(0, amountToCollect)),
        v.currency,
      )
    : 0;
  if (isReschedule) {
    amountToCollect = Math.max(0, subtractMoney(amountToCollect, rescheduleCreditApplied, v.currency));
    await supabaseAdmin
      .from("bookings")
      .update({ reschedule_credit_pending: rescheduleCreditApplied })
      .eq("id", booking.id);
  }

  // Persist deposit context on the booking row so receipts, invoices, and
  // reports can display deposit vs balance information.
  if (providerRequiresDeposit) {
    await supabaseAdmin
      .from("bookings")
      .update({
        deposit_required: true,
        deposit_percentage: depositPct,
        deposit_amount: computedDeposit,
        payment_option: isDepositPayment ? "deposit" : "full",
      })
      .eq("id", booking.id)
      .eq("customer_id", v.customerId);
  }

  // ── Gift card reservation ────────────────────────────────────────────────
  const giftCardCode = (validatedDraft.gift_card_code || "").toString().trim().toUpperCase();
  let giftCardAmountApplied = 0;
  let giftCardId: string | null = null;

  if (paymentMethod === "giftcard" && !giftCardCode) {
    return handleApiError(
      new Error("Gift card code required"),
      "Enter a valid gift card code to pay with a gift card.",
      "VALIDATION_ERROR",
      400
    );
  }

  if (giftCardCode && amountToCollect > 0) {
    const giftCardsEnabled = await isGiftCardsEnabledForTenant(flagTenantId);
    if (!giftCardsEnabled) {
      return handleApiError(
        new Error("Gift cards are currently unavailable"),
        "Gift cards are currently unavailable.",
        "FEATURE_DISABLED",
        400
      );
    }
    const { data: giftCardRow, error: giftCardLookupError } = await (
      supabaseAdmin.from("gift_cards") as any
    )
      .select("balance, currency, is_active, expires_at")
      .eq("code", giftCardCode)
      .maybeSingle();
    if (giftCardLookupError || !giftCardRow) {
      return handleApiError(
        giftCardLookupError || new Error("Invalid gift card code"),
        "Invalid gift card code",
        "GIFT_CARD_INVALID",
        400
      );
    }
    if (!giftCardRow.is_active) {
      return handleApiError(
        new Error("Gift card is inactive"),
        "Gift card is inactive",
        "GIFT_CARD_INVALID",
        400
      );
    }
    if (giftCardRow.expires_at && new Date(giftCardRow.expires_at) < new Date()) {
      return handleApiError(
        new Error("Gift card has expired"),
        "Gift card has expired",
        "GIFT_CARD_INVALID",
        400
      );
    }
    if (giftCardRow.currency && giftCardRow.currency !== v.currency) {
      return handleApiError(
        new Error("Gift card currency mismatch"),
        "Gift card currency does not match this booking.",
        "GIFT_CARD_INVALID",
        400
      );
    }
    const giftCardBalance = Math.max(0, Number(giftCardRow.balance || 0));
    const applyAmount = Math.min(giftCardBalance, Math.max(0, amountToCollect));
    if (applyAmount > 0) {
      const { data: reserved, error: reserveError } = await (supabase.rpc as any)(
        "reserve_gift_card_redemption",
        {
          p_code: giftCardCode,
          p_amount: applyAmount,
          p_booking_id: booking.id,
          p_currency: v.currency,
        }
      );

      if (reserveError) {
        return handleApiError(
          reserveError,
          reserveError.message || "Invalid gift card",
          "GIFT_CARD_INVALID",
          400
        );
      }

      const row = Array.isArray(reserved) ? reserved[0] : reserved;
      giftCardId = row?.gift_card_id || null;
      giftCardAmountApplied = applyAmount;

      await (supabaseAdmin.from("bookings") as any)
        .update({
          gift_card_id: giftCardId,
          gift_card_amount: giftCardAmountApplied,
        })
        .eq("id", booking.id)
        .eq("customer_id", v.customerId);

      amountToCollect = Math.max(0, subtractMoney(amountToCollect, giftCardAmountApplied));
    }
  }

  // Leave the gift card reserved until this checkout succeeds. Capturing here
  // used to run before the wallet debit and before the "gift card too small"
  // check. A later error cancels the booking, and void only restores a
  // reserved redemption, so the card balance was lost.

  // ── Wallet application ───────────────────────────────────────────────────
  const useWallet = Boolean(validatedDraft.use_wallet);
  let walletAmountApplied = 0;

  if (useWallet && amountToCollect > 0) {
    const walletEnabled = await isWalletEnabledForTenant(flagTenantId);
    if (!walletEnabled) {
      return handleApiError(
        new Error("Wallet payments are currently unavailable"),
        "Wallet payments are currently unavailable.",
        "FEATURE_DISABLED",
        400
      );
    }
    try {
      const { data: wallet } = await supabase
        .from("user_wallets")
        .select("balance, currency")
        .eq("user_id", v.customerId)
        .maybeSingle();

      const walletBalance = Number((wallet as any)?.balance || 0);
      if (walletBalance > 0) {
        const intendedWalletAmount = Math.min(walletBalance, amountToCollect);

        const walletLedgerTenantId = await resolveTenantIdForFinanceLedger(supabase, {
          tenant_id: booking.tenant_id,
          provider_id: draft.provider_id,
        });

        // §Wallet-debit (audit 2026-06): the RPC result was previously ignored.
        // Supabase RPCs return `{ data, error }` and do NOT throw, so a failed
        // debit (e.g. auth.uid() null on the forwarded server-to-server call, or
        // insufficient balance) slipped through silently. The code then set
        // `wallet_amount`, inserted a synthetic booking_payments row, and reduced
        // `amountToCollect` — making the booking look wallet-paid while the
        // balance never dropped, no wallet_transactions row existed, and the
        // wallet portion was never collected. We now check the result and only
        // record the wallet leg after a confirmed successful debit.
        const { data: debitResult, error: walletErr } = await (supabase.rpc as any)(
          "wallet_debit_self",
          {
            p_amount: intendedWalletAmount,
            p_description: `Wallet spend for booking ${booking.booking_number}`,
            p_reference_id: booking.id,
            p_reference_type: "booking",
            p_tenant_id: walletLedgerTenantId,
          }
        );

        if (walletErr || !debitResult) {
          return handleApiError(
            walletErr ?? new Error("Wallet debit did not complete"),
            walletErr?.message || "We could not debit your wallet. Please try again.",
            "WALLET_ERROR",
            400
          );
        }

        // Debit confirmed — record the wallet leg and reduce the collectible.
        walletAmountApplied = intendedWalletAmount;

        await (supabaseAdmin.from("bookings") as any)
          .update({ wallet_amount: walletAmountApplied })
          .eq("id", booking.id)
          .eq("customer_id", v.customerId);

        await ensureWalletGiftBookingPayments(supabaseAdmin, {
          bookingId: booking.id,
          tenantId: booking.tenant_id,
          walletAmount: walletAmountApplied,
          giftCardAmount: 0,
          initialStatus: paymentMethod === "card" && amountToCollect > 0 ? "pending" : "completed",
        });

        amountToCollect = Math.max(0, subtractMoney(amountToCollect, walletAmountApplied));
      }
    } catch (e: any) {
      return handleApiError(e, e?.message || "Wallet payment failed", "WALLET_ERROR", 400);
    }
  }

  // Gift-card payment method must settle the full collectible via gift. Never return
  // paymentUrl=null while a remainder exists — the client would navigate as if checkout succeeded.
  // `public/bookings` calls `releaseBookingSlotAfterPaymentFailure` when this returns an error,
  // which voids any reserved gift card and reverses wallet debits.
  if (paymentMethod === "giftcard" && amountToCollect > 0) {
    return handleApiError(
      new Error("Gift card does not cover the full booking amount"),
      "This gift card does not cover the full amount. Use card payment to combine a gift card with a card.",
      "INSUFFICIENT_GIFT_CARD_BALANCE",
      400
    );
  }

  // ── Fully covered by gift card / wallet → mark paid immediately ──────────
  if (amountToCollect <= 0) {
    const appointmentSettings = await getAppointmentSettingsFromDB(
      supabaseAdmin,
      draft.provider_id
    );
    const shouldAutoConfirmStatus = !appointmentSettings.requireConfirmationForBookings;

    // Loyalty debited at booking create (createBookingRecord).
    const effectivePaymentStatus = isDepositPayment ? "partially_paid" : "paid";

    if (giftCardAmountApplied > 0) {
      const { data: captured, error: captureErr } = await (supabaseAdmin.rpc as any)(
        "capture_gift_card_redemption",
        { p_booking_id: booking.id },
      );
      if (captureErr || !giftCardCaptureSucceeded(captured)) {
        return handleApiError(
          captureErr ?? new Error("Gift card could not be captured"),
          captureErr?.message || "Gift card could not be captured.",
          "GIFT_CARD_INVALID",
          400,
        );
      }
    }

    await ensureWalletGiftBookingPayments(supabaseAdmin, {
      bookingId: booking.id,
      tenantId: booking.tenant_id,
      walletAmount: walletAmountApplied,
      giftCardAmount: giftCardAmountApplied,
      initialStatus: "pending",
    });

    // A booking paid only by reschedule credit gets its ledger from the credit
    // leg in finalizeRescheduleCarryOver; posting a zero-tender row here would
    // book the full total before that money moves.
    const creditOnly =
      rescheduleCreditApplied > 0 && addMoney(walletAmountApplied, giftCardAmountApplied) <= 0;
    if (!creditOnly) {
      await insertNoGatewayLedger(supabaseAdmin, {
        booking,
        draft,
        v,
        giftCardAmountApplied,
        giftCardCode,
        walletAmountApplied,
        marketTenantId: flagTenantId,
        isDeposit: isDepositPayment,
      });
    }

    await (supabaseAdmin.from("bookings") as any)
      .update({
        payment_status: effectivePaymentStatus,
        payment_provider:
          walletAmountApplied > 0 || rescheduleCreditApplied > 0 ? "wallet" : "gift_card",
        payment_date: new Date().toISOString(),
        status: shouldAutoConfirmStatus ? "confirmed" : "pending",
      })
      .eq("id", booking.id)
      .eq("customer_id", v.customerId);

    await completeWalletGiftSyntheticPayments(supabaseAdmin, booking.id, {
      paymentLegSuffix: "",
    });

    // §Promo-usage (audit 2026-06): the Paystack webhook was the only path that
    // recorded promotion usage, so wallet/gift-settled bookings never counted —
    // letting a limited code be reused indefinitely. Record it here too (settled).
    if (v.promotionId && v.promoDiscountAmount > 0) {
      await recordPromotionUsage(supabaseAdmin, {
        promotionId: v.promotionId,
        userId: v.customerId,
        bookingId: booking.id,
        discountAmount: v.promoDiscountAmount,
      });
    }

    if (recurringSubscribeEligible) {
      const recurringPay = paymentMethod === "cash" ? "cash" : "card";
      const sub = await insertCustomerRecurringSeriesFromPaidBooking({
        admin: supabaseAdmin,
        bookingId: booking.id,
        customerId: v.customerId,
        frequency: validatedDraft.subscribe_recurring!.frequency,
        paymentMethod: recurringPay,
      });
      if (sub.ok === false) {
        console.error("[recurring] insert after no-gateway payment:", sub.message);
      }
    }

    invalidateProviderBookingsReadCache(draft.provider_id);

    if (isReschedule) {
      await finalizeRescheduleForCommittedBooking(supabaseAdmin, booking.id);
    }

    return {
      paymentUrl: null,
      paymentReference: null,
      walletAmountApplied,
      giftCardAmountApplied,
      paystackAmount: 0,
    };
  }

  // ── Card payment ─────────────────────────────────────────────────────────
  let paymentUrl: string | null = null;
  let paymentReference: string | null = null;

  if (paymentMethod === "card") {
    const psp = await getPaymentProviderForTenant(flagTenantId);
    const onlineCardEnabled = await isOnlineCardEnabledForTenant(flagTenantId);
    const cardGateway = psp?.provider.id ?? null;

    if (!onlineCardEnabled || !cardGateway) {
      return handleApiError(
        new Error("Online card payment is currently unavailable"),
        "Online card payment is currently unavailable. Please choose cash or another method.",
        "FEATURE_DISABLED",
        400
      );
    }

    const savedCardProvider = cardGateway.toLowerCase();

    const fxReady = await assertReportingCurrencyReady(supabaseAdmin, v.currency);
    if (fxReady.ok === false) {
      return handleApiError(
        new Error(fxReady.message),
        fxReady.message,
        fxReady.code,
        503
      );
    }

    const { data: userEmailRow } = await supabase
      .from("users")
      .select("email")
      .eq("id", v.customerId)
      .single();

    const email = userEmailRow?.email;
    if (!email) {
      return handleApiError(
        new Error("User email is required for payment"),
        "User email is required",
        "VALIDATION_ERROR",
        400
      );
    }

    const reference = generateTransactionReference("booking", booking.id);
    paymentReference = reference;
    const baseUrl =
      process.env.NEXT_PUBLIC_APP_URL?.replace(/\/$/, "") ||
      process.env.NEXT_PUBLIC_SITE_URL?.replace(/\/$/, "") ||
      "https://www.beautonomi.com";
    const embedReturn = validateHttpsReturnUrl(validatedDraft.embed_return_url);
    const webSuccessPath = appendSignedEmbedReturnToSuccessUrl(
      `/checkout/success?booking_id=${encodeURIComponent(booking.id)}&booking_number=${encodeURIComponent(booking.booking_number || "")}`,
      {
        embed: validatedDraft.embed === true,
        returnUrl: embedReturn,
        bookingId: booking.id,
      },
    );
    const webSuccessUrl = `${baseUrl}${webSuccessPath}`;
    const clientCb = validatedDraft.paystack_callback_url?.trim();
    const cancelQuery = new URLSearchParams({ booking_id: booking.id });
    if (validatedDraft.hold_id) cancelQuery.set("hold_id", validatedDraft.hold_id);
    if (validatedDraft.reschedule_booking_id) {
      cancelQuery.set("reschedule_booking_id", validatedDraft.reschedule_booking_id);
    }
    if (validatedDraft.embed === true) cancelQuery.set("embed", "1");
    const hostedBooking = resolveHostedCheckoutCallbacks({
      baseUrl,
      clientCallbackUrl: clientCb || undefined,
      defaultSuccessPath: webSuccessPath.startsWith("/") ? webSuccessPath.split("?")[0]! : "/checkout/success",
      defaultCancelPath: `/checkout/cancelled?${cancelQuery.toString()}`,
      query: {
        booking_id: booking.id,
        booking_number: booking.booking_number || undefined,
      },
    });
    const callbackUrl =
      validatedDraft.embed === true && embedReturn
        ? webSuccessUrl
        : hostedBooking.successUrl;
    const bookingCancelAction = hostedBooking.cancelUrl;

    const savedPaymentMethodId = validatedDraft.payment_method_id ?? null;
    const saveCard = validatedDraft.save_card === true;
    const setAsDefault = validatedDraft.set_as_default === true;

    if (savedPaymentMethodId) {
      // ── Saved card charge ──────────────────────────────────────────────
      const { data: savedCard, error: cardError } = await (supabase.from("payment_methods") as any)
        .select("*")
        .eq("id", savedPaymentMethodId)
        .eq("user_id", v.customerId)
        .eq("is_active", true)
        .eq("provider", savedCardProvider)
        .single();

      if (cardError || !savedCard) {
        return handleApiError(
          new Error("Saved payment method not found"),
          "Saved payment method not found or invalid",
          "NOT_FOUND",
          404
        );
      }
      if (isPaymentMethodExpired(savedCard.expiry_month, savedCard.expiry_year)) {
        return handleApiError(
          new Error("Saved payment method has expired"),
          "This saved card has expired. Please remove it and pay with a new card.",
          "CARD_EXPIRED",
          400
        );
      }

      // §Booking-slot-audit 2026-05: last-gate slot revalidation parity.
      // `/api/payments/charge-saved-card` already calls this helper, but the
      // direct public-booking path went straight to `chargeAuthorization`
      // without a final hold/conflict/calendar-block check. A race between
      // booking insert and Paystack charge (or a calendar block added in the
      // last few seconds) could let us capture money for a slot another
      // customer already locked. Fail safe before money moves.
      {
        const slotOk = await revalidateBookingSlotBeforePayment(supabaseAdmin, booking.id);
        if (slotOk.ok === false) {
          return errorResponse(slotOk.message, slotOk.code, 409);
        }
      }

      const loyaltyPointsRedeemed = v.loyaltyPointsRedeemed ?? 0;

      const savedCardMeta = {
        booking_id: booking.id,
        customer_id: v.customerId,
        amount_to_collect: amountToCollect,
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
        payment_method_id: savedPaymentMethodId,
        hold_id: validatedDraft.hold_id || null,
        loyalty_points_used: loyaltyPointsRedeemed > 0 ? loyaltyPointsRedeemed : undefined,
        loyalty_discount_amount:
          v.loyaltyDiscountAmount > 0 ? v.loyaltyDiscountAmount : undefined,
        ...(recurringSubscribeEligible
          ? { subscribe_recurring_frequency: validatedDraft.subscribe_recurring!.frequency }
          : {}),
      };

      if (savedCardProvider === "stripe") {
        const stripePmId = String(savedCard.provider_payment_method_id ?? "").trim();
        const stripeCharge = await chargeStripeOffSession({
          tenantId: flagTenantId,
          reference,
          email,
          amountInSmallestUnit: convertToSmallestUnit(amountToCollect, v.currency),
          currency: v.currency,
          stripePaymentMethodId: stripePmId,
          metadata: savedCardMeta,
        });
        if (stripeCharge.ok === false && stripeCharge.pending === true) {
          paymentUrl = null;
          paymentReference = stripeCharge.reference;
        } else if (stripeCharge.ok === false) {
          return handleApiError(
            new Error(stripeCharge.message),
            stripeCharge.message || "Failed to charge saved card",
            "PAYMENT_FAILED",
            400,
          );
        } else {
        paymentUrl = null;
        paymentReference = stripeCharge.reference;
        try {
          const { getStripeClient } = await import("@/lib/payments/stripe-server");
          const { settleStripePaymentIntentSucceeded } = await import(
            "@/lib/payments/settle-stripe-online-payment"
          );
          const stripe = await getStripeClient(flagTenantId);
          const intent = await stripe.paymentIntents.retrieve(stripeCharge.paymentIntentId, {
            expand: ["latest_charge.balance_transaction"],
          });
          await settleStripePaymentIntentSucceeded(
            intent as Parameters<typeof settleStripePaymentIntentSucceeded>[0],
            supabaseAdmin,
          );
          await syncBookingAfterPaystackSuccess(supabaseAdmin, booking.id, {
            paymentReference: stripeCharge.reference,
            paymentProvider: "stripe",
          });
          if (giftCardAmountApplied > 0) {
            const { data: captured, error: captureErr } = await (supabaseAdmin.rpc as any)(
              "capture_gift_card_redemption",
              { p_booking_id: booking.id },
            );
            if (captureErr || captured === false || captured === null) {
              const captureMessage = String(captureErr?.message || "");
              if (/expired|no longer active/i.test(captureMessage)) {
                await clearRestoredGiftCardHold(supabaseAdmin, booking.id, captureErr);
              } else if (captureErr) {
                const { rememberGiftCaptureStillDue } = await import(
                  "@/lib/bookings/rollback-collectible-split-leg"
                );
                await rememberGiftCaptureStillDue(supabaseAdmin, booking.id, booking.tenant_id ?? null);
              } else if (giftCardCaptureAnswer(captured) === "absent") {
                await supabaseAdmin
                  .from("bookings")
                  .update({ gift_card_amount: 0, gift_card_id: null, payment_status: "partially_paid" })
                  .eq("id", booking.id);
              } else {
                const { rememberGiftCaptureStillDue } = await import(
                  "@/lib/bookings/rollback-collectible-split-leg"
                );
                await rememberGiftCaptureStillDue(supabaseAdmin, booking.id, booking.tenant_id ?? null);
              }
            }
          }
          if (recurringSubscribeEligible) {
            try {
              await insertCustomerRecurringSeriesFromPaidBooking({
                admin: supabaseAdmin,
                bookingId: booking.id,
                customerId: v.customerId,
                frequency: validatedDraft.subscribe_recurring!.frequency,
                paymentMethod: "card",
              });
            } catch {
              /* non-fatal */
            }
          }
        } catch (reconcileErr) {
          console.error(
            "[process-payment] post-stripe saved-card reconcile threw; webhook will reconcile",
            { bookingId: booking.id, err: reconcileErr },
          );
        }
        }
      } else if (
        savedCardProvider === "flutterwave" &&
        isFlutterwaveSavedCardToken(String(savedCard.provider_payment_method_id ?? ""))
      ) {
        const flwToken = String(savedCard.provider_payment_method_id ?? "").trim();
        const flwCharge = await chargeAndSettleFlutterwaveOffSession(supabaseAdmin, {
          tenantId: flagTenantId,
          token: flwToken,
          email,
          amountInSmallestUnit: convertToSmallestUnit(amountToCollect, v.currency),
          currency: v.currency,
          reference,
          metadata: savedCardMeta,
        });
        if (flwCharge.ok === false && flwCharge.pending) {
          paymentUrl = null;
          paymentReference = reference;
        } else if (flwCharge.ok === false) {
          return handleApiError(
            new Error(flwCharge.message),
            flwCharge.message || "Failed to charge saved card",
            "PAYMENT_FAILED",
            400,
          );
        } else {
        paymentUrl = null;
        paymentReference = reference;
        try {
          await syncBookingAfterPaystackSuccess(supabaseAdmin, booking.id, {
            paymentReference: reference,
            paymentProvider: "flutterwave",
          });
          if (giftCardAmountApplied > 0) {
            const { data: captured, error: captureErr } = await (supabaseAdmin.rpc as any)(
              "capture_gift_card_redemption",
              { p_booking_id: booking.id },
            );
            if (captureErr || captured === false || captured === null) {
              const captureMessage = String(captureErr?.message || "");
              if (/expired|no longer active/i.test(captureMessage)) {
                await clearRestoredGiftCardHold(supabaseAdmin, booking.id, captureErr);
              } else if (captureErr) {
                const { rememberGiftCaptureStillDue } = await import(
                  "@/lib/bookings/rollback-collectible-split-leg"
                );
                await rememberGiftCaptureStillDue(supabaseAdmin, booking.id, booking.tenant_id ?? null);
              } else if (giftCardCaptureAnswer(captured) === "absent") {
                await supabaseAdmin
                  .from("bookings")
                  .update({ gift_card_amount: 0, gift_card_id: null, payment_status: "partially_paid" })
                  .eq("id", booking.id);
              } else {
                const { rememberGiftCaptureStillDue } = await import(
                  "@/lib/bookings/rollback-collectible-split-leg"
                );
                await rememberGiftCaptureStillDue(supabaseAdmin, booking.id, booking.tenant_id ?? null);
              }
            }
          }
        } catch (reconcileErr) {
          await clearRestoredGiftCardHold(supabaseAdmin, booking.id, reconcileErr);
          console.error("[process-payment] post-flutterwave saved-card reconcile threw", {
            bookingId: booking.id,
            err: reconcileErr,
          });
        }
        }
      } else {
      let chargeResult: Awaited<ReturnType<typeof chargeAuthorization>>;
      try {
        chargeResult = await chargeAuthorization(
          savedCard.provider_payment_method_id,
          email,
          convertToSmallestUnit(amountToCollect, v.currency),
          {
            booking_id: booking.id,
            customer_id: v.customerId,
            amount_to_collect: amountToCollect,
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
            payment_method_id: savedPaymentMethodId,
            hold_id: validatedDraft.hold_id || null,
            loyalty_points_used: loyaltyPointsRedeemed > 0 ? loyaltyPointsRedeemed : undefined,
            loyalty_discount_amount:
              v.loyaltyDiscountAmount > 0 ? v.loyaltyDiscountAmount : undefined,
            ...(recurringSubscribeEligible
              ? { subscribe_recurring_frequency: validatedDraft.subscribe_recurring!.frequency }
              : {}),
          },
          { tenantId: flagTenantId, reference, currency: v.currency }
        );
      } catch (chargeErr) {
        // §Risk-hardening 2026-04: Paystack saved-card charge threw before we
        // got ANY response. Money has NOT moved. Return a clean 4xx/5xx so
        // the outer route releases the slot and the client shows a payment
        // error instead of a generic "failed to create booking" 500.
        console.error("[process-payment] chargeAuthorization threw:", chargeErr);
        return handleApiError(
          chargeErr,
          "Payment provider is temporarily unavailable. Please try again in a moment or use a different card.",
          "PAYMENT_INIT_FAILED",
          502
        );
      }

      if (!chargeResult.status) {
        return handleApiError(
          new Error(chargeResult.message || "Payment failed"),
          "Failed to charge saved card",
          "PAYMENT_FAILED",
          400
        );
      }

      const chargeStatus = String((chargeResult.data as { status?: string } | undefined)?.status ?? "");
      const savedCardOutcome = classifySavedCardChargeStatus(chargeStatus);
      if (savedCardOutcome === "failed") {
        return errorResponse(
          chargeResult.message ||
            "Failed to charge saved card. Try again or use a different card.",
          "CHARGE_FAILED",
          402,
        );
      }

      if (savedCardOutcome === "still_open") {
        paymentUrl = null;
        paymentReference = reference;
      } else if (savedCardOutcome === "hosted_fallback") {
        const fallbackReference = generateTransactionReference("booking", booking.id);
        const hostedResult = await initializeHostedBookingPayment({
          supabase,
          supabaseAdmin,
          draft,
          validatedDraft,
          v,
          booking,
          flagTenantId,
          email,
          reference: fallbackReference,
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
          loyaltyPointsRedeemed: v.loyaltyPointsRedeemed ?? 0,
        });
        if (hostedResult instanceof Response) return hostedResult;
        paymentUrl = hostedResult.paymentUrl;
        paymentReference = hostedResult.paymentReference;
      } else {
      paymentUrl = null;

      // §Risk-hardening 2026-04: Paystack already captured money. Everything
      // below is reconciliation + ledger bookkeeping. A single DB hiccup here
      // must NOT be allowed to throw out of the route, because the outer
      // catch would return a 500 → the mobile/web client will retry the
      // whole booking flow → DOUBLE CHARGE. The Paystack webhook already
      // runs the same reconciliation via charge.success, so losing any of
      // these writes is recoverable; losing idempotency of the caller is
      // not. Wrap the whole tail in try/catch and log loudly.
      try {
        const chargeData = chargeResult.data as {
          id?: number;
          reference?: string;
          amount?: number;
        };
        const amountMajor =
          typeof chargeData.amount === "number"
            ? convertFromSmallestUnit(chargeData.amount, v.currency)
            : amountToCollect;
        paymentReference = chargeData.reference ?? reference;
        const recordedPayment = await recordBookingPaystackPayment(supabaseAdmin, {
          bookingId: booking.id,
          tenantId: booking.tenant_id ?? null,
          reference: chargeData.reference ?? reference,
          transactionId: chargeData.id ?? null,
          amountMajor,
          source: "process_payment_saved_card",
          paymentOption: v.provider.requires_deposit ? paymentOption : "full",
          requiresDeposit: Boolean(v.provider.requires_deposit),
          paymentMethodId: savedPaymentMethodId,
          notes: `Saved card charge. Ref: ${chargeData.reference ?? reference}`,
        });
        if (recordedPayment.ok === false) {
          console.error(
            "[process-payment] failed to record saved-card booking_payments row after charge",
            {
              bookingId: booking.id,
              reference: chargeData.reference ?? reference,
              reason: recordedPayment.reason,
              error: recordedPayment.error,
            }
          );
        }

        let giftForLedger = giftCardAmountApplied;
        if (giftCardAmountApplied > 0) {
          try {
            const { data: captureResult, error: captureErr } = await (supabaseAdmin.rpc as any)(
              "capture_gift_card_redemption",
              {
                p_booking_id: booking.id,
              }
            );
            if (captureErr) throw captureErr;
            if (giftCardCaptureAnswer(captureResult) === "absent") {
              giftForLedger = 0;
              console.warn("[process-payment] saved-card gift card capture returned no capture", {
                bookingId: booking.id,
                giftCardAmountApplied,
              });
              await supabaseAdmin
                .from("bookings")
                .update({ gift_card_id: null, gift_card_amount: 0 })
                .eq("id", booking.id);
            } else if (giftCardCaptureAnswer(captureResult) === "unknown") {
              const { rememberGiftCaptureStillDue } = await import(
                "@/lib/bookings/rollback-collectible-split-leg"
              );
              await rememberGiftCaptureStillDue(supabaseAdmin, booking.id, booking.tenant_id ?? null);
            }
          } catch (giftCaptureErr) {
            const captureMessage =
              giftCaptureErr instanceof Error ? giftCaptureErr.message : String(giftCaptureErr ?? "");
            if (/expired|no longer active/i.test(captureMessage)) {
              giftForLedger = 0;
              await clearRestoredGiftCardHold(supabaseAdmin, booking.id, giftCaptureErr);
            } else {
              const { rememberGiftCaptureStillDue } = await import(
                "@/lib/bookings/rollback-collectible-split-leg"
              );
              await rememberGiftCaptureStillDue(supabaseAdmin, booking.id, booking.tenant_id ?? null);
            }
            console.error(
              "[process-payment] saved-card gift card capture did not finish; the gift stays on the visit until the next sweep",
              { bookingId: booking.id, err: giftCaptureErr },
            );
          }
        }

        const settlement = await recordPaystackBookingSettlement(supabaseAdmin, {
          bookingId: booking.id,
          reference: chargeData.reference ?? reference,
          amountMajor,
          feesSmallestOrMajor:
            typeof (chargeData as { fees?: number }).fees === "number"
              ? (chargeData as { fees?: number }).fees
              : 0,
          bookingPaymentId: recordedPayment.ok ? recordedPayment.bookingPaymentId : null,
          isDeposit: isDepositPayment,
          walletAmountApplied,
          giftCardAmountApplied: giftForLedger,
          feeSource: "process_payment_saved_card",
          metadata: { source: "process_payment_saved_card" },
        });
        if (!settlement.ok) {
          console.error(
            "[process-payment] ledger settlement failed after saved-card charge; reconcile cron will retry",
            { bookingId: booking.id, reference: chargeData.reference ?? reference, settlement },
          );
        }

        if (settlement.ok && (walletAmountApplied > 0 || giftForLedger > 0)) {
          if (giftForLedger > 0) {
            await ensureWalletGiftBookingPayments(supabaseAdmin, {
              bookingId: booking.id,
              tenantId: booking.tenant_id,
              walletAmount: walletAmountApplied,
              giftCardAmount: giftForLedger,
              initialStatus: "pending",
            });
          }
          await completeWalletGiftSyntheticPayments(supabaseAdmin, booking.id, {
            paymentLegSuffix: "",
          });
        }

        try {
          await syncBookingAfterPaystackSuccess(supabaseAdmin, booking.id, {
            paymentReference: chargeData?.reference,
            paymentProvider: "paystack",
          });
        } catch (syncErr) {
          console.error(
            "[process-payment] syncBookingAfterPaystackSuccess threw after successful saved-card charge; webhook will reconcile",
            { bookingId: booking.id, reference: chargeData?.reference, err: syncErr }
          );
        }

        if (recurringSubscribeEligible) {
          try {
            const sub = await insertCustomerRecurringSeriesFromPaidBooking({
              admin: supabaseAdmin,
              bookingId: booking.id,
              customerId: v.customerId,
              frequency: validatedDraft.subscribe_recurring!.frequency,
              paymentMethod: "card",
            });
            if (sub.ok === false) {
              console.error("[recurring] insert after saved card charge:", sub.message);
            }
          } catch (recurringErr) {
            console.error(
              "[process-payment] insertCustomerRecurringSeriesFromPaidBooking threw after saved-card charge",
              { bookingId: booking.id, err: recurringErr }
            );
          }
        }

        try {
          const { error: savedCardPaymentRowError } = await (supabaseAdmin.from("payments") as any).insert({
            booking_id: booking.id,
            user_id: v.customerId,
            provider_id: draft.provider_id,
            payment_number: "",
            amount: amountToCollect,
            currency: v.currency,
            status: "completed",
            payment_provider: savedCardProvider,
            payment_provider_transaction_id: chargeResult.data.reference,
            payment_provider_response: chargeResult,
            payment_method_id: savedPaymentMethodId,
            description: `Payment for booking ${booking.booking_number}`,
            metadata: {
              payment_option: v.provider.requires_deposit ? paymentOption : "full",
              gift_card_amount_applied: giftCardAmountApplied,
              gift_card_code: giftCardCode || null,
              wallet_amount_applied: walletAmountApplied,
              saved_card_used: true,
            },
          });
          if (savedCardPaymentRowError) {
            console.error(
              "[process-payment] saved-card payments row was not stored",
              { bookingId: booking.id, err: savedCardPaymentRowError },
            );
          }
        } catch (paymentRowErr) {
          console.error(
            "[process-payment] legacy payments insert threw after saved-card charge; webhook will reconcile",
            { bookingId: booking.id, err: paymentRowErr }
          );
        }
      } catch (reconcileErr) {
        // Catch-all: something outside the inner try/catches above still
        // threw (e.g. an await we added later forgot its wrapper). Do NOT
        // bubble; return success so the client doesn't retry.
        console.error(
          "[process-payment] post-charge reconcile threw; returning success to prevent double charge",
          { bookingId: booking.id, err: reconcileErr }
        );
      }
      }
      }
    } else {
      const hostedResult = await initializeHostedBookingPayment({
        supabase,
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
        loyaltyPointsRedeemed: v.loyaltyPointsRedeemed ?? 0,
      });
      if (hostedResult instanceof Response) return hostedResult;
      paymentUrl = hostedResult.paymentUrl;
      paymentReference = hostedResult.paymentReference;
    }
  }

  // ── Cash payment — explicitly mark as pending (pay at appointment) ──────────
  // DESIGN DECISION: No booking_payments row is created here for customer cash bookings.
  // Cash means "pay at the salon" — money hasn't been collected yet.
  // When the provider later marks the booking as paid (via mark-paid endpoint),
  // a booking_payments row is created, which fires the DB trigger
  // (create_finance_ledger_from_payment) to generate finance_transactions entries.
  // This ensures cash revenue only appears in reports when actually collected.
  if (paymentMethod === "cash") {
    const appointmentSettings = await getAppointmentSettingsFromDB(
      supabaseAdmin,
      draft.provider_id
    );
    const cashStatus = appointmentSettings.requireConfirmationForBookings ? "pending" : "confirmed";
    await (supabaseAdmin.from("bookings") as any)
      .update({
        payment_provider: "cash",
        payment_status: "pending",
        payment_method: "cash",
        status: cashStatus,
      })
      .eq("id", booking.id)
      .eq("customer_id", v.customerId);

    // §Promo-usage (audit 2026-06): count the promotion on cash bookings too, so a
    // limited code cannot be reused indefinitely via the cash path. Recorded at
    // commitment time; cancellation restoring usage is tracked separately.
    if (v.promotionId && v.promoDiscountAmount > 0) {
      await recordPromotionUsage(supabaseAdmin, {
        promotionId: v.promotionId,
        userId: v.customerId,
        bookingId: booking.id,
        discountAmount: v.promoDiscountAmount,
      });
    }

    if (recurringSubscribeEligible) {
      const sub = await insertCustomerRecurringSeriesFromPaidBooking({
        admin: supabaseAdmin,
        bookingId: booking.id,
        customerId: v.customerId,
        frequency: validatedDraft.subscribe_recurring!.frequency,
        paymentMethod: "cash",
      });
      if (sub.ok === false) {
        console.error("[recurring] insert after cash booking:", sub.message);
      }
    }

    // Pay-at-venue: the replacement is committed now, so the original is
    // released and the credit reduces what the provider collects in person.
    if (isReschedule) {
      await finalizeRescheduleForCommittedBooking(supabaseAdmin, booking.id);
    }
  }

  invalidateProviderBookingsReadCache(draft.provider_id);

  return {
    paymentUrl,
    paymentReference,
    walletAmountApplied,
    giftCardAmountApplied,
    paystackAmount: paymentMethod === "card" ? amountToCollect : 0,
  };
}

// ─── Private helpers ──────────────────────────────────────────────────────────

/** Failures are retried by the settle-pending-cancellations cron. */
async function finalizeRescheduleForCommittedBooking(
  admin: SupabaseClient,
  bookingId: string,
): Promise<void> {
  try {
    const { finalizeRescheduleCarryOver } = await import("@/lib/bookings/reschedule-carry-over");
    const result = await finalizeRescheduleCarryOver(admin, bookingId);
    if (!result.ok) {
      console.error("[process-payment] reschedule carry-over not finalized", bookingId, result.reason);
    }
  } catch (err) {
    console.error("[process-payment] reschedule carry-over threw", bookingId, err);
  }
}

/**
 * Insert payment_transactions + finance_transactions when no external gateway
 * is involved (gift-card / wallet covers the full amount).
 * The client must be the service role. Authenticated has no INSERT policy on
 * these tables, and a customer cannot read the provider ledger used to avoid
 * a double post.
 */
/** Capture RPC restores the balance and raises when the card expired or was deactivated. */
async function clearRestoredGiftCardHold(
  admin: { from: (table: string) => any },
  bookingId: string,
  err: unknown,
): Promise<void> {
  const message = err instanceof Error ? err.message : String(err ?? "");
  if (!/expired|no longer active/i.test(message)) return;
  await admin
    .from("bookings")
    .update({
      gift_card_amount: 0,
      gift_card_id: null,
      payment_status: "partially_paid",
    })
    .eq("id", bookingId);
}

async function insertNoGatewayLedger(
  supabase: SupabaseClient,
  ctx: {
    booking: PublicBookingPaymentRow;
    draft: BookingDraft;
    v: ValidatedBookingData;
    giftCardAmountApplied: number;
    giftCardCode: string;
    walletAmountApplied: number;
    marketTenantId?: string | null;
    isDeposit?: boolean;
  }
) {
  const {
    booking,
    draft,
    v,
    giftCardAmountApplied,
    giftCardCode: _giftCardCode,
    walletAmountApplied,
    marketTenantId,
    isDeposit = false,
  } = ctx;

  const financeTenantId = await resolveTenantIdForFinanceLedger(supabase, {
    tenant_id: booking.tenant_id ?? marketTenantId ?? null,
    provider_id: draft.provider_id,
  });

  const resolvedTenantId = booking.tenant_id ?? marketTenantId ?? null;
  const commissionRate = await resolveCommissionPercentageForBooking(supabase, {
    bookingId: booking.id as string,
    tenantId: resolvedTenantId,
    providerId: draft.provider_id,
  });

  const amountCollected = addMoney(walletAmountApplied, giftCardAmountApplied);
  const effectiveAmount = amountCollected > 0 ? amountCollected : v.totalAmount;

  const settlementMethod =
    walletAmountApplied > 0 && giftCardAmountApplied > 0
      ? "wallet_and_gift_card"
      : walletAmountApplied > 0
        ? "wallet"
        : giftCardAmountApplied > 0
          ? "gift_card"
          : "package_entitlement";
  const settlementLabel =
    settlementMethod === "wallet_and_gift_card"
      ? "wallet + gift card"
      : settlementMethod === "wallet"
        ? "wallet"
        : settlementMethod === "gift_card"
          ? "gift card"
          : "package/entitlement";

  const internalRef = `${settlementMethod}_booking_${booking.id}`;

  const commissionContext = await fetchBookingCommissionContext(supabase, booking.id, {
    chargeAmount: effectiveAmount,
    excludeReference: internalRef,
  });
  const postBookingLevelFees =
    !isDeposit && !commissionContext.bookingLevelItemsAlreadyPosted;
  const pendingCatchUpNet = postBookingLevelFees
    ? sumPendingBookingLevelCatchUpNet({
        tipAmount: v.tipAmount,
        travelFee: v.travelFee,
        platformFee: v.serviceFeeAmount,
        existingTypes: commissionContext.existingBookingLevelTypes,
      })
    : 0;
  const postedLegsForResidual =
    commissionContext.postedLegsSum +
    (commissionContext.bookingLevelItemsAlreadyPosted ? pendingCatchUpNet : 0);

  const scaledCommissionBase = resolveCommissionBaseForBookingPayment({
    paymentAmount: effectiveAmount,
    bookingTotal: v.totalAmount,
    platformFee: v.serviceFeeAmount,
    tip: v.tipAmount,
    tax: v.taxAmount,
    travel: v.travelFee,
    postedLegsSum: postedLegsForResidual,
    cumulativePaid: commissionContext.cumulativePaid,
    bookingLevelItemsAlreadyPosted: commissionContext.bookingLevelItemsAlreadyPosted,
  });

  const platformCommission =
    commissionRate > 0 ? percentOf(scaledCommissionBase, commissionRate) : 0;

  const providerEarnings = subtractMoney(scaledCommissionBase, platformCommission);

  const { error: paymentTxError } = await (supabase.from("payment_transactions") as any).insert({
    booking_id: booking.id,
    reference: internalRef,
    amount: effectiveAmount,
    fees: 0,
    net_amount: effectiveAmount,
    status: "success",
    provider: settlementMethod === "wallet_and_gift_card" ? "wallet" : settlementMethod,
    transaction_type: "charge",
    metadata: {
      kind: `${settlementMethod}_booking`,
      gift_card_amount_applied: giftCardAmountApplied,
      wallet_amount_applied: walletAmountApplied,
      settlement_method: settlementMethod,
    },
    created_at: new Date().toISOString(),
  });
  if (paymentTxError) {
    throw new Error(paymentTxError.message || "Failed to record the payment");
  }

  // Idempotency: skip ledger writes if a payment row already exists for this booking
  // (prevents duplicates if this function is ever retried after a partial failure).
  const { data: existingLedgerPayment, error: existingLedgerError } = await (
    supabase.from("finance_transactions") as any
  )
    .select("id")
    .eq("booking_id", booking.id)
    .eq("transaction_type", "payment")
    .maybeSingle();
  if (existingLedgerError) {
    throw new Error(existingLedgerError.message || "Failed to read the booking ledger");
  }

  if (existingLedgerPayment) {
    console.log(
      `[process-payment] finance_transactions already present for booking ${booking.id} (${settlementMethod}) — skipping duplicate write.`
    );
    return { paymentUrl: null };
  }

  const now = new Date().toISOString();
  const { error: ledgerError } = await (supabase.from("finance_transactions") as any).insert([
    {
      booking_id: booking.id,
      provider_id: draft.provider_id,
      tenant_id: financeTenantId,
      transaction_type: "payment",
      amount: scaledCommissionBase,
      fees: 0,
      commission: platformCommission,
      net: platformCommission,
      description: `Payment for booking ${booking.booking_number} (${settlementLabel})`,
      created_at: now,
    },
    {
      booking_id: booking.id,
      provider_id: draft.provider_id,
      tenant_id: financeTenantId,
      transaction_type: "provider_earnings",
      amount: providerEarnings,
      fees: 0,
      commission: 0,
      net: providerEarnings,
      description: `Provider earnings for booking ${booking.booking_number} (${settlementLabel})`,
      created_at: now,
    },
    ...(postBookingLevelFees && v.tipAmount > 0
      ? [
          {
            booking_id: booking.id,
            provider_id: draft.provider_id,
            tenant_id: financeTenantId,
            transaction_type: "tip",
            amount: v.tipAmount,
            fees: 0,
            commission: 0,
            net: v.tipAmount,
            description: `Tip for booking ${booking.booking_number}`,
            created_at: now,
          },
        ]
      : []),
    ...(postBookingLevelFees && v.taxAmount > 0
      ? [
          {
            booking_id: booking.id,
            provider_id: draft.provider_id,
            tenant_id: financeTenantId,
            transaction_type: "tax",
            amount: v.taxAmount,
            fees: 0,
            commission: 0,
            net: 0,
            description: `Tax for booking ${booking.booking_number}`,
            created_at: now,
          },
        ]
      : []),
    ...(postBookingLevelFees && v.travelFee > 0
      ? [
          {
            booking_id: booking.id,
            provider_id: draft.provider_id,
            tenant_id: financeTenantId,
            transaction_type: "travel_fee",
            amount: v.travelFee,
            fees: 0,
            commission: 0,
            net: v.travelFee,
            description: `Travel fee for booking ${booking.booking_number}`,
            created_at: now,
          },
        ]
      : []),
    ...(postBookingLevelFees && v.serviceFeeAmount > 0
      ? [
          {
            booking_id: booking.id,
            provider_id: draft.provider_id,
            tenant_id: financeTenantId,
            transaction_type: "platform_fee",
            amount: v.serviceFeeAmount,
            fees: 0,
            commission: 0,
            net: v.serviceFeeAmount,
            description: `Platform fee for booking ${booking.booking_number}`,
            created_at: now,
          },
        ]
      : []),
    // Record wallet and gift-card payment sources as separate ledger entries for full audit trail
    ...(walletAmountApplied > 0
      ? [
          {
            booking_id: booking.id,
            provider_id: draft.provider_id,
            tenant_id: financeTenantId,
            transaction_type: "wallet_payment",
            amount: walletAmountApplied,
            fees: 0,
            commission: 0,
            net: walletAmountApplied,
            description: `Wallet payment for booking ${booking.booking_number}`,
            created_at: now,
          },
        ]
      : []),
    ...(giftCardAmountApplied > 0
      ? [
          {
            booking_id: booking.id,
            provider_id: draft.provider_id,
            tenant_id: financeTenantId,
            transaction_type: "gift_card_payment",
            amount: giftCardAmountApplied,
            fees: 0,
            commission: 0,
            net: giftCardAmountApplied,
            description: `Gift card payment for booking ${booking.booking_number}`,
            created_at: now,
          },
        ]
      : []),
    // Gift card liability reduction: when a gift card is redeemed the gift_card_sale entry
    // (recorded at purchase time) represents a deferred liability. The redemption unwinds it.
    ...(giftCardAmountApplied > 0
      ? [
          {
            booking_id: booking.id,
            provider_id: draft.provider_id,
            tenant_id: financeTenantId,
            transaction_type: "gift_card_liability_reduction",
            amount: giftCardAmountApplied,
            fees: 0,
            commission: 0,
            net: -giftCardAmountApplied,
            description: `Gift card liability redeemed for booking ${booking.booking_number}`,
            created_at: now,
          },
        ]
      : []),
    // Promotion discount: record as a negative revenue line so GMV vs net revenue is clear.
    ...(v.promoDiscountAmount > 0
      ? [
          {
            booking_id: booking.id,
            provider_id: draft.provider_id,
            tenant_id: financeTenantId,
            transaction_type: "promotion_discount",
            amount: v.promoDiscountAmount,
            fees: 0,
            commission: 0,
            net: -v.promoDiscountAmount,
            description: `Promotion discount applied to booking ${booking.booking_number}`,
            created_at: now,
          },
        ]
      : []),
    // Membership discount: contra-revenue line for GMV vs net symmetry (mirrors promotion_discount).
    ...(v.membershipDiscountAmount > 0
      ? [
          {
            booking_id: booking.id,
            provider_id: draft.provider_id,
            tenant_id: financeTenantId,
            transaction_type: "membership_discount",
            amount: v.membershipDiscountAmount,
            fees: 0,
            commission: 0,
            net: -v.membershipDiscountAmount,
            description: `Membership discount applied to booking ${booking.booking_number}`,
            created_at: now,
          },
        ]
      : []),
    // Loyalty redemption: contra-revenue line (net negative), matching finalize-custom-offer.
    // Not added to total_amount; posting it here keeps standard paths at ledger parity.
    ...(v.loyaltyDiscountAmount > 0
      ? [
          {
            booking_id: booking.id,
            provider_id: draft.provider_id,
            tenant_id: financeTenantId,
            transaction_type: "loyalty_redemption",
            amount: v.loyaltyDiscountAmount,
            fees: 0,
            commission: 0,
            net: -v.loyaltyDiscountAmount,
            description: `Loyalty redemption applied to booking ${booking.booking_number}`,
            created_at: now,
          },
        ]
      : []),
  ]);
  if (ledgerError) {
    throw new Error(ledgerError.message || "Failed to record the booking ledger");
  }

  if (postBookingLevelFees && v.tipAmount > 0) {
    void import("@/lib/notifications/notify-staff-event")
      .then(({ notifyStaffTipReceivedForBooking }) =>
        notifyStaffTipReceivedForBooking(supabase, booking.id),
      )
      .catch(() => undefined);
  }
}
