import type { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import {
  requireRoleInApi,
  successResponse,
  handleApiError,
  notFoundResponse,
  errorResponse,
} from "@/lib/supabase/api-helpers";
import { resourceTenantMatchesHostTenant } from "@/lib/bookings/resolve-payment-tenant";
import { initializeOnlinePayment } from "@/lib/payments/online-payment";
import {
  paystackChannelsForInitialize,
  resolveHostedCheckoutCallbacks,
} from "@/lib/payments/resolve-paystack-hosted-callback";
import { chargeAuthorization } from "@/lib/payments/paystack-complete";
import { classifySavedCardChargeStatus } from "@/lib/payments/saved-card-charge-status";
import { computeCustomOfferPricing } from "./custom-offer-pricing";
import { computeCustomOfferSplits } from "./custom-offer-splits";
import { resolveTenantIdWithZaFallback } from "@/lib/tenant/resolve-tenant-from-db";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import { toMinorUnits, percentOf } from "@beautonomi/utils";
import { chargeStripeOffSession } from "@/lib/payments/charge-stripe-off-session";
import { chargeAndSettleFlutterwaveOffSession } from "@/lib/payments/charge-flutterwave-off-session";
import { patchCustomOfferMessageAttachments } from "@/lib/custom-offers/sync-offer-message-attachments";
import { reopenCustomRequestIfNoLiveOffers } from "@/lib/custom-offers/reopen-request-if-no-live-offers";
import { finalizeCustomOfferPayment } from "@/lib/custom-offers/finalize-custom-offer-payment";
import { convertFromSmallestUnit } from "@/lib/payments/paystack-complete";
import { isFeatureEnabledServer } from "@/lib/server/feature-flags";
import { FEATURE_FLAG_KEYS } from "@/lib/server/feature-flag-keys";
import type { SupabaseClient } from "@supabase/supabase-js";

async function claimCustomOfferForPaymentPending(
  adminSupabase: SupabaseClient,
  offerId: string,
  fields: Record<string, unknown>,
): Promise<boolean> {
  const { data, error } = await adminSupabase
    .from("custom_offers")
    .update({
      status: "payment_pending",
      ...fields,
      updated_at: new Date().toISOString(),
    })
    .eq("id", offerId)
    .eq("status", "pending")
    .select("id");
  if (error) throw error;
  return Array.isArray(data) && data.length > 0;
}
import {
  isWalletEnabledForTenant,
  isGiftCardsEnabledForTenant,
} from "@/lib/subscriptions/entitlements";
import { resolveTenantIdForFinanceLedger } from "@/lib/finance/resolve-tenant-id-for-ledger";
import { isPaymentMethodExpired } from "@/lib/payments/payment-method-expiry";
import { creditWalletForCustomOfferAbandon } from "@/lib/custom-offers/credit-wallet-for-offer-abandon";
import { getEffectiveCheckoutMethods } from "@/lib/payments/provider-checkout-methods";

interface OfferRow {
  id: string;
  status?: string;
  payment_url?: string;
  expiration_at?: string;
  travel_fee?: number;
  price?: number;
  currency?: string;
  request_id?: string;
  provider_id?: string | null;
  location_id?: string | null;
  request?: RequestRow | null;
}
interface RequestRow {
  id: string;
  customer_id?: string;
  provider_id?: string;
  preferred_start_at?: string;
  location_type?: string;
  status?: string;
}

async function notifyCustomerCustomOfferExpiredBestEffort(args: {
  customerId: string;
  providerId?: string;
  offerId: string;
  requestId?: string;
}): Promise<void> {
  try {
    const { getSupabaseAdmin } = await import("@/lib/supabase/admin");
    const { getNotificationTemplate, sendTemplateNotification, sendToUser } =
      await import("@/lib/notifications/onesignal");
    let providerName = "your provider";
    if (args.providerId) {
      const admin = getSupabaseAdmin();
      const { data: prow } = await admin
        .from("providers")
        .select("business_name")
        .eq("id", args.providerId)
        .maybeSingle();
      const bn = (prow as { business_name?: string } | null)?.business_name;
      if (bn && bn.trim()) providerName = bn.trim();
    }
    const template = await getNotificationTemplate("customer_custom_offer_expired");
    if (template?.enabled) {
      await sendTemplateNotification(
        "customer_custom_offer_expired",
        [args.customerId],
        {
          provider_name: providerName,
          offer_id: args.offerId,
          request_id: args.requestId ?? "",
        },
        template.channels || ["push", "email"],
        { appType: "customer" }
      );
    } else {
      await sendToUser(
        args.customerId,
        {
          title: "Custom offer expired",
          message: `A custom offer from ${providerName} has expired. Open the app to request a new quote if you still need the service.`,
          data: {
            type: "customer_custom_offer_expired",
            offer_id: args.offerId,
            request_id: args.requestId ?? "",
          },
          url: `/account-settings/custom-requests`,
        },
        ["push", "email"],
        { appType: "customer" }
      );
    }
  } catch (e) {
    console.warn("[accept/expire] notify customer failed:", e);
  }
}

/**
 * Shared handler for `POST /api/me/custom-offers/:id/accept` and `POST .../pay`.
 * (Wallet / gift / loyalty splits land here when `commerce.custom_offer_full_checkout` is enabled.)
 */
export async function postCustomOfferAccept(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
  auth?: Awaited<ReturnType<typeof requireRoleInApi>>
) {
  try {
    const { user } = auth ?? (await requireRoleInApi(["customer", "superadmin"], request));
    const supabase = await getSupabaseServer(request);
    const tenantId = await resolveTenantIdWithZaFallback(request);
    const tenantRegion = await getTenantRegionConfig(tenantId);
    const lastResortCurrency = tenantRegion?.defaultCurrency ?? LAST_RESORT_CURRENCY;
    const { id } = await params;

    let body: {
      tip_amount?: number;
      promotion_code?: string;
      payment_option?: "full" | "deposit";
      payment_method_id?: string;
      callback_url?: string;
      /** Full-checkout split-tender inputs (gated on `commerce.custom_offer_full_checkout`). */
      use_wallet?: boolean;
      gift_card_code?: string;
      loyalty_points_to_redeem?: number;
      /**
       * §custom-offer-save-card 2026-05: opt-in to Paystack card tokenization
       * for the hosted (new-card) flow. Mirrors booking checkout. Ignored when
       * `payment_method_id` is present (saved-card path) — that path is already
       * using a stored authorization.
       */
      save_card?: boolean;
      set_as_default?: boolean;
    } = {};
    try {
      body = (await request.json()) || {};
    } catch {
      // no body
    }
    const saveCardRequested = Boolean(body.save_card) && !body.payment_method_id;
    const setAsDefault = Boolean(body.set_as_default) && saveCardRequested;

    const { data: offerRow, error: offerError } = await supabase
      .from("custom_offers")
      .select(
        "*, request:custom_requests(id, customer_id, provider_id, preferred_start_at, location_type, status, expires_at)"
      )
      .eq("id", id)
      .single();
    if (offerError || !offerRow) return notFoundResponse("Offer not found");

    const offer = offerRow as OfferRow;
    const req = offer.request as (RequestRow & { expires_at?: string | null }) | undefined;
    if (req?.customer_id !== user.id) return notFoundResponse("Offer not found");

    const requestStatus = req?.status;
    if (
      requestStatus === "cancelled" ||
      requestStatus === "fulfilled" ||
      requestStatus === "expired" ||
      requestStatus === "declined"
    ) {
      return errorResponse(
        "This request is closed. You can no longer pay for this offer.",
        "REQUEST_CLOSED",
        400
      );
    }

    // §custom-requests-lifecycle-2026-05: lazy-expire the parent request if
    // expires_at lapsed. Without this guard a customer could still pay an
    // open offer whose request silently expired in the background, leaving
    // an orphaned booking attached to a closed request.
    if (req?.expires_at && new Date(req.expires_at).getTime() < Date.now()) {
      try {
        const adminEarly = getSupabaseAdmin();
        await adminEarly
          .from("custom_requests")
          .update({ status: "expired", updated_at: new Date().toISOString() })
          .eq("id", req.id)
          .in("status", ["pending", "offered"]);
      } catch (lazyErr) {
        console.warn("[custom-offers/accept] lazy request expire failed:", lazyErr);
      }
      return errorResponse(
        "This custom request expired before you could pay. Ask the provider for a fresh offer.",
        "REQUEST_EXPIRED",
        410
      );
    }

    if (req?.provider_id) {
      const { data: provRow } = await supabase
        .from("providers")
        .select("tenant_id")
        .eq("id", req.provider_id)
        .maybeSingle();
      if (
        !resourceTenantMatchesHostTenant(
          tenantId,
          (provRow as { tenant_id?: string | null } | null)?.tenant_id
        )
      ) {
        return errorResponse(
          "This offer belongs to a different market. Switch to the correct site or app to pay.",
          "TENANT_MISMATCH",
          403
        );
      }
    }

    if (offer.status === "paid") {
      return successResponse({ paymentUrl: offer.payment_url, alreadyAccepted: true });
    }

    if (offer.status === "declined") {
      return errorResponse("This offer was declined.", "OFFER_DECLINED", 400);
    }

    if (offer.status === "expired") {
      return errorResponse("This offer has expired.", "OFFER_EXPIRED", 410);
    }

    if (offer.status === "finalize_failed") {
      return errorResponse(
        "Payment was received but we could not finish creating your booking. Please contact support with your payment reference.",
        "OFFER_FINALIZE_FAILED",
        409
      );
    }

    if (offer.status === "payment_pending" && offer.payment_url) {
      if (offer.expiration_at && new Date(offer.expiration_at).getTime() < Date.now()) {
        const adminEarly = getSupabaseAdmin();
        const { data: claimedExpired } = await adminEarly
          .from("custom_offers")
          .update({ status: "expired", updated_at: new Date().toISOString() })
          .eq("id", id)
          .eq("status", "payment_pending")
          .select("id");
        if ((claimedExpired?.length ?? 0) > 0) {
          try {
            const { creditWalletForCustomOfferAbandon } = await import(
              "@/lib/custom-offers/credit-wallet-for-offer-abandon"
            );
            await creditWalletForCustomOfferAbandon(
              adminEarly,
              id,
              user.id,
              offer.provider_id ?? req?.provider_id ?? null,
              { reason: "expired" },
            );
          } catch (walletErr) {
            console.error("[custom-offers/accept] wallet refund on expire failed:", walletErr);
            const { rememberCustomOfferWalletStillDue } = await import(
              "@/lib/custom-offers/credit-wallet-for-offer-abandon"
            );
            await rememberCustomOfferWalletStillDue(adminEarly, id);
          }
        }
        await patchCustomOfferMessageAttachments(adminEarly, id, { status: "expired" });
        await reopenCustomRequestIfNoLiveOffers(adminEarly, req?.id);
        void notifyCustomerCustomOfferExpiredBestEffort({
          customerId: user.id,
          providerId: req?.provider_id,
          offerId: id,
          requestId: req?.id,
        });
        return errorResponse("This offer has expired.", "OFFER_EXPIRED", 410);
      }
      return successResponse({ paymentUrl: offer.payment_url, alreadyAccepted: false });
    }

    if (offer.status === "payment_pending") {
      return errorResponse(
        "Payment is already being processed for this offer. Refresh in a moment before trying again.",
        "PAYMENT_IN_PROGRESS",
        409,
      );
    }

    if (offer.status === "withdrawn") {
      return errorResponse("This offer has been withdrawn.", "OFFER_WITHDRAWN", 400);
    }

    const adminSupabase = getSupabaseAdmin();

    if (
      offer.expiration_at &&
      new Date(offer.expiration_at).getTime() < Date.now() &&
      (offer.status === "pending" || offer.status === "changes_requested")
    ) {
      const { data: claimedExpired } = await adminSupabase
        .from("custom_offers")
        .update({ status: "expired", updated_at: new Date().toISOString() })
        .eq("id", id)
        .in("status", ["pending", "changes_requested"])
        .select("id");
      if ((claimedExpired?.length ?? 0) > 0) {
        await patchCustomOfferMessageAttachments(adminSupabase, id, { status: "expired" });
        await reopenCustomRequestIfNoLiveOffers(adminSupabase, req?.id);
        void notifyCustomerCustomOfferExpiredBestEffort({
          customerId: user.id,
          providerId: req?.provider_id,
          offerId: id,
          requestId: req?.id,
        });
      }
      return errorResponse("This offer has expired.", "OFFER_EXPIRED", 410);
    }

    if (offer.status === "changes_requested") {
      return errorResponse(
        "The provider is updating this offer after your change request. You can accept and pay once they send a revised quote.",
        "OFFER_CHANGES_REQUESTED",
        409,
      );
    }

    if (offer.status !== "pending") {
      return errorResponse(
        "This offer is not ready to pay. Refresh and try again.",
        "OFFER_NOT_PAYABLE",
        409,
      );
    }

    const fullCheckoutEnabled = await isFeatureEnabledServer(
      FEATURE_FLAG_KEYS.CUSTOM_OFFER_FULL_CHECKOUT,
      tenantId
    );

    const travelFee = Number(offer.travel_fee ?? 0) >= 0 ? Number(offer.travel_fee ?? 0) : 0;
    const pricing = await computeCustomOfferPricing(supabase, {
      offerPrice: Number(offer.price || 0),
      travelFee,
      currency: offer.currency || lastResortCurrency,
      providerId: req?.provider_id ?? "",
      customerId: req?.customer_id ?? "",
      tenantId,
      supabaseAdmin: adminSupabase,
      tipAmount: body.tip_amount,
      promotionCode: body.promotion_code ?? null,
      locationType: req?.location_type === "at_home" ? "at_home" : "at_salon",
      locationId: req?.location_type === "at_home" ? null : offer.location_id ?? null,
      loyaltyPointsRequested: fullCheckoutEnabled ? (body.loyalty_points_to_redeem ?? 0) : 0,
    });

    if (pricing.ok === false) {
      return handleApiError(new Error(pricing.error), pricing.error);
    }

    const { result } = pricing;

    const { data: providerRow } = await supabase
      .from("providers")
      .select("requires_deposit, deposit_percentage")
      .eq("id", req?.provider_id ?? "")
      .maybeSingle();

    const providerRequiresDeposit = Boolean((providerRow as any)?.requires_deposit);
    const depositPct = Number((providerRow as any)?.deposit_percentage || 30);
    const paymentOption =
      providerRequiresDeposit && body.payment_option === "deposit" ? "deposit" : "full";
    const depositAmount = providerRequiresDeposit ? percentOf(result.totalAmount, depositPct) : 0;
    const chargeAmount = paymentOption === "deposit" ? depositAmount : result.totalAmount;

    // ── Split-tender preview (wallet / gift card / loyalty) ────────────────────
    // Mirrors booking checkout. Gated on `commerce.custom_offer_full_checkout` so
    // we can roll out incrementally per market. The actual gift-card reservation
    // and wallet debit happen below — split preview is just a math step here.
    // Loyalty is already applied in `computeCustomOfferPricing` when full checkout is enabled.
    let walletAmount = 0;
    let giftCardAmount = 0;
    let giftCardId: string | null = null;
    let giftCardCode: string | null = null;
    /** Loyalty is applied inside `computeCustomOfferPricing` (same order as validate-booking); do not subtract again in splits. */
    const loyaltyPointsRedeemed = result.loyaltyPointsRedeemed;
    const loyaltyDiscountAmount = result.loyaltyDiscountAmount;
    let amountToCollect = chargeAmount;

    if (
      fullCheckoutEnabled &&
      (body.use_wallet || body.gift_card_code || (body.loyalty_points_to_redeem ?? 0) > 0)
    ) {
      if (body.use_wallet && !(await isWalletEnabledForTenant(tenantId))) {
        return errorResponse("Wallet payments are currently unavailable.", "FEATURE_DISABLED", 400);
      }
      if (body.gift_card_code && !(await isGiftCardsEnabledForTenant(tenantId))) {
        return errorResponse("Gift cards are currently unavailable.", "FEATURE_DISABLED", 400);
      }

      const splits = await computeCustomOfferSplits(supabase, {
        collectibleAmount: chargeAmount,
        bookingSubtotal: result.subtotal,
        customerId: user.id,
        currency: offer.currency || lastResortCurrency,
        useWallet: Boolean(body.use_wallet),
        giftCardCode: body.gift_card_code ?? null,
        loyaltyPointsToRedeem: 0,
      });

      if (splits.ok === false) {
        return errorResponse(splits.error, splits.code ?? "SPLIT_ERROR", 400);
      }
      walletAmount = splits.result.walletAmount;
      giftCardAmount = splits.result.giftCardAmount;
      giftCardId = splits.result.giftCardId;
      giftCardCode = body.gift_card_code ? body.gift_card_code.trim().toUpperCase() : null;
      amountToCollect = splits.result.paystackAmount;
    }

    if (amountToCollect > 0 && req?.provider_id) {
      const adminForMethods = getSupabaseAdmin();
      const methods = await getEffectiveCheckoutMethods({
        supabase: adminForMethods,
        tenantId,
        providerId: req.provider_id,
      });
      if (!methods.online) {
        return errorResponse(
          "Online payments are not available for this provider.",
          "FEATURE_DISABLED",
          400,
        );
      }
    }

    const reference = `co_${id}_${Date.now()}`;
    const appUrl = (process.env.NEXT_PUBLIC_APP_URL || "https://beautonomi.com").replace(/\/$/, "");
    const rawCallback =
      typeof body.callback_url === "string" && body.callback_url.trim().length > 0
        ? body.callback_url.trim()
        : "";
    const hostedOffer = resolveHostedCheckoutCallbacks({
      baseUrl: appUrl,
      clientCallbackUrl: rawCallback.length > 0 && rawCallback.length <= 2048 ? rawCallback : undefined,
      defaultSuccessPath: "/checkout/success",
      defaultCancelPath: "/checkout/cancelled",
      query: { payment_type: "custom_offer", offer_id: id },
    });
    const callbackUrl = hostedOffer.successUrl;
    const cancelAction = `${appUrl}/checkout/cancelled?payment_type=custom_offer&offer_id=${encodeURIComponent(id)}${hostedOffer.inApp ? "&context=app" : ""}`;

    const email = (user as { email?: string }).email ?? "customer@example.com";

    // Pricing metadata that finalize uses to write booking + ledger rows.
    const pricingMetadata: Record<string, unknown> = {
      custom_offer_id: id,
      custom_request_id: offer.request_id,
      tip_amount: result.tipAmount,
      tax_amount: result.taxAmount,
      tax_rate: result.taxRate,
      tax_inclusive: result.taxInclusive,
      provider_vat_number_snapshot: result.providerVatNumberSnapshot,
      travel_fee: result.travelFee,
      service_fee_amount: result.serviceFeeAmount,
      service_fee_percentage: result.serviceFeePercentage,
      promotion_id: result.promotionId ?? "",
      promotion_discount_amount: result.promotionDiscountAmount,
      membership_discount_amount: result.membershipDiscountAmount,
      membership_plan_id: result.membershipPlanId ?? null,
      membership_id: result.membershipId ?? null,
      commission_base: result.commissionBase,
      payment_option: paymentOption,
      total_amount: result.totalAmount,
      deposit_amount: paymentOption === "deposit" ? chargeAmount : 0,
      deposit_percentage: providerRequiresDeposit ? depositPct : 0,
      requires_deposit: providerRequiresDeposit,
      wallet_amount_applied: walletAmount,
      gift_card_amount_applied: giftCardAmount,
      gift_card_id: giftCardId,
      gift_card_code: giftCardCode,
      loyalty_points_used: loyaltyPointsRedeemed,
      loyalty_discount_amount: loyaltyDiscountAmount,
      // §custom-offer-save-card: include customer + save_card flags so the
      // Paystack `charge.success` webhook handler can tokenize the new card
      // via `savePaystackAuthorization`. Only relevant on the hosted (new
      // card) path; saved-card charges already use a stored authorization.
      customer_id: user.id,
      save_card: saveCardRequested,
      set_as_default: setAsDefault,
    };

    // ── Debit wallet UPFRONT (mirrors booking checkout) ──────────────────────
    // Wallet debit runs under the customer's auth context (`wallet_debit_self`
    // uses auth.uid() to lock the user_wallets row), so we use `supabase`,
    // not the admin client. If Paystack init / saved-card charge later fails,
    // we credit it back via `creditWalletForCustomOfferAbandon` (wallet_credit_admin).
    //
    // Gift card reservation is deferred to the finalize step. The current
    // `reserve_gift_card_redemption` RPC requires a booking_id (custom offers
    // don't have one until finalize creates the booking). We validate balance
    // here for the pricing preview; the actual reserve+capture happens inside
    // `finalizeCustomOfferPayment` once the booking row exists.
    const reservedRollbacks: Array<() => Promise<void>> = [];

    if ((offer as { payment_reference?: string | null }).payment_reference === "custom_offer_wallet_refund_still_due") {
      try {
        const { creditWalletForCustomOfferAbandon, CUSTOM_OFFER_WALLET_STILL_DUE } = await import(
          "@/lib/custom-offers/credit-wallet-for-offer-abandon"
        );
        await creditWalletForCustomOfferAbandon(
          getSupabaseAdmin(),
          id,
          user.id,
          req?.provider_id ?? offer.provider_id ?? null,
          { reason: "failed" },
        );
        await getSupabaseAdmin()
          .from("custom_offers")
          .update({ payment_reference: null, updated_at: new Date().toISOString() })
          .eq("id", id)
          .eq("payment_reference", CUSTOM_OFFER_WALLET_STILL_DUE);
      } catch (walletErr) {
        console.error("[custom-offers/accept] wallet return from the last payment failed:", walletErr);
        return errorResponse(
          "We could not return your wallet from the last payment. Please try again.",
          "WALLET_REFUND_STILL_DUE",
          409,
        );
      }
    }

    if (walletAmount > 0) {
      try {
        const walletLedgerTenantId = await resolveTenantIdForFinanceLedger(supabase, {
          tenant_id: null,
          provider_id: req?.provider_id ?? null,
        });
        const { data: walletDebitResult, error: walletErr } = await (supabase.rpc as any)("wallet_debit_self", {
          p_amount: walletAmount,
          p_description: `Wallet spend for custom offer ${id}`,
          p_reference_id: id,
          p_reference_type: "custom_offer",
          p_tenant_id: walletLedgerTenantId,
        });
        if (walletErr || !walletDebitResult) {
          return errorResponse(walletErr?.message || "Wallet debit failed.", "WALLET_ERROR", 400);
        }
        reservedRollbacks.push(async () => {
          try {
            await creditWalletForCustomOfferAbandon(
              getSupabaseAdmin(),
              id,
              user.id,
              req?.provider_id ?? offer.provider_id ?? null,
              { reason: "failed" },
            );
          } catch (walletErr) {
            console.error("[custom-offers/accept] wallet refund after a failed payment start:", walletErr);
            const { rememberCustomOfferWalletStillDue } = await import(
              "@/lib/custom-offers/credit-wallet-for-offer-abandon"
            );
            await rememberCustomOfferWalletStillDue(getSupabaseAdmin(), id);
          }
        });
      } catch (walletErr: any) {
        return errorResponse(walletErr?.message || "Wallet debit failed.", "WALLET_ERROR", 400);
      }
    }

    // ── Zero-Paystack path (wallet + gift fully cover the collectible) ─────
    if (amountToCollect <= 0) {
      const finalizeRef = `co_split_${id}_${Date.now()}`;
      // finalizeCustomOfferPayment only settles from `payment_pending` (that gate
      // protects against the cancel-payment refund race), so claim that state
      // first — mirroring the saved-card path below.
      let zeroClaimed = false;
      try {
        zeroClaimed = await claimCustomOfferForPaymentPending(adminSupabase, id, {
          payment_reference: finalizeRef,
          payment_url: null,
        });
      } catch (zeroPendingErr) {
        for (const rb of reservedRollbacks) await rb();
        return handleApiError(
          zeroPendingErr instanceof Error ? zeroPendingErr : new Error("Failed to save payment state"),
          "Unable to process payment.",
          "DB_ERROR",
          500
        );
      }
      if (!zeroClaimed) {
        for (const rb of reservedRollbacks) await rb();
        return errorResponse(
          "Payment is already in progress for this offer. Wait a moment and try again.",
          "PAYMENT_IN_PROGRESS",
          409,
        );
      }
      await patchCustomOfferMessageAttachments(adminSupabase, id, { status: "payment_pending" });

      const finalize = await finalizeCustomOfferPayment(adminSupabase, {
        offerId: id,
        reference: finalizeRef,
        paystackAmountMajor: 0,
        paystackFeesMajor: 0,
        walletAmountApplied: walletAmount,
        giftCardAmountApplied: giftCardAmount,
        giftCardId,
        giftCardCode,
        loyaltyPointsRedeemed,
        loyaltyDiscountAmount,
        pricingMetadata,
        customerEmail: (user as { email?: string }).email ?? null,
        paymentProvider:
          walletAmount > 0 && giftCardAmount > 0
            ? "split"
            : walletAmount > 0
              ? "wallet"
              : "gift_card",
      });
      if (!finalize.ok) {
        // Refund tenders since no paystack call happened and finalize couldn't write.
        for (const rb of reservedRollbacks) await rb();
        // Tenders are refunded, so reset to `pending` (same semantics as
        // cancel-payment) rather than `finalize_failed`, which would block retry.
        await adminSupabase
          .from("custom_offers")
          .update({
            status: "pending",
            payment_reference: null,
            updated_at: new Date().toISOString(),
          })
          .eq("id", id)
          .eq("status", "payment_pending");
        await patchCustomOfferMessageAttachments(adminSupabase, id, { status: "pending" });
        return errorResponse(
          "We could not finalize your booking. Your wallet/gift card has been refunded — please try again or contact support.",
          "FINALIZE_FAILED",
          500
        );
      }
      return successResponse({
        charged: true,
        finalized: true,
        reference: finalizeRef,
        booking_id: finalize.bookingId ?? null,
        deposit_required: providerRequiresDeposit,
        deposit_percentage: providerRequiresDeposit ? depositPct : 0,
        deposit_amount: paymentOption === "deposit" ? chargeAmount : 0,
        payment_option: paymentOption,
        total_amount: result.totalAmount,
        wallet_amount_applied: walletAmount,
        gift_card_amount_applied: giftCardAmount,
        loyalty_points_used: loyaltyPointsRedeemed,
        loyalty_discount_amount: loyaltyDiscountAmount,
        paystack_amount: 0,
      });
    }

    const offerCurrency = (offer.currency || lastResortCurrency).toUpperCase();
    const amountMinor = toMinorUnits(amountToCollect, offerCurrency);

    if (body.payment_method_id) {
      const { data: paymentMethod, error: pmError } = await (
        supabase.from("payment_methods") as any
      )
        .select("*")
        .eq("id", body.payment_method_id)
        .eq("user_id", user.id)
        .eq("is_active", true)
        .single();

      if (pmError || !paymentMethod) {
        for (const rb of reservedRollbacks) await rb();
        return errorResponse("Payment method not found.", "NOT_FOUND", 404);
      }

      const pmProvider = String(paymentMethod.provider ?? "paystack").toLowerCase();
      const authorizationCode = paymentMethod.provider_payment_method_id as string | undefined;
      if (
        pmProvider === "paystack" &&
        (!authorizationCode || !authorizationCode.startsWith("AUTH_"))
      ) {
        for (const rb of reservedRollbacks) await rb();
        return errorResponse(
          "This payment method is not a valid Paystack authorization.",
          "INVALID_METHOD",
          400
        );
      }
      if (isPaymentMethodExpired(paymentMethod.expiry_month, paymentMethod.expiry_year)) {
        for (const rb of reservedRollbacks) await rb();
        return errorResponse(
          "This saved card has expired. Please remove it and pay with a new card.",
          "CARD_EXPIRED",
          400
        );
      }

      let savedCardClaimed = false;
      try {
        savedCardClaimed = await claimCustomOfferForPaymentPending(adminSupabase, id, {
          payment_reference: reference,
          payment_url: null,
        });
      } catch (pendingErr) {
        for (const rb of reservedRollbacks) await rb();
        return handleApiError(
          pendingErr instanceof Error ? pendingErr : new Error("Failed to save payment state"),
          "Unable to process payment.",
          "DB_ERROR",
          500
        );
      }
      if (!savedCardClaimed) {
        for (const rb of reservedRollbacks) await rb();
        return errorResponse(
          "Payment is already in progress for this offer. Wait a moment and try again.",
          "PAYMENT_IN_PROGRESS",
          409,
        );
      }

      await patchCustomOfferMessageAttachments(adminSupabase, id, { status: "payment_pending" });

      let chargeResult: Awaited<ReturnType<typeof chargeAuthorization>>;
      if (pmProvider === "stripe") {
        const stripePmId = String(paymentMethod.provider_payment_method_id ?? "").trim();
        const stripeCharge = await chargeStripeOffSession({
          tenantId,
          reference,
          email,
          amountInSmallestUnit: amountMinor,
          currency: offerCurrency,
          stripePaymentMethodId: stripePmId,
          metadata: pricingMetadata,
        });
        if (stripeCharge.ok === false && stripeCharge.pending === true) {
          return successResponse({
            pending: true,
            paymentUrl: null,
            reference: stripeCharge.reference,
            message: stripeCharge.message,
          });
        }
        if (stripeCharge.ok === false) {
          for (const rb of reservedRollbacks) await rb();
          await adminSupabase
            .from("custom_offers")
            .update({
              status: "pending",
              payment_url: null,
              payment_reference: null,
              updated_at: new Date().toISOString(),
            })
            .eq("id", id);
          await patchCustomOfferMessageAttachments(adminSupabase, id, { status: "pending" });
          return errorResponse(stripeCharge.message || "Failed to charge card", "CHARGE_FAILED", 400);
        }
        chargeResult = {
          status: true,
          data: { reference: stripeCharge.reference, fees: 0 },
          message: "",
        } as Awaited<ReturnType<typeof chargeAuthorization>>;
      } else if (pmProvider === "flutterwave") {
        const flwToken = String(paymentMethod.provider_payment_method_id ?? "").trim();
        const flwCharge = await chargeAndSettleFlutterwaveOffSession(adminSupabase, {
          tenantId,
          token: flwToken,
          email,
          amountInSmallestUnit: amountMinor,
          currency: offerCurrency,
          reference,
          metadata: pricingMetadata,
        });
        if (flwCharge.ok === false && !flwCharge.pending) {
          for (const rb of reservedRollbacks) await rb();
          await adminSupabase
            .from("custom_offers")
            .update({
              status: "pending",
              payment_url: null,
              payment_reference: null,
              updated_at: new Date().toISOString(),
            })
            .eq("id", id);
          await patchCustomOfferMessageAttachments(adminSupabase, id, { status: "pending" });
          return errorResponse(flwCharge.message || "Failed to charge card", "CHARGE_FAILED", 400);
        }
        if (flwCharge.ok === false) {
          return successResponse({
            pending: true,
            paymentUrl: null,
            reference,
            message: flwCharge.message,
          });
        }
        chargeResult = {
          status: true,
          data: { reference, fees: 0 },
          message: "",
        } as Awaited<ReturnType<typeof chargeAuthorization>>;
      } else {
        chargeResult = await chargeAuthorization(
          authorizationCode!,
          email,
          amountMinor,
          pricingMetadata,
          { tenantId, currency: offerCurrency },
        );
      }

      if (!chargeResult.status) {
        for (const rb of reservedRollbacks) await rb();
        await adminSupabase
          .from("custom_offers")
          .update({
            status: "pending",
            payment_url: null,
            payment_reference: null,
            updated_at: new Date().toISOString(),
          })
          .eq("id", id);
        await patchCustomOfferMessageAttachments(adminSupabase, id, { status: "pending" });
        return errorResponse(chargeResult.message || "Failed to charge card", "CHARGE_FAILED", 400);
      }

      const recordedStatus = chargeResult.data?.status;
      if (recordedStatus != null) {
        const outcome = classifySavedCardChargeStatus(String(recordedStatus));
        if (outcome === "failed") {
          for (const rb of reservedRollbacks) await rb();
          await adminSupabase
            .from("custom_offers")
            .update({
              status: "pending",
              payment_url: null,
              payment_reference: null,
              updated_at: new Date().toISOString(),
            })
            .eq("id", id);
          await patchCustomOfferMessageAttachments(adminSupabase, id, { status: "pending" });
          return errorResponse(chargeResult.message || "Failed to charge card", "CHARGE_FAILED", 400);
        }
        if (outcome !== "success") {
          return successResponse({
            pending: true,
            paymentUrl: null,
            reference: chargeResult.data?.reference ?? reference,
            message: chargeResult.message || "Card charge is still pending",
          });
        }
      }

      // Inline finalize — mirrors the zero-Paystack branch so the offer reaches
      // "paid" synchronously instead of waiting for the async webhook.
      // finalizeCustomOfferPayment is idempotent on (offerId, reference), so
      // if the charge.success webhook fires later it will be a no-op.
      const chargeReference = chargeResult.data?.reference ?? reference;
      const chargeFeesMajor = convertFromSmallestUnit(
        typeof chargeResult.data?.fees === "number" ? chargeResult.data.fees : 0,
        offer.currency || lastResortCurrency,
      );
      const finalize = await finalizeCustomOfferPayment(adminSupabase, {
        offerId: id,
        reference: chargeReference,
        paystackAmountMajor: amountToCollect,
        paystackFeesMajor: chargeFeesMajor,
        walletAmountApplied: walletAmount,
        giftCardAmountApplied: giftCardAmount,
        giftCardId,
        giftCardCode,
        loyaltyPointsRedeemed,
        loyaltyDiscountAmount,
        pricingMetadata,
        customerEmail: email,
        paymentProvider: walletAmount > 0 || giftCardAmount > 0 ? "split" : "paystack",
      });

      if (!finalize.ok) {
        // Funds were captured by Paystack — do not roll back wallet/gift tender.
        // Mark offer as finalize_failed so support can reconcile manually.
        await adminSupabase
          .from("custom_offers")
          .update({ status: "finalize_failed", updated_at: new Date().toISOString() })
          .eq("id", id);
        await patchCustomOfferMessageAttachments(adminSupabase, id, { status: "finalize_failed" });
        console.error(
          `[custom-offers/pay] inline finalize failed for offer ${id} ref ${chargeReference}: ${finalize.reason}`
        );
        return errorResponse(
          "Payment received but booking creation failed. Please contact support with your payment reference.",
          "FINALIZE_FAILED",
          500
        );
      }

      return successResponse({
        charged: true,
        finalized: true,
        booking_id: finalize.bookingId ?? null,
        reference: chargeReference,
        deposit_required: providerRequiresDeposit,
        deposit_percentage: providerRequiresDeposit ? depositPct : 0,
        deposit_amount: paymentOption === "deposit" ? chargeAmount : 0,
        payment_option: paymentOption,
        total_amount: result.totalAmount,
        wallet_amount_applied: walletAmount,
        gift_card_amount_applied: giftCardAmount,
        loyalty_points_used: loyaltyPointsRedeemed,
        loyalty_discount_amount: loyaltyDiscountAmount,
        paystack_amount: amountToCollect,
      });
    }

    let init;
    try {
      init = await initializeOnlinePayment({
        tenantId,
        email,
        amountInSmallestUnit: amountMinor,
        currency: offer.currency || lastResortCurrency,
        reference,
        callbackUrl,
        lineItemName: "Custom offer",
        saveCard: saveCardRequested,
        metadata: { ...pricingMetadata, cancel_action: cancelAction },
        ...(() => {
          const ch = paystackChannelsForInitialize({ saveCard: saveCardRequested });
          return ch.channels ? { channels: ch.channels } : {};
        })(),
      });
    } catch (initErr) {
      for (const rb of reservedRollbacks) await rb();
      console.error("[custom-offers/pay] initializeOnlinePayment failed:", initErr);
      return errorResponse(
        "Payment provider is temporarily unavailable. Please try again in a moment.",
        "PAYMENT_INIT_FAILED",
        502
      );
    }

    const paymentUrl = init.authorizationUrl ?? null;

    let hostedClaimed = false;
    try {
      hostedClaimed = await claimCustomOfferForPaymentPending(adminSupabase, id, {
        payment_reference: reference,
        payment_url: paymentUrl,
      });
    } catch (updateError) {
      for (const rb of reservedRollbacks) await rb();
      console.error(
        "[custom-offers/accept] failed to persist payment_pending:",
        updateError instanceof Error ? updateError.message : updateError
      );
      return handleApiError(
        updateError instanceof Error ? updateError : new Error("Failed to save payment state"),
        "Unable to process payment. Please try again.",
        "DB_ERROR",
        500
      );
    }
    if (!hostedClaimed) {
      for (const rb of reservedRollbacks) await rb();
      return errorResponse(
        "Payment is already in progress for this offer. Wait a moment and try again.",
        "PAYMENT_IN_PROGRESS",
        409,
      );
    }

    await patchCustomOfferMessageAttachments(adminSupabase, id, { status: "payment_pending" });

    return successResponse({
      paymentUrl,
      deposit_required: providerRequiresDeposit,
      deposit_percentage: providerRequiresDeposit ? depositPct : 0,
      deposit_amount: paymentOption === "deposit" ? chargeAmount : 0,
      payment_option: paymentOption,
      total_amount: result.totalAmount,
      wallet_amount_applied: walletAmount,
      gift_card_amount_applied: giftCardAmount,
      loyalty_points_used: loyaltyPointsRedeemed,
      loyalty_discount_amount: loyaltyDiscountAmount,
      paystack_amount: amountToCollect,
    });
  } catch (error) {
    return handleApiError(error, "Failed to accept offer");
  }
}
