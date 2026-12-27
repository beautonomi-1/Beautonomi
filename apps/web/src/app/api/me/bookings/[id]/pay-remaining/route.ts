import { NextRequest } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { getSupabaseServer } from "@/lib/supabase/server";
import {
  requireRoleInApi,
  successResponse,
  notFoundResponse,
  handleApiError,
  errorResponse,
} from "@/lib/supabase/api-helpers";
import { initializeOnlinePayment } from "@/lib/payments/online-payment";
import { resolveHostedCheckoutCallbacks } from "@/lib/payments/resolve-paystack-hosted-callback";
import {
  convertToSmallestUnit,
  generateTransactionReference,
} from "@/lib/payments/paystack";
import { resolvePaymentTenantForBookingRequest } from "@/lib/bookings/resolve-payment-tenant";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import { computeBookingOutstandingDisplay } from "@/lib/bookings/display-invariants";
import { giftCardCaptureSucceeded } from "@/lib/bookings/gift-value-still-due";
import { applyCollectibleGiftAndWallet } from "@/lib/bookings/apply-collectible-gift-wallet";
import { recordCollectibleSettlementLedger } from "@/lib/bookings/record-collectible-settlement-ledger";
import { rollbackCollectibleSplitLeg } from "@/lib/bookings/rollback-collectible-split-leg";
import {
  completeWalletGiftSyntheticPayments,
} from "@/lib/bookings/ensure-wallet-gift-booking-payments";
import { syncBookingAfterPaystackSuccess } from "@/lib/bookings/sync-booking-after-paystack-success";
import { sumPendingWalletGiftBookingPayments } from "@/lib/bookings/ensure-wallet-gift-booking-payments";
import { getEffectiveCheckoutMethods } from "@/lib/payments/provider-checkout-methods";
import {
  clearUncollectedProviderPortalPlatformFeeIfNeeded,
  storedPlatformFeeAmount,
  type BookingFeeClearRow,
} from "@/lib/bookings/provider-booking-platform-fee";
import { z } from "zod";
import {
  subtractMoney,
  addMoney,
  normalizeTipPercentPresets,
  roundCurrency,
  computeDepositDue,
  isAwaitingDeposit,
} from "@beautonomi/utils";
import {
  extractIdempotencyKey,
  lookupIdempotentResponse,
  rememberIdempotentResponse,
} from "@/lib/http/idempotency";

const payRemainingBodySchema = z.object({
  callback_url: z.string().optional(),
  use_wallet: z.boolean().optional(),
  gift_card_code: z.string().optional(),
  tip_amount: z.number().nonnegative().optional(),
  amount_type: z.enum(["deposit", "full"]).optional(),
});

function roundMoney(n: number, currency = "ZAR"): number {
  return roundCurrency(n, currency);
}

async function loadProviderTipSettings(
  providerId: string | null | undefined,
): Promise<{ tipsEnabled: boolean; tipPresets: number[] }> {
  if (!providerId) {
    return { tipsEnabled: true, tipPresets: normalizeTipPercentPresets(undefined) };
  }
  const { data } = await getSupabaseAdmin()
    .from("providers")
    .select("tips_enabled, tip_presets")
    .eq("id", providerId)
    .maybeSingle();
  const row = data as { tips_enabled?: boolean | null; tip_presets?: unknown } | null;
  return {
    tipsEnabled: row?.tips_enabled !== false,
    tipPresets: normalizeTipPercentPresets(row?.tip_presets),
  };
}

/**
 * GET /api/me/bookings/[id]/pay-remaining — preview balance and tip settings.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id: bookingId } = await params;
    const { user } = await requireRoleInApi(["customer"], request);
    const supabase = await getSupabaseServer(request);

    const { data: booking, error: bookingError } = await supabase
      .from("bookings")
      .select(
        "id, customer_id, provider_id, total_amount, total_paid, total_refunded, wallet_amount, gift_card_amount, payment_status, currency, tip_amount, platform_fee_amount, service_fee_amount, status, payment_option, deposit_required, deposit_amount, deposit_due_at",
      )
      .eq("id", bookingId)
      .eq("customer_id", user.id)
      .single();

    if (bookingError || !booking) {
      return notFoundResponse("Booking not found");
    }

    const admin = getSupabaseAdmin();
    const { repairUnpaidGroupTotalsForBooking } = await import(
      "@/lib/bookings/create-group-participant-booking"
    );
    if (await repairUnpaidGroupTotalsForBooking(admin, bookingId).catch(() => false)) {
      const { data: repaired } = await admin
        .from("bookings")
        .select(
          "total_amount, total_paid, total_refunded, wallet_amount, gift_card_amount, payment_status, tip_amount, platform_fee_amount, service_fee_amount",
        )
        .eq("id", bookingId)
        .eq("customer_id", user.id)
        .maybeSingle();
      if (repaired) Object.assign(booking, repaired);
    }
    const { data: bookingRowForClear } = await admin
      .from("bookings")
      .select(
        "id, booking_source, provider_id, currency, total_amount, total_paid, total_refunded, wallet_amount, gift_card_amount, tip_amount, payment_status, payment_reference, platform_fee_amount, service_fee_amount, platform_fee_percentage, service_fee_percentage, platform_fee_paid_by, service_fee_paid_by, deposit_amount",
      )
      .eq("id", bookingId)
      .eq("customer_id", user.id)
      .maybeSingle();

    let totalAmount = Number(booking.total_amount ?? 0);
    let fee = storedPlatformFeeAmount(booking as BookingFeeClearRow);
    if (bookingRowForClear) {
      const feeClear = await clearUncollectedProviderPortalPlatformFeeIfNeeded(
        admin,
        bookingRowForClear as BookingFeeClearRow,
      );
      if (feeClear.cleared) {
        totalAmount = Number(feeClear.booking.total_amount ?? totalAmount);
        fee = 0;
      } else {
        fee = storedPlatformFeeAmount(bookingRowForClear);
      }
    }

    const tipCurrency = booking.currency || LAST_RESORT_CURRENCY;
    const pendingWalletGift = await sumPendingWalletGiftBookingPayments(admin, bookingId, tipCurrency);
    const remaining = computeBookingOutstandingDisplay({
      totalAmount,
      totalPaid: Number(booking.total_paid ?? 0),
      totalRefunded: Number((booking as { total_refunded?: number }).total_refunded ?? 0),
      walletAmount: Number((booking as { wallet_amount?: number }).wallet_amount ?? 0),
      giftCardAmount: Number((booking as { gift_card_amount?: number }).gift_card_amount ?? 0),
      unpaidAdditionalCharges: 0,
      paymentStatus: booking.payment_status,
      pendingWalletGiftAmount: pendingWalletGift,
      currency: tipCurrency,
    });
    const serviceTipBase = Math.max(
      0,
      subtractMoney(
        subtractMoney(totalAmount, Number((booking as { tip_amount?: number }).tip_amount ?? 0), tipCurrency),
        fee,
        tipCurrency,
      ),
    );
    const { tipsEnabled, tipPresets } = await loadProviderTipSettings(
      (booking as { provider_id?: string | null }).provider_id,
    );

    const totalPaidPreview = Number(booking.total_paid ?? 0);
    const totalRefundedPreview = Number((booking as { total_refunded?: number }).total_refunded ?? 0);
    const walletPreview = Number((booking as { wallet_amount?: number }).wallet_amount ?? 0);
    const giftPreview = Number((booking as { gift_card_amount?: number }).gift_card_amount ?? 0);
    const coveredPreview = Math.max(
      Math.max(0, subtractMoney(totalPaidPreview, totalRefundedPreview, tipCurrency)),
      addMoney(walletPreview, giftPreview, tipCurrency),
    );
    const depositDue = computeDepositDue({
      paymentOption: (booking as { payment_option?: string | null }).payment_option,
      depositRequired: (booking as { deposit_required?: boolean | null }).deposit_required,
      depositAmount: (booking as { deposit_amount?: number | null }).deposit_amount,
      covered: coveredPreview,
      outstanding: remaining,
      currency: tipCurrency,
    });
    const balanceAfterDeposit = Math.max(0, subtractMoney(remaining, depositDue, tipCurrency));

    return successResponse({
      remaining_balance: remaining,
      deposit_due: depositDue,
      deposit_due_at: (booking as { deposit_due_at?: string | null }).deposit_due_at ?? null,
      balance_after_deposit: balanceAfterDeposit,
      currency: booking.currency,
      tips_enabled: tipsEnabled,
      tip_presets: tipPresets,
      service_tip_base: roundMoney(serviceTipBase, booking.currency || "ZAR"),
    });
  } catch (error) {
    return handleApiError(error, "Failed to load pay-remaining preview");
  }
}

/**
 * POST /api/me/bookings/[id]/pay-remaining
 *
 * Settle outstanding booking balance with optional gift card + wallet split,
 * then Paystack for any remainder.
 * Webhook: `payment_type` = `booking_remaining` → handleBookingRemainingSuccess.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const idempotencyKey = extractIdempotencyKey(request);
    const { id: bookingId } = await params;
    const { user } = await requireRoleInApi(["customer"], request);
    const supabase = await getSupabaseServer(request);
    const admin = getSupabaseAdmin();
    const rawBody = await request.json().catch(() => ({}));
    const parsedBody = payRemainingBodySchema.safeParse(rawBody);
    const body = parsedBody.success ? parsedBody.data : {};
    const idempotencyEndpoint =
      body.amount_type === "deposit" || body.amount_type === "full"
        ? `me/bookings/${bookingId}/pay-remaining:${body.amount_type}`
        : `me/bookings/${bookingId}/pay-remaining`;
    if (idempotencyKey) {
      const cached = await lookupIdempotentResponse(idempotencyEndpoint, idempotencyKey, {
        userId: user.id,
      });
      if (cached) return cached.toResponse();
    }
    const callbackFromClient =
      typeof body.callback_url === "string" ? body.callback_url.trim() : "";
    const useWallet = body.use_wallet === true;
    const giftCardCode =
      typeof body.gift_card_code === "string" ? body.gift_card_code.trim() : "";

    const { data: booking, error: bookingError } = await admin
      .from("bookings")
      .select(
        "id, customer_id, provider_id, booking_source, total_amount, total_paid, total_refunded, wallet_amount, gift_card_amount, payment_status, payment_reference, currency, booking_number, ref_number, status, tenant_id, tip_amount, tax_amount, travel_fee, service_fee_amount, platform_fee_amount, platform_fee_percentage, service_fee_percentage, platform_fee_paid_by, service_fee_paid_by, deposit_amount, deposit_required, deposit_due_at, payment_option, additional_charges:additional_charges(id, amount, status)",
      )
      .eq("id", bookingId)
      .eq("customer_id", user.id)
      .single();

    if (bookingError || !booking) {
      return notFoundResponse("Booking not found");
    }

    const { repairUnpaidGroupTotalsForBooking } = await import(
      "@/lib/bookings/create-group-participant-booking"
    );
    if (await repairUnpaidGroupTotalsForBooking(admin, bookingId).catch(() => false)) {
      const { data: repaired } = await admin
        .from("bookings")
        .select(
          "id, customer_id, provider_id, booking_source, total_amount, total_paid, total_refunded, wallet_amount, gift_card_amount, payment_status, payment_reference, currency, booking_number, ref_number, status, tenant_id, tip_amount, tax_amount, travel_fee, service_fee_amount, platform_fee_amount, platform_fee_percentage, service_fee_percentage, platform_fee_paid_by, service_fee_paid_by, deposit_amount, deposit_required, deposit_due_at, payment_option, additional_charges:additional_charges(id, amount, status)",
        )
        .eq("id", bookingId)
        .eq("customer_id", user.id)
        .maybeSingle();
      if (repaired) Object.assign(booking, repaired);
    }

    const feeClear = await clearUncollectedProviderPortalPlatformFeeIfNeeded(
      admin,
      booking as BookingFeeClearRow,
    );
    if (feeClear.cleared) {
      Object.assign(booking, feeClear.booking);
    }

    const tenantResolved = await resolvePaymentTenantForBookingRequest(
      request,
      (booking as { tenant_id?: string | null }).tenant_id,
    );
    if (tenantResolved.ok === false) {
      return tenantResolved.response;
    }
    const { paymentTenantId } = tenantResolved;
    const tenantRegion = await getTenantRegionConfig(paymentTenantId);

    const providerIdForGate = (booking as { provider_id?: string }).provider_id ?? "";
    if (providerIdForGate) {
      const methods = await getEffectiveCheckoutMethods({
        supabase: admin,
        tenantId: paymentTenantId,
        providerId: providerIdForGate,
      });
      if (!methods.online) {
        return errorResponse(
          "Online payments are not available for this provider",
          "FEATURE_DISABLED",
          400,
        );
      }
    }

    if (booking.status === "cancelled") {
      return errorResponse(
        "Cannot pay for a cancelled booking",
        "BOOKING_CANCELLED",
        400
      );
    }

    const totalAmount = Number(booking.total_amount ?? 0);
    const totalPaid = Number(booking.total_paid ?? 0);
    const totalRefunded = Number((booking as Record<string, unknown>).total_refunded ?? 0);
    const walletAmount = Number((booking as Record<string, unknown>).wallet_amount ?? 0);
    const giftCardAmount = Number((booking as Record<string, unknown>).gift_card_amount ?? 0);
    const currency = booking.currency || tenantRegion?.defaultCurrency || LAST_RESORT_CURRENCY;
    const pendingWalletGift = await sumPendingWalletGiftBookingPayments(admin, bookingId, currency);
    const remaining = computeBookingOutstandingDisplay({
      totalAmount,
      totalPaid,
      totalRefunded,
      walletAmount,
      giftCardAmount,
      unpaidAdditionalCharges: 0,
      paymentStatus: booking.payment_status,
      pendingWalletGiftAmount: pendingWalletGift,
      currency,
    });
    const feeForTip = storedPlatformFeeAmount(booking as BookingFeeClearRow);
    const serviceTipBase = Math.max(
      0,
      subtractMoney(
        subtractMoney(totalAmount, Number((booking as { tip_amount?: number }).tip_amount ?? 0), currency),
        feeForTip,
        currency,
      ),
    );

    const effectivePaidForDeposit = Math.max(0, subtractMoney(totalPaid, totalRefunded, currency));
    const walletGiftCoverage = addMoney(walletAmount, giftCardAmount, currency);
    const coveredForDeposit = Math.max(effectivePaidForDeposit, walletGiftCoverage);
    const depositDue = computeDepositDue({
      paymentOption: (booking as { payment_option?: string | null }).payment_option,
      depositRequired: (booking as { deposit_required?: boolean | null }).deposit_required,
      depositAmount: (booking as { deposit_amount?: number | null }).deposit_amount,
      covered: coveredForDeposit,
      outstanding: remaining,
      currency,
    });
    const wantsDeposit =
      body.amount_type === "deposit" ||
      (body.amount_type === undefined && isAwaitingDeposit(booking));
    const isDepositPayment = wantsDeposit && depositDue > 0;
    // Deposit checkout is deposit-only. Tips belong on the later full-balance payment.
    const requestedTip = isDepositPayment ? 0 : roundMoney(Number(body.tip_amount ?? 0), currency);
    const tipsEnabled =
      requestedTip > 0
        ? (
            await loadProviderTipSettings(
              (booking as { provider_id?: string | null }).provider_id,
            )
          ).tipsEnabled
        : true;

    if (requestedTip > 0 && !tipsEnabled) {
      return errorResponse("Tips are not enabled for this provider", "TIPS_DISABLED", 400);
    }
    if (requestedTip > serviceTipBase + 0.01) {
      return errorResponse("Tip amount is too large for this booking", "VALIDATION_ERROR", 400);
    }
    const storedIdempotencyEndpoint = `me/bookings/${bookingId}/pay-remaining:${isDepositPayment ? "deposit" : "full"}`;
    const collectible = isDepositPayment ? depositDue : remaining;
    const paymentOptionMeta = isDepositPayment
      ? "deposit"
      : String((booking as { payment_option?: string | null }).payment_option ?? "full");
    const requiresDepositMeta =
      isDepositPayment || Boolean((booking as { deposit_required?: boolean | null }).deposit_required);

    if (collectible <= 0 && requestedTip <= 0) {
      return errorResponse(
        "No remaining balance to pay",
        "NO_REMAINING_BALANCE",
        400
      );
    }

    const ps = booking.payment_status as string;
    if (ps !== "partially_paid" && ps !== "pending" && ps !== "partially_refunded") {
      return errorResponse(
        "Online payment is not available for this booking’s current payment state",
        "INVALID_STATUS",
        400
      );
    }

    const bookingNumber =
      booking.booking_number || booking.ref_number || bookingId.slice(0, 8).toUpperCase();
    const providerId = (booking as { provider_id?: string }).provider_id ?? "";

    const reference = generateTransactionReference("remaining", bookingId);
    const paymentLegSuffix =
      useWallet || giftCardCode ? `:remaining:${reference}` : "";

    let walletAmountApplied = 0;
    let giftCardAmountApplied = 0;
    let paystackAmount = addMoney(collectible, requestedTip, currency);

    if (useWallet || giftCardCode) {
      const applied = await applyCollectibleGiftAndWallet({
        supabase,
        admin,
        customerId: user.id,
        bookingId,
        bookingNumber,
        providerId,
        tenantId: (booking as { tenant_id?: string | null }).tenant_id ?? null,
        currency,
        collectibleAmount: collectible,
        useWallet,
        giftCardCode: giftCardCode || null,
        walletDescription: `Wallet spend (remaining balance) for booking ${bookingNumber}`,
        paymentLegSuffix,
        deferFullSettlement: true,
      });
      if (applied.ok === false) {
        return errorResponse(applied.error, applied.code ?? "SPLIT_ERROR", 400);
      }
      walletAmountApplied = applied.walletAmountApplied;
      giftCardAmountApplied = applied.giftCardAmountApplied;
      paystackAmount = addMoney(applied.paystackAmount, requestedTip, currency);

      if (applied.fullySettled && requestedTip <= 0) {
        try {
          if (giftCardAmountApplied > 0) {
            const { data: captured, error: captureError } = await (admin.rpc as any)(
              "capture_gift_card_redemption",
              { p_booking_id: bookingId },
            );
            if (captureError || !giftCardCaptureSucceeded(captured)) {
              await rollbackCollectibleSplitLeg(admin, {
                bookingId,
                customerId: user.id,
                currency,
                tenantId: (booking as { tenant_id?: string | null }).tenant_id ?? null,
                providerId,
                walletAmountToReverse: walletAmountApplied,
                giftCardAmountToReverse: giftCardAmountApplied,
                paymentLegSuffix,
                idempotencyKey: `pay_remaining_rollback:${reference}`,
              });
              return errorResponse(
                captureError?.message || "Gift card could not be captured.",
                "GIFT_CARD_INVALID",
                400,
              );
            }
          }
          await recordCollectibleSettlementLedger(admin, {
            bookingId,
            providerId,
            tenantId: (booking as { tenant_id?: string | null }).tenant_id ?? null,
            bookingNumber,
            bookingTotal: totalAmount,
            tipAmount: Number((booking as { tip_amount?: number }).tip_amount ?? 0),
            taxAmount: Number((booking as { tax_amount?: number }).tax_amount ?? 0),
            travelFee: Number((booking as { travel_fee?: number }).travel_fee ?? 0),
            serviceFeeAmount: storedPlatformFeeAmount(booking as BookingFeeClearRow),
            collectibleAmount: collectible,
            walletAmountApplied,
            giftCardAmountApplied,
            idempotencyReference: reference,
            settlementLabel: isDepositPayment ? "Deposit (wallet/gift)" : "Remaining balance (wallet/gift)",
            currency,
            isDeposit: isDepositPayment,
          });
          await completeWalletGiftSyntheticPayments(admin, bookingId, { paymentLegSuffix });
          await syncBookingAfterPaystackSuccess(admin, bookingId, {
            paymentProvider: walletAmountApplied > 0 ? "wallet" : "gift_card",
          });
          const fullySettledBody = {
            authorization_url: "",
            access_code: "",
            reference,
            wallet_amount_applied: walletAmountApplied,
            gift_card_amount_applied: giftCardAmountApplied,
            paystack_amount: 0,
            fully_settled: true,
            message: isDepositPayment
              ? "Deposit paid from wallet and gift card."
              : "Remaining balance paid from wallet and gift card.",
          };
          if (idempotencyKey) {
            await rememberIdempotentResponse(storedIdempotencyEndpoint, idempotencyKey, {
              status: 200,
              body: fullySettledBody,
              userId: user.id,
            });
          }
          return successResponse(fullySettledBody);
        } catch (settleErr) {
          if (paymentLegSuffix && (walletAmountApplied > 0 || giftCardAmountApplied > 0)) {
            await rollbackCollectibleSplitLeg(admin, {
              bookingId,
              customerId: user.id,
              currency,
              tenantId: (booking as { tenant_id?: string | null }).tenant_id ?? null,
              providerId,
              walletAmountToReverse: walletAmountApplied,
              giftCardAmountToReverse: giftCardAmountApplied,
              paymentLegSuffix,
              idempotencyKey: `pay_remaining_rollback:${reference}`,
            });
          }
          throw settleErr;
        }
      }

      if (applied.fullySettled && requestedTip > 0) {
        paystackAmount = requestedTip;
        walletAmountApplied = applied.walletAmountApplied;
        giftCardAmountApplied = applied.giftCardAmountApplied;
      }
    }

    const { data: customer } = await supabase
      .from("users")
      .select("email, full_name")
      .eq("id", user.id)
      .single();

    if (!customer?.email) {
      if (paymentLegSuffix && (walletAmountApplied > 0 || giftCardAmountApplied > 0)) {
        await rollbackCollectibleSplitLeg(admin, {
          bookingId,
          customerId: user.id,
          currency,
          tenantId: (booking as { tenant_id?: string | null }).tenant_id ?? null,
          providerId,
          walletAmountToReverse: walletAmountApplied,
          giftCardAmountToReverse: giftCardAmountApplied,
          paymentLegSuffix,
          idempotencyKey: `pay_remaining_rollback:${reference}`,
        });
      }
      return errorResponse(
        "Customer email is required for payment",
        "MISSING_EMAIL",
        400
      );
    }

    const amountInSmallestUnit = convertToSmallestUnit(paystackAmount, currency);

    const remainingAppUrl = (process.env.NEXT_PUBLIC_APP_URL || "https://beautonomi.com").replace(/\/$/, "");
    const hostedRemaining = resolveHostedCheckoutCallbacks({
      baseUrl: remainingAppUrl,
      clientCallbackUrl: callbackFromClient,
      defaultSuccessPath: `/account-settings/bookings/${bookingId}/payment-callback`,
      defaultCancelPath: `/account-settings/bookings/${bookingId}`,
      query: { pay_remaining: "1" },
    });
    const remainingCallbackUrl = hostedRemaining.successUrl;
    const remainingCancelAction = `${hostedRemaining.cancelUrl}${hostedRemaining.cancelUrl.includes("?") ? "&" : "?"}pay_remaining_cancelled=1`;

    let onlineInit: Awaited<ReturnType<typeof initializeOnlinePayment>>;
    try {
      onlineInit = await initializeOnlinePayment({
        tenantId: paymentTenantId,
        email: customer.email,
        amountInSmallestUnit,
        currency,
        reference,
        callbackUrl: remainingCallbackUrl,
        lineItemName: isDepositPayment
          ? `Booking ${bookingNumber || bookingId} — deposit`
          : `Booking ${bookingNumber || bookingId} — remaining balance`,
        metadata: {
          booking_id: bookingId,
          booking_number: bookingNumber,
          customer_id: user.id,
          payment_type: "booking_remaining",
          cancel_action: remainingCancelAction,
          wallet_amount_applied: walletAmountApplied,
          gift_card_amount_applied: giftCardAmountApplied,
          tip_amount: requestedTip,
          balance_amount: collectible,
          payment_option: paymentOptionMeta,
          requires_deposit: requiresDepositMeta,
          is_deposit: isDepositPayment,
          amount_type: isDepositPayment ? "deposit" : "full",
        },
      });
    } catch (initErr) {
      if (paymentLegSuffix && (walletAmountApplied > 0 || giftCardAmountApplied > 0)) {
        await rollbackCollectibleSplitLeg(admin, {
          bookingId,
          customerId: user.id,
          currency,
          tenantId: (booking as { tenant_id?: string | null }).tenant_id ?? null,
          providerId,
          walletAmountToReverse: walletAmountApplied,
          giftCardAmountToReverse: giftCardAmountApplied,
          paymentLegSuffix,
          idempotencyKey: `pay_remaining_rollback:${reference}`,
        });
      }
      throw initErr;
    }

    if (!onlineInit.authorizationUrl) {
      if (paymentLegSuffix && (walletAmountApplied > 0 || giftCardAmountApplied > 0)) {
        await rollbackCollectibleSplitLeg(admin, {
          bookingId,
          customerId: user.id,
          currency,
          tenantId: (booking as { tenant_id?: string | null }).tenant_id ?? null,
          providerId,
          walletAmountToReverse: walletAmountApplied,
          giftCardAmountToReverse: giftCardAmountApplied,
          paymentLegSuffix,
          idempotencyKey: `pay_remaining_rollback:${reference}`,
        });
      }
      throw new Error("Failed to generate payment link");
    }

    // verifyBookingCharge (webhook + verify-reference) only accepts a charge that
    // matches a server-issued pending `payments` row for this reference.
    const { error: pendingInsertError } = await (admin.from("payments") as any).insert({
      booking_id: bookingId,
      user_id: user.id,
      provider_id: providerId || null,
      payment_number: "",
      amount: paystackAmount,
      currency,
      status: "pending",
      payment_provider: onlineInit.provider,
      payment_provider_transaction_id: reference,
      payment_provider_response: onlineInit,
      description: isDepositPayment
        ? `Deposit for booking ${bookingNumber}`
        : `Remaining balance for booking ${bookingNumber}`,
      metadata: {
        type: "booking_remaining",
        wallet_amount_applied: walletAmountApplied,
        gift_card_amount_applied: giftCardAmountApplied,
        tip_amount: requestedTip,
        balance_amount: collectible,
        payment_option: paymentOptionMeta,
        requires_deposit: requiresDepositMeta,
        is_deposit: isDepositPayment,
        amount_type: isDepositPayment ? "deposit" : "full",
      },
    });
    if (pendingInsertError) {
      if (paymentLegSuffix && (walletAmountApplied > 0 || giftCardAmountApplied > 0)) {
        await rollbackCollectibleSplitLeg(admin, {
          bookingId,
          customerId: user.id,
          currency,
          tenantId: (booking as { tenant_id?: string | null }).tenant_id ?? null,
          providerId,
          walletAmountToReverse: walletAmountApplied,
          giftCardAmountToReverse: giftCardAmountApplied,
          paymentLegSuffix,
          idempotencyKey: `pay_remaining_rollback:${reference}`,
        });
      }
      throw new Error(`Failed to record pending payment: ${pendingInsertError.message}`);
    }

    // Keep the hold-expiry cron able to see this in-flight checkout.
    await admin
      .from("bookings")
      .update({
        payment_reference: reference,
        payment_provider: onlineInit.provider,
      })
      .eq("id", bookingId);

    const payRemainingBody = {
      authorization_url: onlineInit.authorizationUrl ?? "",
      access_code: onlineInit.accessCode ?? "",
      reference,
      wallet_amount_applied: walletAmountApplied,
      gift_card_amount_applied: giftCardAmountApplied,
      paystack_amount: paystackAmount,
      fully_settled: false,
    };
    if (idempotencyKey) {
      await rememberIdempotentResponse(storedIdempotencyEndpoint, idempotencyKey, {
        status: 200,
        body: payRemainingBody,
        userId: user.id,
      });
    }
    return successResponse(payRemainingBody);
  } catch (error) {
    return handleApiError(error, "Failed to initiate pay remaining balance");
  }
}
