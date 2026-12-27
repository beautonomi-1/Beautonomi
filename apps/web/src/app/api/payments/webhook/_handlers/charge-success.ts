/**
 * Charge Event Handlers
 *
 * Handles charge.success and charge.failed Paystack webhook events including:
 *   - Standard booking payments
 *   - Custom offer payments
 *   - Wallet top-ups
 *   - Gift card orders
 *   - Membership orders
 *   - Provider subscription orders (one-time & authorization)
 *   - Additional charges on existing bookings
 */
import { NextResponse } from "next/server";
import crypto from "crypto";
import { convertFromSmallestUnit } from "@/lib/payments/paystack";
import { resolvePaystackFeeMajor } from "@/lib/payments/resolve-paystack-fee";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { bookingGiftVoidOutcome, giftCardCaptureAnswer } from "@/lib/bookings/gift-value-still-due";
import {
  computeGiftCardExpiresAt,
  resolveGiftCardValidityMonths,
} from "@/lib/gift-cards/gift-card-expiry";
import { ensureGiftCardSaleLedger, completeClaimedGiftCardOrder, releaseGiftCardOrderClaim } from "@/lib/gift-cards/ensure-gift-card-sale";
import { trackServer } from "@/lib/analytics/amplitude/server";
import { EVENT_PAYMENT_SUCCESS, EVENT_PAYMENT_FAILED } from "@/lib/analytics/amplitude/types";
import type { PaystackEvent, SupabaseClient } from "./shared";
import {
  savePaystackAuthorization,
  saveStripePaymentMethod,
  saveFlutterwaveCardToken,
  generateGiftCardCode,
} from "./shared";
import { membershipExpiresStillOpen, renewalPeriodEnd } from "@/lib/memberships/membership-renewal-retry";
import { subscriptionPaymentFailedAccessNote } from "@/lib/iap/apple/billing-active";
import { recordLoyaltyRedemption } from "@/lib/loyalty/record-redemption";
import { recordPromotionUsage } from "@/lib/promotions/record-promotion-usage";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { multiplyMoney, addMoney, percentOf, roundCurrency, subtractMoney } from "@beautonomi/utils";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import { resolveTenantIdForFinanceLedger } from "@/lib/finance/resolve-tenant-id-for-ledger";
import { resolveCommissionPercentageForBooking } from "@/lib/finance/resolve-commission-percentage-for-booking";
import { getTenantLocaleTagFromRegionConfig } from "@/lib/locale/tenant-locale";
import { recordProductOrderPayment } from "@/lib/orders/record-product-order-payment";
import { recordTerminalOrderPayment } from "@/lib/terminal/record-terminal-order-payment";
import {
  creditWalletForProductOrderIfNeeded,
  refundUnpaidProductOrderCardCharges,
  restockProductOrderLineItems,
  voidProductOrderGiftCardIfNeeded,
  ABANDONED_ORDER_REFUND_STILL_DUE,
  abandonedOrderMoneyStillDue,
} from "@/lib/orders/product-order-lifecycle";
import { tryCreateCustomerRecurringFromPaystackChargeMetadata } from "@/lib/recurring/try-create-recurring-from-paystack-metadata";
import { applyWalletTopupFromSuccessfulPaystackCharge } from "@/lib/wallet/apply-wallet-topup-from-paystack-success";
import { recordBookingPaystackPayment } from "@/lib/bookings/record-booking-paystack-payment";
import { recordBookingStripePayment } from "@/lib/bookings/record-booking-stripe-payment";
import { recordBookingFlutterwavePayment } from "@/lib/bookings/record-booking-flutterwave-payment";
import { recordBookingOnlineChargeLedger } from "@/lib/bookings/record-booking-online-charge-ledger";
import { syncBookingAfterPaystackSuccess } from "@/lib/bookings/sync-booking-after-paystack-success";
import { settleAdditionalChargeOnBooking } from "@/lib/bookings/settle-additional-charge-on-booking";
import {
  completeWalletGiftSyntheticPayments,
  ensureWalletGiftBookingPayments,
} from "@/lib/bookings/ensure-wallet-gift-booking-payments";
import { patchCustomOfferMessageAttachments } from "@/lib/custom-offers/sync-offer-message-attachments";
import { finalizeCustomOfferPaymentFromPaystackEvent } from "@/lib/custom-offers/finalize-custom-offer-payment";
import {
  isPaystackTerminalCharge,
  recordPaystackTerminalCharge,
  resolveKnownTerminalForCharge,
} from "@/lib/payments/paystack-terminal-webhook";
import {
  recordAdsBudgetOrderPayment,
  reverseAdsBudgetOrderPayment,
} from "@/lib/ads/ads-budget-order-payment";
import {
  alignRecognizedSubscriptionTerm,
  recordProviderSubscriptionPayment,
  returnRecordedPaystackSubscriptionCharge,
} from "@/lib/subscriptions/provider-subscription-payment";
import {
  authorizationLinkPatch,
  checkoutGrantAlreadyApplied,
  checkoutRenewalAccess,
  computePaidPeriodExpiresAt,
  rememberCheckoutGrant,
  loadProviderSubscriptionByPaystackCode,
  loadProviderSubscriptionByProviderId,
  loadProviderSubscriptionForPaystackCustomer,
  paystackActivationFields,
  subscriptionActivationFields,
  openSavedAuthorizationPeriod,
  checkoutPaymentOwnsPlan,
  renewalChargeAlreadySettled,
  returnPaystackChargeForOtherMerchant,
  shouldIgnorePaystackEventForRow,
  trackInboundPaystackSubscription,
} from "@/lib/subscriptions/provider-billing-merchant";
import { recordSuccessfulProviderSubscriptionRenewalFromInvoice } from "@/app/api/payments/webhook/_handlers/subscription-events";
import { slackNotifyPaymentFailed, slackNotifyUnrecognizedPayments } from "@/lib/integrations/slack/ops-triggers";
import {
  bookingFinancialsFromDb,
  expectedHostedCardAmountMajor,
  verifyBookingCharge,
  verifyPaystackBookingCharge,
} from "@/lib/bookings/verify-paystack-booking-charge";
import { isDepositFromPendingPaymentMetadata } from "@/lib/bookings/deposit-payment-marker";
import {
  mergeStoredCheckoutMetadata,
  normalizePaystackMetadata,
} from "@/lib/payments/normalize-paystack-metadata";

const ONLINE_VERIFY_PROVIDERS = new Set(["paystack", "stripe", "flutterwave"]);

/** Fill routing ids from the checkout row when the gateway omits custom metadata. */
async function fillMetadataFromCheckoutRow(
  supabase: SupabaseClient,
  reference: string | undefined,
  meta: Record<string, unknown>,
): Promise<void> {
  if (!reference) return;
  try {
    const query = supabase.from("online_payment_checkouts") as unknown as {
      select?: (columns: string) => {
        eq: (
          column: string,
          value: string,
        ) => { maybeSingle: () => Promise<{ data?: { metadata?: unknown } | null }> };
      };
    };
    if (!query || typeof query.select !== "function") return;
    const { data } = await query.select("metadata").eq("reference", reference).maybeSingle();
    const stored = data?.metadata;
    if (!stored || typeof stored !== "object" || Array.isArray(stored)) return;
    const merged = mergeStoredCheckoutMetadata(meta, stored as Record<string, unknown>);
    for (const key of Object.keys(meta)) {
      if (!(key in merged)) delete meta[key];
    }
    Object.assign(meta, merged);
  } catch {
    // A missing checkout row must not block a charge that already carries its metadata.
  }
}

async function lastResortCurrencyFromTenantId(
  tenantId: string | null | undefined,
  options?: { supabase?: SupabaseClient; providerId?: string | null | undefined },
): Promise<string> {
  if (tenantId) {
    const tr = await getTenantRegionConfig(tenantId);
    return tr?.defaultCurrency ?? LAST_RESORT_CURRENCY;
  }
  const pid = options?.providerId;
  if (options?.supabase && pid) {
    const { data } = await options.supabase
      .from("providers")
      .select("tenant_id")
      .eq("id", pid)
      .maybeSingle();
    const tid = (data as { tenant_id?: string | null } | null)?.tenant_id;
    if (tid) {
      const tr = await getTenantRegionConfig(tid);
      return tr?.defaultCurrency ?? LAST_RESORT_CURRENCY;
    }
  }
  return LAST_RESORT_CURRENCY;
}

function paystackChargeCurrency(
  data: { currency?: string; metadata?: Record<string, unknown> | null },
  recordCurrency?: string | null,
): string {
  return String(
    data.currency || data.metadata?.currency || recordCurrency || LAST_RESORT_CURRENCY,
  ).toUpperCase();
}

type RecordGatewayBookingPaymentInput = {
  bookingId: string;
  tenantId: string | null;
  reference: string;
  amountMajor: number;
  source: string;
  paymentOption?: string | null;
  requiresDeposit?: boolean;
  saveCard?: boolean;
  notes?: string;
  currency?: string | null;
  metadata?: Record<string, unknown> | null;
};

/** Paystack reference vs Stripe PaymentIntent id — keeps booking_payments aligned with the rail. */
async function recordGatewayBookingPayment(
  supabase: SupabaseClient,
  paymentProvider: "paystack" | "stripe" | "flutterwave",
  input: RecordGatewayBookingPaymentInput,
) {
  if (paymentProvider === "flutterwave") {
    const meta = input.metadata ?? {};
    const transactionId =
      typeof meta.flutterwave_transaction_id === "string"
        ? meta.flutterwave_transaction_id.trim()
        : "";
    return recordBookingFlutterwavePayment(supabase, {
      bookingId: input.bookingId,
      tenantId: input.tenantId,
      transactionId: transactionId || input.reference,
      reference: input.reference,
      amountMajor: input.amountMajor,
      currency: input.currency,
      source: input.source,
      paymentOption: input.paymentOption,
      requiresDeposit: input.requiresDeposit,
      notes: input.notes,
    });
  }
  if (paymentProvider === "stripe") {
    const meta = input.metadata ?? {};
    const paymentIntentId =
      typeof meta.stripe_payment_intent_id === "string"
        ? meta.stripe_payment_intent_id.trim()
        : "";
    return recordBookingStripePayment(supabase, {
      bookingId: input.bookingId,
      tenantId: input.tenantId,
      paymentIntentId: paymentIntentId || null,
      reference: input.reference,
      amountMajor: input.amountMajor,
      currency: input.currency,
      source: input.source,
      notes: input.notes,
    });
  }
  return recordBookingPaystackPayment(supabase, {
    bookingId: input.bookingId,
    tenantId: input.tenantId,
    reference: input.reference,
    transactionId: null,
    amountMajor: input.amountMajor,
    source: input.source,
    paymentOption: input.paymentOption,
    requiresDeposit: input.requiresDeposit,
    saveCard: input.saveCard,
    notes: input.notes,
  });
}

async function resolvePaystackChargeFees(
  supabase: SupabaseClient,
  amount: number | undefined,
  fees: number | undefined,
  currency: string,
  channel?: string | null,
  paymentProvider: "paystack" | "stripe" | "flutterwave" = "paystack",
) {
  const { resolveOnlineChargeFees } = await import("@/lib/payments/resolve-gateway-fees");
  return resolveOnlineChargeFees(supabase, paymentProvider, {
    amountSmallest: amount,
    feesSmallest: fees,
    currency,
    channel,
  });
}

/** Paystack charge webhook payload (reference, metadata, amount, etc.) */
type PaystackChargeData = {
  reference?: string;
  metadata?: Record<string, unknown> & { booking_id?: string; customer_id?: string; [k: string]: unknown };
  amount?: number;
  fees?: number;
  currency?: string;
  customer?: { email?: string; customer_code?: string };
  authorization?: { authorization_code?: string; reusable?: boolean; last4?: string; exp_month?: string; exp_year?: string; brand?: string; card_type?: string };
  message?: string;
  gateway_response?: string;
  /** Present on some subscription renewal charges (Paystack object shape varies by event). */
  subscription?: { subscription_code?: string };
  plan?: { subscription?: { subscription_code?: string } };
  /** Stripe settlement sets this so ledger rows use provider stripe. */
  __paymentProvider?: "paystack" | "stripe" | "flutterwave";
};

export type ProcessSuccessfulPaymentOptions = {
  paymentProvider?: "paystack" | "stripe" | "flutterwave";
};

function resolveChargePaymentProvider(
  data: PaystackChargeData,
): "paystack" | "stripe" | "flutterwave" {
  return data.__paymentProvider ?? "paystack";
}

function onlineGatewayRailLabel(provider: "paystack" | "stripe" | "flutterwave"): string {
  if (provider === "stripe") return "Stripe";
  if (provider === "flutterwave") return "Flutterwave";
  return "Paystack";
}

/**
 * Resolve Paystack subscription code from a charge.failed / charge payload.
 * Renewals may omit booking metadata; subscription linkage can appear on metadata or nested objects.
 */
function extractPaystackSubscriptionCodeFromCharge(data: PaystackChargeData): string | null {
  const meta = data.metadata || {};
  const fromMeta = meta.subscription_code ?? meta.paystack_subscription_code;
  if (typeof fromMeta === "string" && fromMeta.trim()) return fromMeta.trim();
  const direct = data.subscription?.subscription_code;
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const fromPlan = data.plan?.subscription?.subscription_code;
  if (typeof fromPlan === "string" && fromPlan.trim()) return fromPlan.trim();
  return null;
}

/** Booking row fields used in charge handlers */
type ChargeBookingRow = Record<string, unknown> & {
  payment_status?: string;
  payment_reference?: string;
  provider_id?: string;
  customer_id?: string;
  booking_number?: string;
  total_amount?: number;
  tip_amount?: number;
  tax_amount?: number;
  travel_fee?: number;
  service_fee_amount?: number;
  platform_service_fee?: number;
  loyalty_points_used?: number;
  currency?: string;
  promotion_id?: string;
  promotion_discount_amount?: number;
  tenant_id?: string | null;
  gift_card_amount?: number;
};

/** payment_transactions statuses that mean the charge was actually captured. */
const SETTLED_PAYMENT_TX_STATUSES = ["success", "refunded", "partially_refunded"] as const;

/**
 * Booking statuses after which incoming money must not be applied (F2-08).
 * `completed` is terminal for the lifecycle but a late charge for a completed
 * booking is still legitimately owed, so it is deliberately excluded here.
 */
const MONEY_TERMINAL_BOOKING_STATUSES = new Set(["cancelled", "no_show", "declined"]);

function isMoneyTerminalBookingStatus(status: unknown): boolean {
  return typeof status === "string" && MONEY_TERMINAL_BOOKING_STATUSES.has(status.toLowerCase());
}

/**
 * F2-08 / F2-16: late `charge.success` for a cancelled / no_show / declined
 * booking. Refund the gateway charge (idempotent key per booking+reference),
 * flag the existing payment_transactions row (if any — e.g. the `failed` row
 * from an earlier charge.failed) and open a reconciliation exception so ops
 * can see the money movement. Never throws: the webhook must ack 200 so the
 * gateway does not keep replaying an event we have already dealt with.
 */
async function handleLateChargeSuccessOnTerminalBooking(
  supabase: SupabaseClient,
  input: {
    bookingId: string;
    bookingStatus: string;
    tenantId: string | null;
    reference: string;
    paymentProvider: string;
    amountMajor: number;
    currency: string;
  },
): Promise<void> {
  const { bookingId, reference, paymentProvider, amountMajor, currency } = input;
  let refundId: string | null = null;
  let refundError: string | null = null;
  if (amountMajor > 0) {
    try {
      const { refundGatewayCharge } = await import("@/lib/payments/refund-gateway-charge");
      const result = await refundGatewayCharge({
        reference,
        amountMajor,
        currency,
        tenantId: input.tenantId,
        reason: `Late ${paymentProvider} charge.success after booking was ${input.bookingStatus}`,
        idempotencyKey: `booking_late_success_refund:${bookingId}:${reference}`,
        fallbackProvider:
          paymentProvider === "stripe" || paymentProvider === "flutterwave"
            ? paymentProvider
            : "paystack",
      });
      refundId = result.refundId ?? null;
    } catch (e) {
      refundError = e instanceof Error ? e.message : String(e);
      console.error("[charge-success] late success auto-refund failed:", {
        bookingId,
        reference,
        paymentProvider,
        error: refundError,
      });
    }
  }
  const requiresRefund = refundError !== null;

  try {
    const { data: existingTx } = await supabase
      .from("payment_transactions")
      .select("id, status, metadata")
      .eq("provider", paymentProvider)
      .eq("reference", reference)
      .maybeSingle();
    if (existingTx?.id) {
      const prevMeta =
        existingTx.metadata && typeof existingTx.metadata === "object" && !Array.isArray(existingTx.metadata)
          ? (existingTx.metadata as Record<string, unknown>)
          : {};
      await supabase
        .from("payment_transactions")
        .update({
          ...(requiresRefund ? {} : { status: "refunded" }),
          metadata: {
            ...prevMeta,
            late_success_on_terminal_booking: true,
            terminal_booking_status: input.bookingStatus,
            requires_refund: requiresRefund,
            auto_refund_id: refundId,
            auto_refund_error: refundError,
          },
        })
        .eq("provider", paymentProvider)
        .eq("reference", reference);
    }
  } catch (e) {
    console.error("[charge-success] late success payment_transactions flag failed:", e);
  }

  if (input.tenantId) {
    try {
      const { recordReconciliationException } = await import(
        "@/lib/finance/record-reconciliation-exception"
      );
      await recordReconciliationException({
        supabase,
        tenantId: input.tenantId,
        currency,
        psp: paymentProvider,
        externalId: reference,
        internalId: bookingId,
        amount: amountMajor,
        mismatchReason: requiresRefund
          ? `Late ${paymentProvider} charge.success on ${input.bookingStatus} booking; automatic refund FAILED (${refundError}) — manual refund required`
          : `Late ${paymentProvider} charge.success on ${input.bookingStatus} booking; charge auto-refunded`,
        metadata: {
          kind: "late_charge_success_terminal_booking",
          booking_id: bookingId,
          booking_status: input.bookingStatus,
          requires_refund: requiresRefund,
          auto_refund_id: refundId,
        },
      });
    } catch (e) {
      console.error("[charge-success] late success reconciliation exception insert failed:", e);
    }
  }

  slackNotifyUnrecognizedPayments({
    tenantId: input.tenantId,
    count: 1,
    amountMajor,
    currency,
    source: requiresRefund
      ? `${paymentProvider}_webhook:late_success_terminal_booking_refund_failed`
      : `${paymentProvider}_webhook:late_success_terminal_booking_refunded`,
  });
}

function emitPaystackPaymentFailedSlack(
  data: PaystackChargeData,
  extras?: { bookingId?: string | null; orderId?: string | null },
) {
  slackNotifyPaymentFailed({
    source: "paystack",
    reference: data.reference ?? null,
    bookingId:
      extras?.bookingId ??
      (typeof data.metadata?.booking_id === "string" ? data.metadata.booking_id : null),
    orderId:
      extras?.orderId ??
      (typeof data.metadata?.product_order_id === "string" ? data.metadata.product_order_id : null),
    amountMajor:
      typeof data.amount === "number"
        ? convertFromSmallestUnit(data.amount, paystackChargeCurrency(data))
        : null,
    reason: data.gateway_response || data.message || null,
    customerEmail: data.customer?.email ?? null,
  });
}

// ─── Exported Handlers ───────────────────────────────────────────────────────

/**
 * Handle charge.success events — booking fulfilment, card saving, ledger entries
 */
export async function handleChargeSuccess(
  event: PaystackEvent,
  supabase: SupabaseClient,
): Promise<NextResponse> {
  await processSuccessfulPayment(event.data, supabase);
  return NextResponse.json({ received: true });
}

/**
 * Handle charge.failed events — mark bookings failed, void gift-card holds, etc.
 */
export async function handleChargeFailed(
  event: PaystackEvent,
  supabase: SupabaseClient,
): Promise<NextResponse> {
  await processFailedPayment(event.data, supabase);
  return NextResponse.json({ received: true });
}

// ─── charge.success internals ────────────────────────────────────────────────

export async function processSuccessfulPayment(
  data: PaystackChargeData,
  supabase: SupabaseClient,
  options?: ProcessSuccessfulPaymentOptions,
) {
  const paymentProvider =
    options?.paymentProvider ?? data.__paymentProvider ?? "paystack";
  const reference = data.reference;
  const metaObj = normalizePaystackMetadata(data.metadata);
  await fillMetadataFromCheckoutRow(supabase, reference, metaObj);
  const hasNonAdsRoutingMetadata = Boolean(
    metaObj.product_order_id ||
      metaObj.wallet_topup_id ||
      metaObj.gift_card_order_id ||
      metaObj.membership_order_id ||
      metaObj.provider_subscription_order_id ||
      metaObj.custom_offer_id ||
      metaObj.booking_id ||
      metaObj.bookingId ||
      metaObj.provider_invoice_id ||
      metaObj.terminal_order_id ||
      metaObj.kind === "card_verification" ||
      metaObj.marketing_credit_topup === true ||
      metaObj.marketing_credit_topup === "true",
  );
  if (reference && !metaObj.ads_budget_order_id && !hasNonAdsRoutingMetadata) {
    const { data: adsByRef } = await supabase
      .from("ads_budget_orders")
      .select("id, campaign_id, provider_id")
      .eq("paystack_reference", String(reference))
      .maybeSingle();
    if (adsByRef) {
      const ar = adsByRef as { id?: unknown; campaign_id?: string | null; provider_id?: string | null };
      const orderIdStr = ar.id != null && ar.id !== "" ? String(ar.id) : "";
      if (orderIdStr) {
        metaObj.ads_budget_order_id = orderIdStr;
        if (ar.campaign_id) metaObj.campaign_id = ar.campaign_id;
        if (ar.provider_id) metaObj.provider_id = ar.provider_id;
      }
    }
  }
  if (reference && !metaObj.provider_subscription_order_id) {
    const { data: subOrderByRef } = await supabase
      .from("provider_subscription_orders")
      .select("id")
      .eq("paystack_reference", String(reference))
      .maybeSingle();
    if (subOrderByRef) {
      const sid = (subOrderByRef as { id?: unknown }).id;
      const idStr = sid != null && sid !== "" ? String(sid) : "";
      if (idStr) {
        metaObj.provider_subscription_order_id = idStr;
      }
    }
  }
  if (reference && !metaObj.wallet_topup_id) {
    const { enrichWalletTopupMetadataFromReference } = await import(
      "@/lib/wallet/enrich-wallet-topup-metadata-from-reference"
    );
    await enrichWalletTopupMetadataFromReference(supabase, String(reference), metaObj);
  }
  if (reference && !metaObj.booking_id && !metaObj.bookingId) {
    const { enrichBookingMetadataFromReference } = await import(
      "@/lib/bookings/enrich-booking-metadata-from-reference"
    );
    await enrichBookingMetadataFromReference(supabase, String(reference), metaObj);
  }
  data.metadata = metaObj as PaystackChargeData["metadata"];
  if (isPaystackTerminalCharge(data as any)) {
    await recordPaystackTerminalCharge(supabase, data as any);
    return;
  }
  const { metadata, amount, fees, currency, customer, authorization } = data;
  const paystackCurrency = paystackChargeCurrency(data);

  if (!reference || !metadata?.booking_id) {
    if (metadata?.product_order_id && reference) {
      const productOrderId = String(metadata.product_order_id);
      const amountMajor = convertFromSmallestUnit(amount || 0, paystackCurrency);
      const { data: poBeforeRow } = await (supabase.from("product_orders") as any)
        .select("total_amount, wallet_amount, gift_card_amount, payment_reference, tenant_id, currency, payment_status, status")
        .eq("id", productOrderId)
        .maybeSingle();
      const ps = String((poBeforeRow as { payment_status?: string } | null)?.payment_status ?? "").toLowerCase();
      const st = String((poBeforeRow as { status?: string } | null)?.status ?? "").toLowerCase();
      const orderClosed =
        ps === "failed" || st === "cancelled" || st === "refunded";
      if (poBeforeRow && orderClosed && ps !== "pending") {
        // Expire, charge.failed, and paid-order cancel set payment off pending.
        // A late charge.success for that reference must not strand money.
          const currencyCode = String((poBeforeRow as { currency?: string | null }).currency || paystackCurrency || "ZAR").toUpperCase();
          try {
            const { refundGatewayCharge } = await import("@/lib/payments/refund-gateway-charge");
            await refundGatewayCharge({
              reference: String(reference),
              amountMajor,
              currency: currencyCode,
              tenantId: (poBeforeRow as { tenant_id?: string | null }).tenant_id ?? null,
              reason: "Late Paystack charge.success after product order was cancelled",
              idempotencyKey: `product_order_late_success_refund:${productOrderId}:${reference}`,
              fallbackProvider: "paystack",
            });
            const { slackNotifyProductOrderPaymentNotRecorded } = await import(
              "@/lib/integrations/slack/ops-triggers"
            );
            slackNotifyProductOrderPaymentNotRecorded({
              tenantId: (poBeforeRow as { tenant_id?: string | null }).tenant_id ?? null,
              productOrderId,
              reference: String(reference),
              source: "paystack_webhook:late_success_refund",
              amountMajor,
              currency: (poBeforeRow as { currency?: string | null }).currency ?? null,
            });
            return;
          } catch (e) {
            const { slackNotifyProductOrderPaymentNotRecorded } = await import(
              "@/lib/integrations/slack/ops-triggers"
            );
            slackNotifyProductOrderPaymentNotRecorded({
              tenantId: (poBeforeRow as { tenant_id?: string | null }).tenant_id ?? null,
              productOrderId,
              reference: String(reference),
              source: "paystack_webhook:late_success_refund_failed",
              amountMajor,
              currency: (poBeforeRow as { currency?: string | null }).currency ?? null,
            });
            throw e;
          }
      }
      if (poBeforeRow && orderClosed && ps === "pending") {
        // Customer or provider cancel leaves payment_status pending. Recorded card
        // legs were already released. Refund only a charge that was never stored.
        const { data: existingCharge, error: existingChargeError } = await (
          supabase.from("payment_transactions") as any
        )
          .select("id")
          .eq("provider", paymentProvider)
          .eq("reference", String(reference))
          .limit(1);
        if (existingChargeError) {
          console.error("[charge-success] closed product order charge lookup failed", existingChargeError);
          const { slackNotifyProductOrderPaymentNotRecorded } = await import(
            "@/lib/integrations/slack/ops-triggers"
          );
          slackNotifyProductOrderPaymentNotRecorded({
            tenantId: (poBeforeRow as { tenant_id?: string | null }).tenant_id ?? null,
            productOrderId,
            reference: String(reference),
            source: "paystack_webhook:closed_pending_lookup_failed",
            amountMajor,
            currency: (poBeforeRow as { currency?: string | null }).currency ?? null,
          });
          return;
        }
        if ((existingCharge?.length ?? 0) === 0) {
          const currencyCode = String(
            (poBeforeRow as { currency?: string | null }).currency || paystackCurrency || "ZAR",
          ).toUpperCase();
          try {
            const { refundGatewayCharge } = await import("@/lib/payments/refund-gateway-charge");
            await refundGatewayCharge({
              reference: String(reference),
              amountMajor,
              currency: currencyCode,
              tenantId: (poBeforeRow as { tenant_id?: string | null }).tenant_id ?? null,
              reason: "Late Paystack charge.success after product order was cancelled",
              idempotencyKey: `product_order_late_success_refund:${productOrderId}:${reference}`,
              fallbackProvider: "paystack",
            });
            const { slackNotifyProductOrderPaymentNotRecorded } = await import(
              "@/lib/integrations/slack/ops-triggers"
            );
            slackNotifyProductOrderPaymentNotRecorded({
              tenantId: (poBeforeRow as { tenant_id?: string | null }).tenant_id ?? null,
              productOrderId,
              reference: String(reference),
              source: "paystack_webhook:closed_pending_refund",
              amountMajor,
              currency: (poBeforeRow as { currency?: string | null }).currency ?? null,
            });
          } catch (e) {
            console.error("[charge-success] closed pending product order refund failed", e);
            throw e;
          }
        }
        return;
      }
      if (poBeforeRow) {
        const { loadSuccessfulProductOrderCardCharges, priorProductOrderCardPayments, productOrderPaystackChargeIsAllowed } =
          await import("@/lib/payments/resolve-paystack-initialize-amount");
        const recordedCharges = await loadSuccessfulProductOrderCardCharges(supabase, productOrderId);
        const orderCurrency = String(
          (poBeforeRow as { currency?: string | null }).currency || paystackCurrency || "ZAR",
        ).toUpperCase();
        const priorCharges = recordedCharges.ok
          ? priorProductOrderCardPayments(recordedCharges.rows, String(reference), orderCurrency)
          : null;
        const chargeAllowed =
          priorCharges != null &&
          productOrderPaystackChargeIsAllowed({
            total: Number(poBeforeRow.total_amount ?? 0),
            wallet: Number(poBeforeRow.wallet_amount ?? 0),
            gift: Number(poBeforeRow.gift_card_amount ?? 0),
            priorCardPayments: priorCharges.priorCardPayments,
            amountMajor,
            referenceAlreadyRecorded: priorCharges.referenceAlreadyRecorded,
            currency: orderCurrency,
          });
        if (!chargeAllowed) {
          const psPaid = ps === "paid";
          if (psPaid || ps === "failed" || st === "cancelled") {
            const currencyCode = String(
              (poBeforeRow as { currency?: string | null }).currency || paystackCurrency || "ZAR",
            ).toUpperCase();
            try {
              const { refundGatewayCharge } = await import("@/lib/payments/refund-gateway-charge");
              await refundGatewayCharge({
                reference: String(reference),
                amountMajor,
                currency: currencyCode,
                tenantId: (poBeforeRow as { tenant_id?: string | null }).tenant_id ?? null,
                reason: psPaid
                  ? "Duplicate Paystack charge.success on already-paid product order"
                  : "Late Paystack charge.success after product order was closed",
                idempotencyKey: `product_order_late_success_refund:${productOrderId}:${reference}`,
                fallbackProvider: "paystack",
              });
              const { slackNotifyProductOrderPaymentNotRecorded } = await import(
                "@/lib/integrations/slack/ops-triggers"
              );
              slackNotifyProductOrderPaymentNotRecorded({
                tenantId: (poBeforeRow as { tenant_id?: string | null }).tenant_id ?? null,
                productOrderId,
                reference: String(reference),
                source: psPaid ? "paystack_webhook:duplicate_paid_refund" : "paystack_webhook:amount_mismatch_refund",
                amountMajor,
                currency: (poBeforeRow as { currency?: string | null }).currency ?? null,
              });
              return;
            } catch (e) {
              console.error("[charge-success] product order surplus charge refund failed", e);
            }
          }
          console.error("[charge-success] product order amount mismatch", {
            productOrderId,
            amountMajor,
            reference,
          });
          const { slackNotifyProductOrderPaymentNotRecorded } = await import(
            "@/lib/integrations/slack/ops-triggers"
          );
          slackNotifyProductOrderPaymentNotRecorded({
            tenantId: poBeforeRow.tenant_id ?? null,
            productOrderId,
            reference: String(reference),
            source: "paystack_webhook:amount_mismatch",
            amountMajor,
            currency: poBeforeRow.currency ?? null,
          });
          return;
        }
      }
      const payRecord = await recordProductOrderPayment({
        supabase,
        productOrderId,
        reference: String(reference),
        amountMajor: convertFromSmallestUnit(amount || 0, paystackCurrency),
        feesMajor: convertFromSmallestUnit(fees || 0, paystackCurrency),
        source: "paystack_webhook",
        provider: paymentProvider,
      });
      if (!payRecord.ok) {
        console.error("[charge-success] product order payment not recorded (order may be non-payable)", {
          productOrderId,
          reference,
        });
        const { data: afterRow } = await (supabase.from("product_orders") as any)
          .select("payment_status, status, tenant_id, currency")
          .eq("id", productOrderId)
          .maybeSingle();
        const afterPs = String(afterRow?.payment_status ?? "").toLowerCase();
        const afterSt = String(afterRow?.status ?? "").toLowerCase();
        const closedAfter =
          afterPs === "failed" || afterSt === "cancelled" || afterSt === "refunded";
        if (afterRow && closedAfter) {
          const { data: existingCharge, error: existingChargeError } = await (
            supabase.from("payment_transactions") as any
          )
            .select("id")
            .eq("provider", paymentProvider)
            .eq("reference", String(reference))
            .limit(1);
          if (!existingChargeError && (existingCharge?.length ?? 0) === 0) {
            const currencyCode = String(
              afterRow.currency || paystackCurrency || "ZAR",
            ).toUpperCase();
            try {
              const { refundGatewayCharge } = await import("@/lib/payments/refund-gateway-charge");
              await refundGatewayCharge({
                reference: String(reference),
                amountMajor,
                currency: currencyCode,
                tenantId: afterRow.tenant_id ?? null,
                reason: "Late Paystack charge.success after product order was closed",
                idempotencyKey: `product_order_late_success_refund:${productOrderId}:${reference}`,
                fallbackProvider: "paystack",
              });
            } catch (refundErr) {
              console.error("[charge-success] closed product order refund after record failed", refundErr);
              throw refundErr;
            }
          }
        }
        const { slackNotifyProductOrderPaymentNotRecorded } = await import(
          "@/lib/integrations/slack/ops-triggers"
        );
        slackNotifyProductOrderPaymentNotRecorded({
          tenantId: poBeforeRow?.tenant_id ?? afterRow?.tenant_id ?? null,
          productOrderId,
          reference: String(reference),
          source: "paystack_webhook",
          amountMajor,
          currency: poBeforeRow?.currency ?? afterRow?.currency ?? null,
        });
        return;
      }
      const { notifyProductOrderPaidIfTransitioned } = await import(
        "@/lib/notifications/notify-product-order-paid"
      );
      await notifyProductOrderPaidIfTransitioned(supabase, productOrderId, {
        transitionedToPaid: payRecord.transitionedToPaid,
      });
      return;
    }
    if (metadata?.terminal_order_id && reference) {
      const terminalOrderId = String(metadata.terminal_order_id);
      const amountMajor = convertFromSmallestUnit(amount || 0, paystackCurrency);
      const { validateTerminalOrderPaystackPayment } = await import(
        "@/lib/terminal/validate-terminal-order-paystack-payment"
      );
      const guard = await validateTerminalOrderPaystackPayment(supabase, {
        terminalOrderId,
        amountMajor,
        reference: String(reference),
        metadataProviderId:
          typeof metadata.provider_id === "string" ? metadata.provider_id : null,
      });

      if (guard.ok === false) {
        console.error(
          `[charge-success] terminal order payment rejected (${guard.reason}):`,
          terminalOrderId,
        );
        return;
      }

      const commercialModel = String(guard.order.commercial_model ?? "once_off_purchase") as
        | "once_off_purchase"
        | "rental"
        | "subscription_bundle"
        | "lease_to_own"
        | "financed"
        | "promotional";

      const payRecord = await recordTerminalOrderPayment({
        supabase,
        terminalOrderId,
        reference: String(reference),
        amountMajor,
        feesMajor: convertFromSmallestUnit(fees || 0, paystackCurrency),
        commercialModel,
        source: "paystack_webhook",
        provider: paymentProvider,
      });
      const { notifyTerminalOrderPaidIfTransitioned } = await import(
        "@/lib/terminal/notify-terminal-order-paid"
      );
      await notifyTerminalOrderPaidIfTransitioned(supabase, terminalOrderId, {
        transitionedToPaid: payRecord.transitionedToPaid,
      });
      return;
    }
    // Non-booking flows (gift cards, subscriptions, etc.)
    if (metadata?.custom_offer_id) {
      await handleCustomOfferSuccess(
        { reference, metadata, amount, fees, currency, customer, authorization, paymentProvider },
        supabase,
      );
      return;
    }
    if (metadata?.wallet_topup_id) {
      await applyWalletTopupFromSuccessfulPaystackCharge(
        { reference, metadata, amount, fees, paymentProvider },
        supabase,
      );
      return;
    }
    if (metadata?.marketing_credit_topup === true || metadata?.marketing_credit_topup === "true") {
      const { applyMarketingTopupFromPaystackSuccess } = await import(
        "@/lib/marketing/apply-marketing-topup-from-paystack"
      );
      const providerId = String(metadata?.provider_id ?? "");
      const amountZar = Number(metadata?.amount_zar ?? convertFromSmallestUnit(amount, paystackCurrency));
      await applyMarketingTopupFromPaystackSuccess({
        supabase,
        providerId,
        amountZar,
        feesZar: convertFromSmallestUnit(fees || 0, paystackCurrency),
        currency: typeof metadata?.currency === "string" ? metadata.currency : null,
        paystackReference: reference,
        metadata: metadata as Record<string, unknown>,
        paymentProvider,
      });
      return;
    }
    if (metadata?.gift_card_order_id) {
      await handleGiftCardOrderSuccess(
        { reference, metadata, amount, fees, currency, paymentProvider },
        supabase,
      );
      return;
    }
    if (metadata?.membership_order_id) {
      await handleMembershipOrderSuccess(
        { reference, metadata, amount, fees, currency, authorization, customer, paymentProvider },
        supabase,
      );
      return;
    }
    if (metadata?.provider_subscription_order_id) {
      if (metadata?.kind === "subscription_authorization") {
        await handleSubscriptionAuthorizationSuccess(
          {
            reference,
            metadata,
            amount,
            fees,
            currency,
            customer,
            authorization: data.authorization,
            paymentProvider,
          },
          supabase,
        );
      } else {
        await handleProviderSubscriptionOrderSuccess(
          {
            reference,
            metadata,
            amount,
            fees,
            currency,
            customer,
            authorization: data.authorization,
            paymentProvider,
          },
          supabase,
        );
      }
      return;
    }
    if (metadata?.ads_budget_order_id) {
      await handleAdsBudgetOrderSuccess(
        { reference, metadata, amount, fees, currency, paymentProvider },
        supabase,
      );
      return;
    }
    if (metadata?.provider_invoice_id) {
      await handleProviderInvoicePaymentSuccess(
        { reference, metadata, amount, currency, paymentProvider },
        supabase,
      );
      return;
    }
    if (metadata?.kind === "card_verification" && reference) {
      await handleCustomerCardVerificationSuccess(
        {
          reference,
          metadata,
          amount: amount || 0,
          fees: fees || 0,
          currency,
          customer,
          authorization,
          paymentProvider,
        },
        supabase,
      );
      return;
    }
    // Recurring subscription renewal: Paystack sends the subscription code on the
    // charge (no order metadata). Recognize it idempotently — invoice.update for
    // the same renewal dedupes on the shared transaction reference, so whichever
    // event arrives first wins and the other is a no-op.
    const renewalSubscriptionCode = extractPaystackSubscriptionCodeFromCharge(data);
    if (renewalSubscriptionCode && reference) {
      await handleSubscriptionRenewalChargeSuccess(
        { reference, subscriptionCode: renewalSubscriptionCode, amount, fees, data },
        supabase,
      );
      return;
    }
    if (
      reference &&
      (metadata?.dunning_retry === true ||
        metadata?.dunning_retry === "true" ||
        metadata?.kind === "subscription_renewal")
    ) {
      const providerId = typeof metadata.provider_id === "string" ? metadata.provider_id : "";
      if (providerId) {
        const { settleDunningSubscriptionCharge } = await import(
          "@/lib/subscriptions/settle-dunning-subscription-charge"
        );
        await settleDunningSubscriptionCharge({
          supabase,
          reference: String(reference),
          providerId,
          planId: typeof metadata.plan_id === "string" ? metadata.plan_id : null,
          subscriptionId:
            typeof metadata.subscription_id === "string" ? metadata.subscription_id : null,
          amountMajor: convertFromSmallestUnit(Number(amount || 0), paystackCurrency),
          feesMajor: convertFromSmallestUnit(Number(fees || 0), paystackCurrency),
          paymentProvider: paymentProvider === "flutterwave" ? "flutterwave" : "paystack",
        });
      }
      return;
    }
    // Last resort: a hosted Paystack Virtual Terminal payment can arrive without any of
    // our routing metadata. Before giving up, try to map it to a known terminal (incl. a
    // Paystack verify re-read) so in-person terminal payments still land in the inbox.
    if (reference) {
      const terminalContext = await resolveKnownTerminalForCharge(supabase, data as any);
      if (terminalContext) {
        await recordPaystackTerminalCharge(supabase, data as any, { context: terminalContext });
        return;
      }
    }
    console.error("Missing reference or booking_id in payment data");
    return;
  }

  // Additional charge payment flow (metadata may use additional_charge_id or legacy charge_id)
  if (metadata?.additional_charge_id || metadata?.charge_id) {
    const merged = {
      ...metadata,
      additional_charge_id: metadata.additional_charge_id || metadata.charge_id,
    };
    await handleAdditionalChargeSuccess(
      { reference, metadata: merged, amount, fees, currency, customer, paymentProvider },
      supabase,
    );
    return;
  }

  if (
    metadata?.payment_type === "group_participant_share" ||
    metadata?.payment_type === "group_participant"
  ) {
    const participantId = String(
      metadata.group_participant_id ?? metadata.booking_participant_id ?? "",
    ).trim();
    const bookingId = String(metadata.booking_id ?? "").trim();
    if (participantId && bookingId && reference) {
      const { applyGroupParticipantPaystackSuccess } = await import(
        "@/lib/bookings/group-participant-payment"
      );
      await applyGroupParticipantPaystackSuccess(supabase, {
        bookingParticipantId: participantId,
        bookingId,
        reference: String(reference),
        amountMinor: amount,
        currency: paystackCurrency,
        feesMinor: fees,
        customerId:
          typeof metadata.customer_id === "string" ? metadata.customer_id : null,
        paymentProvider,
        stripePaymentIntentId:
          typeof metadata.stripe_payment_intent_id === "string"
            ? metadata.stripe_payment_intent_id
            : null,
        flutterwaveTransactionId:
          typeof metadata.flutterwave_transaction_id === "string"
            ? metadata.flutterwave_transaction_id
            : typeof metadata.transaction_id === "string"
              ? metadata.transaction_id
              : null,
      });
    }
    return;
  }

  // Pay remaining balance (deposit-only bookings)
  if (metadata?.payment_type === "booking_remaining") {
    await handleBookingRemainingSuccess(
      { reference, metadata, amount, fees, currency, customer, paymentProvider },
      supabase,
    );
    return;
  }

  // ── Standard booking payment ──────────────────────────────────────────────

  const { data: booking, error: bookingError } = await supabase
    .from("bookings")
    .select("*")
    .eq("id", metadata.booking_id)
    .single();

  if (bookingError || !booking) {
    // B2: previously logged + returned, which caused the webhook router to
    // return 200 to Paystack and never retry. Throw so the outer handler
    // records the event as failed and Paystack can retry. This covers the
    // race where the booking row was deleted between checkout initiation and
    // webhook delivery, OR metadata carrying a stale booking_id.
    const err = new Error(
      `charge.success: booking ${metadata.booking_id} not found (reference=${reference})`
    );
    (err as Error & { cause?: unknown }).cause = bookingError ?? null;
    throw err;
  }

  const bookingData = booking as ChargeBookingRow;
  const bookingPaystackCurrency = paystackChargeCurrency(data, bookingData.currency);

  const financeTenantId = await resolveTenantIdForFinanceLedger(supabase, {
    tenant_id: bookingData.tenant_id as string | null | undefined,
    provider_id: bookingData.provider_id as string | null | undefined,
  });

  // F2-16: only a *settled* row counts as "already settled". A `failed` row for
  // the same reference (charge.failed delivered first) must not short-circuit
  // into the idempotent-repair path, which would mark the booking paid.
  const { data: alreadySettledPaymentTx } = await supabase
    .from("payment_transactions")
    .select("id")
    .eq("provider", paymentProvider)
    .eq("reference", reference)
    .in("status", SETTLED_PAYMENT_TX_STATUSES)
    .maybeSingle();

  const bookingMetaRecord =
    metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? (metadata as Record<string, unknown>)
      : null;

  // F2-08: a late charge.success for a booking that is already cancelled /
  // no_show / declined must never mark it paid or post ledger — unless we can
  // revive a legacy "Payment failed" cancel. If the charge was settled before
  // the booking closed, the cancellation flow owns the refund and this retry
  // is a no-op. Otherwise auto-refund the gateway charge.
  if (isMoneyTerminalBookingStatus(bookingData.status)) {
    if (alreadySettledPaymentTx) {
      console.log(
        `[charge-success] ${paymentProvider} ref ${reference} already settled on terminal booking ${metadata.booking_id} — no-op.`,
      );
      return;
    }
    const amountMajorForRevive = convertFromSmallestUnit(amount || 0, bookingPaystackCurrency);
    if (String(bookingData.status).toLowerCase() === "cancelled") {
      const { revivePaymentFailedBooking } = await import(
        "@/lib/bookings/revive-payment-failed-booking"
      );
      const revived = await revivePaymentFailedBooking(supabase, {
        bookingId: String(metadata.booking_id),
        reference: String(reference),
        amountMajor: amountMajorForRevive,
        paymentProvider,
      });
      if (revived.ok) {
        const { data: reopened } = await supabase
          .from("bookings")
          .select(
            "id, status, payment_status, payment_reference, currency, tenant_id, total_amount, wallet_amount, gift_card_amount, tip_amount, tax_amount",
          )
          .eq("id", metadata.booking_id)
          .maybeSingle();
        if (reopened) {
          Object.assign(bookingData, reopened);
        }
      } else {
        await handleLateChargeSuccessOnTerminalBooking(supabase, {
          bookingId: metadata.booking_id,
          bookingStatus: String(bookingData.status),
          tenantId: (bookingData.tenant_id as string | null | undefined) ?? financeTenantId ?? null,
          reference: String(reference),
          paymentProvider,
          amountMajor: amountMajorForRevive,
          currency: bookingPaystackCurrency,
        });
        return;
      }
    } else {
      await handleLateChargeSuccessOnTerminalBooking(supabase, {
        bookingId: metadata.booking_id,
        bookingStatus: String(bookingData.status),
        tenantId: (bookingData.tenant_id as string | null | undefined) ?? financeTenantId ?? null,
        reference: String(reference),
        paymentProvider,
        amountMajor: amountMajorForRevive,
        currency: bookingPaystackCurrency,
      });
      return;
    }
  }

  let verifiedPendingPayment: Record<string, unknown> | null = null;
  if (!alreadySettledPaymentTx && ONLINE_VERIFY_PROVIDERS.has(paymentProvider)) {
    let verified = await verifyBookingCharge({
      supabase,
      bookingId: metadata.booking_id,
      reference: String(reference),
      amountSmallest: amount || 0,
      chargeCurrency:
        typeof (data as { currency?: string }).currency === "string"
          ? (data as { currency: string }).currency
          : null,
      tenantId: financeTenantId,
      bookingPaymentReference:
        typeof bookingData.payment_reference === "string" ? bookingData.payment_reference : null,
      bookingCurrency: typeof bookingData.currency === "string" ? bookingData.currency : null,
      psp: paymentProvider,
      fallbackAmountMajor:
        typeof bookingData.payment_reference === "string" &&
        bookingData.payment_reference.trim() === String(reference).trim()
          ? expectedHostedCardAmountMajor(bookingData)
          : null,
    });
    // Superseded reference: customer paid again from the booking page while an
    // older checkout tab still captured. Re-point the pending row or refund.
    if (verified.ok === false && verified.reason === "no_pending_payment") {
      const amountMajor = convertFromSmallestUnit(amount || 0, bookingPaystackCurrency);
      const statusNow = String(bookingData.status ?? "").toLowerCase();
      const payStatusNow = String(bookingData.payment_status ?? "").toLowerCase();
      const stillDue =
        !isMoneyTerminalBookingStatus(statusNow) &&
        (payStatusNow === "pending" || payStatusNow === "partially_paid") &&
        amountMajor > 0;
      if (stillDue) {
        const due = expectedHostedCardAmountMajor(bookingData);
        if (due == null || amountMajor + 0.01 >= due) {
          await supabase
            .from("bookings")
            .update({
              payment_reference: String(reference),
              payment_provider: paymentProvider,
              payment_status: "pending",
            })
            .eq("id", metadata.booking_id);
          const { data: pendingPay } = await supabase
            .from("payments")
            .select("id")
            .eq("booking_id", metadata.booking_id)
            .eq("status", "pending")
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();
          if (pendingPay?.id) {
            await supabase
              .from("payments")
              .update({
                payment_provider: paymentProvider,
                payment_provider_transaction_id: String(reference),
              })
              .eq("id", pendingPay.id);
          }
          bookingData.payment_reference = String(reference);
          verified = await verifyBookingCharge({
            supabase,
            bookingId: metadata.booking_id,
            reference: String(reference),
            amountSmallest: amount || 0,
            chargeCurrency:
              typeof (data as { currency?: string }).currency === "string"
                ? (data as { currency: string }).currency
                : null,
            tenantId: financeTenantId,
            bookingPaymentReference: String(reference),
            bookingCurrency: typeof bookingData.currency === "string" ? bookingData.currency : null,
            psp: paymentProvider,
            fallbackAmountMajor: expectedHostedCardAmountMajor(bookingData),
          });
        }
      }
      if (verified.ok === false && verified.reason === "no_pending_payment") {
        try {
          const { refundGatewayCharge } = await import("@/lib/payments/refund-gateway-charge");
          await refundGatewayCharge({
            reference: String(reference),
            amountMajor,
            currency: bookingPaystackCurrency,
            tenantId: financeTenantId,
            reason: `Superseded ${paymentProvider} capture with no pending payment row`,
            idempotencyKey: `booking_superseded_ref_refund:${metadata.booking_id}:${reference}`,
            fallbackProvider:
              paymentProvider === "stripe" || paymentProvider === "flutterwave"
                ? paymentProvider
                : "paystack",
          });
        } catch (refundErr) {
          console.error("[charge-success] superseded reference refund failed:", refundErr);
          slackNotifyUnrecognizedPayments({
            tenantId: financeTenantId,
            count: 1,
            amountMajor,
            currency:
              typeof bookingData.currency === "string" ? bookingData.currency : null,
            source: `${paymentProvider}_webhook:superseded_reference_refund_failed`,
          });
        }
        return;
      }
    }
    if (verified.ok === false) {
      console.error("[charge-success] booking online charge rejected:", {
        bookingId: metadata.booking_id,
        reference,
        reason: verified.reason,
        paymentProvider,
      });
      slackNotifyUnrecognizedPayments({
        tenantId: financeTenantId,
        count: 1,
        amountMajor: convertFromSmallestUnit(amount || 0, bookingPaystackCurrency),
        currency:
          typeof bookingData.currency === "string" ? bookingData.currency : null,
        source: `${paymentProvider}_webhook:${verified.reason}`,
      });
      return;
    }
    verifiedPendingPayment = verified.pendingPayment as Record<string, unknown>;
  }

  if (alreadySettledPaymentTx) {
    console.log(
      `[charge-success] ${paymentProvider} ref ${reference} already settled — checking ledger (idempotent retry).`,
    );
    const amountInCurrency = convertFromSmallestUnit(amount || 0, bookingPaystackCurrency);
    if (amountInCurrency > 0) {
      const recordedPayment = await recordGatewayBookingPayment(supabase, paymentProvider, {
        bookingId: metadata.booking_id,
        tenantId: bookingData.tenant_id ?? financeTenantId ?? null,
        reference,
        amountMajor: amountInCurrency,
        source: `${paymentProvider}_webhook_idempotent_repair`,
        paymentOption: typeof metadata?.payment_option === "string" ? metadata.payment_option : null,
        requiresDeposit: Boolean(metadata?.requires_deposit),
        saveCard: Boolean(metadata?.save_card),
        notes: `Payment received via ${onlineGatewayRailLabel(paymentProvider)} webhook retry. Ref: ${reference}`,
        currency: bookingPaystackCurrency,
        metadata: bookingMetaRecord,
      });
      if (recordedPayment.ok === false) {
        console.error("[charge-success] idempotent booking_payments repair failed:", recordedPayment);
        throw new Error(
          `booking_payments repair failed for ${reference}: ${"reason" in recordedPayment ? recordedPayment.reason : "unknown"}`,
        );
      }
    }
    const { data: bpForRef } = await supabase
      .from("booking_payments")
      .select("id")
      .eq("booking_id", metadata.booking_id)
      .eq("payment_provider_id", reference)
      .maybeSingle();
    if (bpForRef?.id) {
      const { data: ledgerForThisPayment } = await supabase
        .from("finance_transactions")
        .select("id")
        .eq("booking_id", metadata.booking_id)
        .eq("transaction_type", "payment")
        .eq("source_payment_id", bpForRef.id)
        .maybeSingle();
      if (ledgerForThisPayment) {
        await syncBookingAfterPaystackSuccess(supabase, metadata.booking_id, {
          paymentReference: reference,
          paymentProvider,
        });
        try {
          await tryCreateCustomerRecurringFromPaystackChargeMetadata(
            supabase,
            metadata as Record<string, unknown> | undefined,
          );
        } catch (recurringErr) {
          console.error("[recurring] charge.success idempotent recurring hook:", recurringErr);
        }
        return;
      }
    }
    console.log(
      `[charge-success] Paystack ref ${reference} in payment_transactions but finance ledger missing — backfilling`,
    );
  }

  // Calculate amounts (Paystack amounts are in smallest currency unit)
  const {
    amountInCurrency,
    feesInCurrency,
    feeSource: paystackFeeSource,
  } = await resolvePaystackChargeFees(
    supabase,
    amount,
    fees,
    bookingPaystackCurrency,
    typeof (data as { channel?: string }).channel === "string"
      ? (data as { channel?: string }).channel
      : null,
    paymentProvider,
  );

  const dbFinancials = bookingFinancialsFromDb(
    bookingData as Record<string, unknown>,
    verifiedPendingPayment as Parameters<typeof bookingFinancialsFromDb>[1] | undefined,
  );
  const tipAmount = dbFinancials.tipAmount;
  const taxAmount = dbFinancials.taxAmount;
  const travelFee = dbFinancials.travelFee;
  const serviceFeeAmount = dbFinancials.serviceFeeAmount;
  const walletAmountFromMeta = dbFinancials.walletAmountFromMeta;
  const giftCardAmountFromMeta = dbFinancials.giftCardAmountFromMeta;
  let giftForLedger = giftCardAmountFromMeta;
  const dropUncapturedGiftPayment = async () => {
    await supabase
      .from("booking_payments")
      .delete()
      .eq("booking_id", metadata.booking_id)
      .eq("payment_provider", "gift_card")
      .eq("status", "pending");
  };
  const bookingTotal = Number(bookingData.total_amount || 0);
  // Deposit-only first charges must not recognize full tip / tax / travel /
  // platform fee — that money may never be collected. Post those booking-level
  // rows only when this charge is a full (or remaining) settlement.
  const stdPaymentOption = String(metadata?.payment_option || "full");
  const stdRequiresDeposit = Boolean(metadata?.requires_deposit);
  const stdIsDeposit = stdRequiresDeposit && stdPaymentOption === "deposit";

  // Ensure booking_payments parity for webhook-first flows.
  // This keeps bookings.total_paid / payment_status aligned even if redirect verify is skipped.
  // Idempotency is enforced by migration 380 unique index on (payment_provider, payment_provider_id).
  let sourcePaymentId: string | null = null;
  if (amountInCurrency > 0) {
    const railLabel = onlineGatewayRailLabel(paymentProvider);
    const recordedPayment = await recordGatewayBookingPayment(supabase, paymentProvider, {
      bookingId: metadata.booking_id,
      tenantId: financeTenantId,
      reference,
      amountMajor: amountInCurrency,
      source: `${paymentProvider}_webhook`,
      paymentOption: stdPaymentOption,
      requiresDeposit: stdRequiresDeposit,
      saveCard: Boolean(metadata?.save_card),
      notes: stdIsDeposit
        ? `Deposit payment received via ${railLabel} webhook. Ref: ${reference}`
        : `Payment received via ${railLabel} webhook. Ref: ${reference}`,
      currency: bookingPaystackCurrency,
      metadata: bookingMetaRecord,
    });
    if (recordedPayment.ok === false) {
      console.error("[charge-success] booking_payments insert failed:", recordedPayment);
      throw new Error(
        `booking_payments insert failed for ${reference}: ${"reason" in recordedPayment ? recordedPayment.reason : "unknown"}`,
      );
    }
    sourcePaymentId = recordedPayment.bookingPaymentId;
  }

  const { error: updateError } = await supabase
    .from("bookings")
    .update({
      payment_reference: reference,
      payment_date: new Date().toISOString(),
      payment_provider: paymentProvider,
    })
    .eq("id", metadata.booking_id);

  if (updateError) {
    console.error("Error updating booking payment status:", updateError);
    throw updateError;
  }

  // Gift cards: capture reserved redemption
  let giftCardCaptured = giftCardAmountFromMeta <= 0;
  try {
    if (giftCardAmountFromMeta > 0) {
      const { data: captureResult, error: giftCaptureError } = await supabase.rpc(
        "capture_gift_card_redemption",
        {
          p_booking_id: metadata.booking_id,
        },
      );
      // Supabase returns an error object instead of throwing. An expired or inactive
      // card is handled below. Any other error leaves the reserved gift in the ledger:
      // the balance is still held, so dropping it would pay the booking without that money.
      if (giftCaptureError) throw giftCaptureError;

      if (giftCardCaptureAnswer(captureResult) === "absent") {
        giftForLedger = 0;
        console.warn(
          `Gift card redemption capture failed for booking ${metadata.booking_id}. Check if gift card expired.`,
        );
        await supabase
          .from("bookings")
          .update({
            gift_card_id: null,
            gift_card_amount: 0,
          })
          .eq("id", metadata.booking_id);
        await dropUncapturedGiftPayment();
      } else if (giftCardCaptureAnswer(captureResult) === "unknown") {
        const { rememberGiftCaptureStillDue } = await import(
          "@/lib/bookings/rollback-collectible-split-leg"
        );
        await rememberGiftCaptureStillDue(
          supabase,
          metadata.booking_id,
          bookingData?.tenant_id ?? null,
        );
      } else {
        giftCardCaptured = true;
      }
    }
  } catch (gcError: unknown) {
    const errorMessage = gcError instanceof Error ? gcError.message : String(gcError);

    if (errorMessage.includes("expired") || errorMessage.includes("no longer active")) {
      giftForLedger = 0;
      console.warn(
        `Gift card expired for booking ${metadata.booking_id}. Redemption voided:`,
        errorMessage,
      );

      await supabase
        .from("bookings")
        .update({
          gift_card_id: null,
          gift_card_amount: 0,
        })
        .eq("id", metadata.booking_id);
      await dropUncapturedGiftPayment();
    } else {
      console.error("Error capturing gift card redemption:", gcError);
      const { rememberGiftCaptureStillDue } = await import(
        "@/lib/bookings/rollback-collectible-split-leg"
      );
      await rememberGiftCaptureStillDue(
        supabase,
        metadata.booking_id,
        bookingData?.tenant_id ?? null,
      );
    }
  }

  await syncBookingAfterPaystackSuccess(supabase, metadata.booking_id, {
    paymentReference: reference,
    paymentProvider,
  });

  // Loyalty points: deduct if used (idempotent; same as verify so only one path applies)
  // §Customer-audit 2026-04: centralised through recordLoyaltyRedemption so both
  // the canonical `loyalty_points_ledger` and the legacy
  // `loyalty_point_transactions` table are kept in sync. Previously only the
  // legacy table was written to, so the ledger balance never reflected the
  // deduction and the customer could redeem the same points again.
  const loyaltyPointsUsed = Number(
    metadata?.loyalty_points_used ?? bookingData?.loyalty_points_used ?? 0
  );
  if (loyaltyPointsUsed > 0 && (metadata?.customer_id || bookingData?.customer_id)) {
    const customerId = (metadata?.customer_id || bookingData?.customer_id) as string;
    try {
      const result = await recordLoyaltyRedemption(supabase, {
        customerId,
        points: loyaltyPointsUsed,
        description: `Redeemed for booking ${bookingData?.booking_number ?? metadata.booking_id}`,
        bookingId: metadata.booking_id,
      });
      if (result.recorded) {
        const loyaltyDiscountAmount = Number(
          metadata?.loyalty_discount_amount ??
            (bookingData as { loyalty_discount_amount?: number }).loyalty_discount_amount ??
            0,
        );
        await supabase
          .from("bookings")
          .update({
            loyalty_points_used: loyaltyPointsUsed,
            loyalty_discount_amount: loyaltyDiscountAmount,
          })
          .eq("id", metadata.booking_id);
      } else if (result.reason !== "already_redeemed") {
        console.error("Loyalty points deduction failed (post-charge safety net):", result.reason || "not_recorded");
      }
    } catch (loyaltyErr: unknown) {
      const msg = loyaltyErr instanceof Error ? loyaltyErr.message : String(loyaltyErr);
      console.error("Loyalty points deduction failed:", msg);
    }
  }

  // Save card if requested and authorization is reusable
  if (
    metadata?.save_card &&
    authorization?.authorization_code &&
    authorization?.reusable &&
    customer?.email &&
    metadata?.customer_id
  ) {
    try {
      if (paymentProvider === "flutterwave") {
        await saveFlutterwaveCardToken({
          userId: metadata.customer_id,
          email: customer.email,
          token: authorization.authorization_code,
          lastFour: String(authorization.last4 ?? "0000"),
          expiryMonth: parseInt(authorization.exp_month || "0", 10),
          expiryYear: parseInt(authorization.exp_year || "0", 10),
          cardBrand: authorization.brand || authorization.card_type || "unknown",
          isDefault: metadata.set_as_default === true,
          supabase,
        });
      } else {
        await savePaystackAuthorization({
          userId: metadata.customer_id,
          email: customer.email,
          authorizationCode: authorization.authorization_code,
          lastFour: authorization.last4,
          expiryMonth: parseInt(authorization.exp_month || "0"),
          expiryYear: parseInt(authorization.exp_year || "0"),
          cardBrand: authorization.brand || authorization.card_type || "unknown",
          isDefault: metadata.set_as_default === true,
          supabase,
        });
      }
    } catch (saveError) {
      console.error("Error saving payment method:", saveError);
    }
  }

  const webhookNow = new Date().toISOString();

  const ledger = await recordBookingOnlineChargeLedger(supabase, {
    bookingId: metadata.booking_id,
    reference,
    provider: paymentProvider,
    amountMajor: amountInCurrency,
    feesMajor: feesInCurrency,
    feeSource: paystackFeeSource,
    walletAmountApplied: walletAmountFromMeta,
    giftCardAmountApplied: giftForLedger,
    customerEmail: customer?.email ?? null,
    isDeposit: stdIsDeposit,
    sourcePaymentId,
    bookingLevelAmountOverrides: {
      tip: tipAmount,
      tax: taxAmount,
      travel: travelFee,
      platformFee: serviceFeeAmount,
    },
    auditLegStyle: "paystack_standard",
    metadata: {
      paystack_reference: reference,
      customer_code: customer?.customer_code ?? null,
    },
  });
  if (ledger.ok === false) {
    throw ledger.error ?? new Error(`Failed to record Paystack finance ledger: ${ledger.reason}`);
  }
  if (ledger.skipped) {
    await completeWalletGiftSyntheticPayments(supabase, metadata.booking_id, {
      paymentLegSuffix: "",
    });
    return;
  }

  const splitWalletOrGift =
    walletAmountFromMeta > 0 || (giftCardCaptured && giftCardAmountFromMeta > 0);
  await ensureWalletGiftBookingPayments(supabase, {
    bookingId: metadata.booking_id,
    tenantId: bookingData.tenant_id ?? financeTenantId ?? null,
    walletAmount: walletAmountFromMeta,
    giftCardAmount: giftCardCaptured ? giftCardAmountFromMeta : 0,
    initialStatus: splitWalletOrGift ? "pending" : "completed",
  });

  await supabase
    .from("payments")
    .update({
      status: "paid",
      payment_provider: paymentProvider,
      payment_provider_transaction_id: reference,
      processed_at: webhookNow,
      payment_provider_response: data,
    })
    .eq("booking_id", metadata.booking_id)
    .eq("payment_provider", paymentProvider)
    .eq("payment_provider_transaction_id", reference);

  await completeWalletGiftSyntheticPayments(supabase, metadata.booking_id, {
    paymentLegSuffix: "",
  });

  // Promotions: record usage (idempotent) + dedicated discount ledger row
  try {
    const promoId = bookingData.promotion_id;
    const promoDiscount = Number(bookingData.promotion_discount_amount || 0);
    if (promoId && promoDiscount > 0) {
      await recordPromotionUsage(supabase, {
        promotionId: promoId,
        userId: bookingData.customer_id,
        bookingId: metadata.booking_id,
        discountAmount: promoDiscount,
      });

      // Finance ledger: record the discount as a negative revenue line so GMV vs net is
      // transparent in reports. Idempotent: only insert if no existing row for this booking.
      const { data: existingPromoEntry } = await supabase
        .from("finance_transactions")
        .select("id")
        .eq("booking_id", metadata.booking_id)
        .eq("transaction_type", "promotion_discount")
        .maybeSingle();
      if (!existingPromoEntry) {
        await supabase.from("finance_transactions").insert({
          booking_id: metadata.booking_id,
          provider_id: bookingData.provider_id || null,
          tenant_id: financeTenantId,
          transaction_type: "promotion_discount",
          amount: promoDiscount,
          currency: bookingPaystackCurrency,
          fees: 0,
          commission: 0,
          net: -promoDiscount,
          description: `Promotion discount applied to booking ${bookingData.booking_number}`,
          created_at: new Date().toISOString(),
        });
      }
    }
  } catch (promoError) {
    const msg = promoError instanceof Error ? promoError.message : String(promoError);
    if (!msg.toLowerCase().includes("duplicate") && !msg.toLowerCase().includes("unique")) {
      console.error("Error recording promotion usage:", promoError);
    }
  }

  // Membership & loyalty discount ledger parity (mirrors promotion_discount and the
  // custom-offer finalize path) so GMV vs net reconciles for every settlement path,
  // not only custom offers. Idempotent per (booking, transaction_type).
  try {
    const membershipDiscountAmount = Number(
      metadata?.membership_discount_amount ??
        (bookingData as { membership_discount_amount?: number }).membership_discount_amount ??
        0,
    );
    const loyaltyDiscountAmount = Number(
      metadata?.loyalty_discount_amount ??
        (bookingData as { loyalty_discount_amount?: number }).loyalty_discount_amount ??
        0,
    );

    const postContraRowOnce = async (
      transactionType: "membership_discount" | "loyalty_redemption",
      amount: number,
      description: string,
    ) => {
      if (!(amount > 0)) return;
      const { data: existing } = await supabase
        .from("finance_transactions")
        .select("id")
        .eq("booking_id", metadata.booking_id)
        .eq("transaction_type", transactionType)
        .maybeSingle();
      if (existing) return;
      await supabase.from("finance_transactions").insert({
        booking_id: metadata.booking_id,
        provider_id: bookingData.provider_id || null,
        tenant_id: financeTenantId,
        transaction_type: transactionType,
        amount,
        currency: bookingPaystackCurrency,
        fees: 0,
        commission: 0,
        net: -amount,
        description,
        created_at: new Date().toISOString(),
      });
    };

    await postContraRowOnce(
      "membership_discount",
      membershipDiscountAmount,
      `Membership discount applied to booking ${bookingData.booking_number}`,
    );
    // Standard-path parity with finalize-custom-offer: loyalty is posted as a
    // loyalty_redemption contra row (net negative); not added to total_amount.
    await postContraRowOnce(
      "loyalty_redemption",
      loyaltyDiscountAmount,
      `Loyalty redemption applied to booking ${bookingData.booking_number}`,
    );
  } catch (discountLedgerError) {
    const msg =
      discountLedgerError instanceof Error ? discountLedgerError.message : String(discountLedgerError);
    if (!msg.toLowerCase().includes("duplicate") && !msg.toLowerCase().includes("unique")) {
      console.error("Error recording membership/loyalty discount ledger rows:", discountLedgerError);
    }
  }

  try {
    await tryCreateCustomerRecurringFromPaystackChargeMetadata(
      supabase,
      metadata as Record<string, unknown> | undefined,
    );
  } catch (recurringErr) {
    console.error("[recurring] charge.success recurring hook:", recurringErr);
  }

  // Send OneSignal notifications
  try {
    const { sendTemplateNotification } = await import("@/lib/notifications/onesignal");
    const { insertNotification } = await import("@/lib/notifications/insert-notification");

    await sendTemplateNotification(
      "payment_successful",
      [bookingData.customer_id],
      {
        amount: String(amountInCurrency),
        booking_number: bookingData.booking_number || String(metadata.booking_id ?? ""),
        booking_id: String(metadata.booking_id ?? ""),
        payment_method: "card",
      },
      ["push"],
      { appType: "customer", tenantId: bookingData.tenant_id ?? null, skipInApp: true },
    );
    await insertNotification({
      user_id: bookingData.customer_id,
      type: "payment_received",
      title: "Payment Confirmed",
      message: `Your payment for booking ${bookingData.booking_number} has been confirmed.`,
      data: {
        type: "payment_success",
        booking_id: metadata.booking_id,
      },
      action_url: "/account-settings/bookings",
    });

    const { data: providerRow } = await supabase
      .from("providers")
      .select("user_id, receipt_auto_send")
      .eq("id", bookingData.provider_id)
      .single();

    const providerUserId = (providerRow as { user_id?: string } | null)?.user_id;
    const receiptAutoSend =
      (providerRow as { receipt_auto_send?: boolean | null } | null)?.receipt_auto_send !== false;
    if (providerUserId) {
      const { data: customerRow } = await supabase
        .from("users")
        .select("full_name")
        .eq("id", bookingData.customer_id)
        .maybeSingle();
      await sendTemplateNotification(
        "provider_payment_received",
        [providerUserId],
        {
          amount: String(amountInCurrency),
          booking_number: bookingData.booking_number || String(metadata.booking_id ?? ""),
          booking_id: String(metadata.booking_id ?? ""),
          customer_name: (customerRow as { full_name?: string } | null)?.full_name ?? "Customer",
          payment_method: "card",
        },
        ["push"],
        { appType: "provider", tenantId: bookingData.tenant_id ?? null, skipInApp: true },
      );
      await insertNotification({
        user_id: providerUserId,
        type: "payment_received",
        title: "New Booking Payment",
        message: `Payment received for booking ${bookingData.booking_number}.`,
        data: {
          type: "booking_payment",
          booking_id: metadata.booking_id,
        },
        action_url: `/provider/bookings/${metadata.booking_id}`,
      });
    }

    // Auto-email the customer their receipt when the provider has the
    // `receipt_auto_send` preference enabled (default on). The idempotency
    // guard at the top of this handler ensures this runs once per charge, so
    // customers are never emailed duplicate receipts on webhook retries.
    //
    // Skip deposit-only charges: the booking is only partially paid, so a
    // receipt for the full total would be premature/misleading. The receipt for
    // deposit bookings is sent from the pay-remaining handler once the balance
    // is settled (booking fully paid).
    if (receiptAutoSend && !stdIsDeposit && bookingData.customer_id && metadata.booking_id) {
      try {
        const { notifyReceiptSent } = await import("@/lib/notifications/notification-service");
        await notifyReceiptSent(
          String(metadata.booking_id),
          bookingTotal,
          new Date(),
          ["email"],
        );
      } catch (receiptError) {
        console.error("Error auto-sending booking receipt:", receiptError);
      }
    }
  } catch (notifError) {
    console.error("Error sending notifications:", notifError);
  }

  // Track Amplitude event
  try {
    const lastResortSuccess = await lastResortCurrencyFromTenantId(bookingData.tenant_id, {
      supabase,
      providerId: bookingData.provider_id,
    });
    await trackServer(
      EVENT_PAYMENT_SUCCESS,
      {
        portal: "client",
        booking_id: metadata.booking_id,
        amount: amountInCurrency,
        currency: metadata?.currency || bookingData.currency || lastResortSuccess,
        payment_method: metadata?.save_card ? "saved_card" : "new_card",
        payment_provider: paymentProvider,
        transaction_id: reference,
      },
      bookingData.customer_id,
      {
        insertId: `${reference}:payment_success`,
        revenue: amountInCurrency,
        revenueType: "booking",
        productId: String(metadata.booking_id),
        quantity: 1,
      },
    );
  } catch (amplitudeError) {
    console.error("[Amplitude] Failed to track payment success:", amplitudeError);
  }

  console.log(`Booking ${metadata.booking_id} payment confirmed (${reference})`);
}

// ─── charge.failed internals ─────────────────────────────────────────────────

async function handleProductOrderChargeFailed(data: PaystackChargeData, supabase: SupabaseClient) {
  const { reference, metadata, amount } = data;
  if (!reference || !metadata?.product_order_id) return;

  const amountInCurrency = convertFromSmallestUnit(amount || 0, paystackChargeCurrency(data));

  const productOrderId = String(metadata.product_order_id);

  const { data: order } = await (supabase.from("product_orders") as any)
    .select(
      "id, customer_id, provider_id, tenant_id, wallet_amount, gift_card_amount, currency, payment_status, status, order_number, order_source, payment_method, payment_attempt_note",
    )
    .eq("id", productOrderId)
    .maybeSingle();

  if (!order) return;
  const o = order as Record<string, unknown> & {
    id: string;
    customer_id: string;
    provider_id: string;
    tenant_id?: string | null;
    wallet_amount?: number | string | null;
    gift_card_amount?: number | string | null;
    currency?: string | null;
    payment_status?: string;
    status?: string;
    order_source?: string | null;
    payment_method?: string | null;
    payment_attempt_note?: string | null;
    order_number?: string | null;
  };

  const finishCancelledFailedOrder = async () => {
    const wallet = await creditWalletForProductOrderIfNeeded(
      supabase,
      o,
      "Wallet refund (card payment failed)",
      "product_order_payment_failed",
    );
    const giftVoid = await voidProductOrderGiftCardIfNeeded(supabase, o);
    const cards = await refundUnpaidProductOrderCardCharges(
      supabase,
      o,
      "Card refund (card payment failed)",
    );
    if (
      abandonedOrderMoneyStillDue({
        walletFailed: wallet.failed,
        giftVoid,
        cardFailed: cards.failed,
      })
    ) {
      await (supabase.from("product_orders") as any)
        .update({
          cancellation_reason: ABANDONED_ORDER_REFUND_STILL_DUE,
          updated_at: new Date().toISOString(),
        })
        .eq("id", o.id)
        .eq("payment_status", "failed");
    }
    await restockProductOrderLineItems(supabase, o.id);
  };

  if (o.payment_status !== "pending") {
    if (o.status === "cancelled" && o.payment_status === "failed") {
      await finishCancelledFailedOrder();
    }
    return;
  }

  const { isUnpaidOnlinePaystackHold } = await import("@beautonomi/utils");
  const failureMessage =
    String(data.message ?? data.gateway_response ?? "Card payment failed").trim() || "Card payment failed";
  const attemptNote = `${reference}: ${failureMessage}`;

  if (
    isUnpaidOnlinePaystackHold({
      order_source: o.order_source,
      payment_method: o.payment_method,
      payment_status: o.payment_status,
      status: o.status,
    })
  ) {
    const priorNote = String(o.payment_attempt_note ?? "").trim();
    if (priorNote.startsWith(`${reference}:`)) return;

    const { data: noted } = await (supabase.from("product_orders") as any)
      .update({
        payment_attempt_note: attemptNote,
        updated_at: new Date().toISOString(),
      })
      .eq("id", o.id)
      .eq("payment_status", "pending")
      .eq("status", "pending")
      .select("id");

    if ((noted?.length ?? 0) === 0) return;

    emitPaystackPaymentFailedSlack(data, { orderId: o.id });

    try {
      const { sendTemplateNotification } = await import("@/lib/notifications/onesignal");
      const { insertNotification } = await import("@/lib/notifications/insert-notification");
      await sendTemplateNotification(
        "product_order_payment_failed",
        [o.customer_id],
        {
          amount: String(amountInCurrency),
          order_number: String(o.order_number ?? o.id.slice(0, 8)),
          order_id: String(o.id),
          failure_reason: failureMessage,
        },
        ["push", "email"],
        { appType: "customer", tenantId: o.tenant_id ?? null, skipInApp: true },
      );
      await insertNotification({
        user_id: o.customer_id,
        type: "product_order_update",
        title: "Order Payment Failed",
        message: "Your card payment did not go through. You can still pay from My Orders.",
        data: {
          type: "product_order_update",
          product_order_id: o.id,
        },
        action_url: `/account-settings/orders/${o.id}`,
      });
    } catch (notifError) {
      console.error("Error sending product-order payment failed notification:", notifError);
    }
    return;
  }

  // Atomically claim failure only while still pending — avoids racing a late
  // verify/webhook that just marked the order paid.
  const { data: claimed } = await (supabase.from("product_orders") as any)
    .update({
      payment_status: "failed",
      status: "cancelled",
      cancelled_at: new Date().toISOString(),
      cancellation_reason: "Card payment failed",
      updated_at: new Date().toISOString(),
    })
    .eq("id", o.id)
    .eq("payment_status", "pending")
    .eq("status", "pending")
    .select("id");

  if ((claimed?.length ?? 0) === 0) {
    const { data: liveOrder } = await (supabase.from("product_orders") as any)
      .select("status, payment_status")
      .eq("id", o.id)
      .maybeSingle();
    const live = liveOrder as { status?: string | null; payment_status?: string | null } | null;
    if (live?.status === "cancelled" && live?.payment_status === "failed") {
      await finishCancelledFailedOrder();
    }
    return;
  }

  emitPaystackPaymentFailedSlack(data, { orderId: o.id });

  await finishCancelledFailedOrder();

  try {
    const { sendTemplateNotification } = await import("@/lib/notifications/onesignal");
    const { insertNotification } = await import("@/lib/notifications/insert-notification");
    await sendTemplateNotification(
      "product_order_payment_failed",
      [o.customer_id],
      {
        amount: String(amountInCurrency),
        order_number: String((o as { order_number?: string }).order_number ?? o.id.slice(0, 8)),
        order_id: String(o.id),
        failure_reason: "Card payment failed",
      },
      ["push", "email"],
      { appType: "customer", tenantId: o.tenant_id ?? null, skipInApp: true },
    );
    await insertNotification({
      user_id: o.customer_id,
      type: "product_order_update",
      title: "Order Payment Failed",
      message: "Your product order payment did not go through. Please try again.",
      data: {
        type: "product_order_update",
        product_order_id: o.id,
      },
      action_url: `/account-settings/orders/${o.id}`,
    });
  } catch (notifError) {
    console.error("Error sending product-order payment failed notification:", notifError);
  }
}

/**
 * Recurring subscription renewal failed at the card charge layer (charge.failed).
 * Complements invoice.payment_failed / invoice.update — some flows only emit charge.failed.
 * Sets provider_subscriptions to past_due (grace handled by cron), records payment_transactions metadata, notifies once.
 */
async function handleSubscriptionRenewalChargeFailed(
  data: PaystackChargeData,
  subscriptionCode: string,
  supabase: SupabaseClient,
) {
  const paymentProvider = resolveChargePaymentProvider(data);
  const { reference, amount, fees, message, gateway_response } = data;
  // Stable fallback (no random UUID) so duplicate charge.failed deliveries for
  // the same failing renewal dedupe. Bucket by day so a genuine failure in a
  // later billing cycle is still recorded.
  const paystackRef =
    reference ||
    `sub_renew_failed:${subscriptionCode}:${new Date().toISOString().slice(0, 10)}`;

  const { data: existingFailedTx } = await supabase
    .from("payment_transactions")
    .select("id")
    .eq("provider", paymentProvider)
    .eq("reference", paystackRef)
    .eq("status", "failed")
    .maybeSingle();
  if (existingFailedTx) {
    console.log(
      `Subscription renewal charge.failed already recorded for ref ${paystackRef}`,
    );
    return;
  }

  // Success-then-failed race: charge.success / invoice.update may have already
  // recognized this renewal under the same Paystack charge reference. Never
  // flip an active (paid) subscription to past_due after money was recognized.
  if (reference) {
    if (await renewalChargeAlreadySettled(supabase, reference, paymentProvider)) {
      console.log(
        `[charge.failed] Skipping subscription past_due — reference ${reference} already settled`,
      );
      return;
    }
  }

  const { data: subRow } = await supabase
    .from("provider_subscriptions")
    .select("provider_id, plan_id, status, billing_provider, subscription_plans:plan_id(name)")
    .eq("paystack_subscription_code", subscriptionCode)
    .maybeSingle();

  if (!subRow) {
    console.warn(
      `charge.failed: no provider_subscriptions row for subscription_code ${subscriptionCode}`,
    );
    return;
  }

  if (shouldIgnorePaystackEventForRow(subRow)) {
    console.log(
      `[charge.failed] skip past_due — ${subRow.billing_provider} is merchant for ${subscriptionCode}`,
    );
    return;
  }

  const prevStatus = (subRow as { status?: string }).status;
  if (prevStatus !== "active" && prevStatus !== "past_due") {
    console.log(
      `charge.failed: skip past_due handling for subscription ${subscriptionCode} (status=${prevStatus})`,
    );
    return;
  }

  const amountSmallest = amount ?? 0;
  const feesSmallest = fees ?? 0;
  const paystackCurrency = paystackChargeCurrency(data);
  const failureMeta = {
    source: "paystack_charge_failed",
    subscription_code: subscriptionCode,
    paystack_reference: reference ?? null,
    failure_reason: message || gateway_response || "paystack_charge_failed",
    failed_at: new Date().toISOString(),
    kind: "subscription_renewal",
  };

  if (prevStatus === "active") {
    const failedAt = new Date().toISOString();
    await supabase
      .from("provider_subscriptions")
      .update({
        status: "past_due",
        last_dunning_retry_at: failedAt,
        past_due_since: failedAt,
        updated_at: failedAt,
      })
      .eq("paystack_subscription_code", subscriptionCode)
      .eq("status", "active");
  }

  await supabase.from("payment_transactions").insert({
    booking_id: null,
    reference: paystackRef,
    amount: convertFromSmallestUnit(amountSmallest, paystackCurrency),
    fees: convertFromSmallestUnit(feesSmallest, paystackCurrency),
    net_amount: convertFromSmallestUnit(amountSmallest - feesSmallest, paystackCurrency),
    currency: paystackCurrency,
    status: "failed",
    provider: paymentProvider,
    transaction_type: "provider_subscription_payment",
    metadata: failureMeta,
    created_at: new Date().toISOString(),
  });

  if (prevStatus !== "active") {
    return;
  }

  try {
    const subData = subRow as {
      provider_id?: string;
      subscription_plans?: { name?: string } | null;
    };
    const { data: provider } = await supabase
      .from("providers")
      .select("user_id, business_name")
      .eq("id", subData.provider_id)
      .maybeSingle();
    if (provider) {
      const { sendTemplateNotification } = await import("@/lib/notifications/onesignal");
      await sendTemplateNotification(
        "subscription_payment_failed",
        [(provider as { user_id: string }).user_id],
        {
          business_name:
            (provider as { business_name?: string }).business_name || "Provider",
          plan_name: subData.subscription_plans?.name || "subscription",
          amount: `${convertFromSmallestUnit(amountSmallest, paystackCurrency)}`,
          app_url: process.env.NEXT_PUBLIC_APP_URL || "https://beautonomi.com",
          grace_days: "3",
          access_note: subscriptionPaymentFailedAccessNote(true),
        },
        ["push"],
        { appType: "provider" },
      );
    }
  } catch (notifErr) {
    console.warn(
      "Failed to send subscription_payment_failed (charge.failed):",
      notifErr,
    );
  }
}

export const PAYMENT_FAILED_REFUND_STILL_DUE = "Payment failed — refund still due";

export async function finishFailedBookingTender(
  supabase: SupabaseClient,
  metadata: { booking_id?: string; wallet_amount_applied?: number; currency?: string },
  bookingData: ChargeBookingRow,
): Promise<{ walletDone: boolean; giftDone: boolean }> {
  const lastResortFailed = await lastResortCurrencyFromTenantId(bookingData.tenant_id, {
    supabase,
    providerId: bookingData.provider_id,
  });
  const failedChargeWalletTenantId = await resolveTenantIdForFinanceLedger(supabase, {
    tenant_id: bookingData.tenant_id,
    provider_id: bookingData.provider_id,
  });
  const walletAmountApplied = Number(metadata?.wallet_amount_applied ?? 0);
  let walletDone = walletAmountApplied <= 0.009 || !bookingData.customer_id;
  if (walletAmountApplied > 0.009 && bookingData.customer_id) {
    try {
      const { data: failedWallet } = await supabase
        .from("user_wallets")
        .select("id")
        .eq("user_id", bookingData.customer_id)
        .maybeSingle();

      const { data: existingReversal } = (failedWallet as { id?: string } | null)?.id
        ? await supabase
            .from("wallet_transactions")
            .select("id")
            .eq("wallet_id", (failedWallet as { id: string }).id)
            .eq("reference_id", metadata.booking_id)
            .eq("reference_type", "booking_payment_failed")
            .maybeSingle()
        : { data: null };

      if (existingReversal) {
        await supabase.from("bookings").update({ wallet_amount: 0 }).eq("id", metadata.booking_id);
        walletDone = true;
      } else {
        const { error: reversalErr } = await supabase.rpc("wallet_credit_admin", {
          p_user_id: bookingData.customer_id,
          p_amount: walletAmountApplied,
          p_currency: metadata?.currency || lastResortFailed,
          p_description: `Wallet refund (payment failed) for booking ${bookingData.booking_number}`,
          p_reference_id: metadata.booking_id,
          p_reference_type: "booking_payment_failed",
          p_tenant_id: failedChargeWalletTenantId,
          p_idempotency_key: `booking_payment_failed:${metadata.booking_id}`,
        });
        if (reversalErr) {
          console.error("Failed to refund wallet on charge.failed:", reversalErr);
        } else {
          walletDone = true;
          await supabase.from("bookings").update({ wallet_amount: 0 }).eq("id", metadata.booking_id);
        }
      }
    } catch (walletErr) {
      console.error("Failed to refund wallet on charge.failed:", walletErr);
    }
  }

  let giftDone = false;
  const giftHeld = Number(bookingData.gift_card_amount ?? 0);
  try {
    const { data: voided, error: giftErr } = await supabase.rpc("void_gift_card_redemption", {
      p_booking_id: metadata.booking_id,
    });
    const giftOutcome = giftErr ? "unknown" : bookingGiftVoidOutcome(voided);
    if (giftErr) {
      console.error("Error voiding gift card redemption:", giftErr);
    } else if (giftOutcome === "restored") {
      giftDone = true;
      if (giftHeld > 0.009) {
        await supabase
          .from("bookings")
          .update({ gift_card_amount: 0, gift_card_id: null })
          .eq("id", metadata.booking_id);
      }
    } else if (giftOutcome === "spent" && giftHeld > 0.009 && bookingData.customer_id) {
      const { error: giftCreditErr } = await supabase.rpc("wallet_credit_admin", {
        p_user_id: bookingData.customer_id,
        p_amount: giftHeld,
        p_currency: metadata?.currency || bookingData.currency || lastResortFailed,
        p_description: `Gift card value for failed payment ${bookingData.booking_number || metadata.booking_id}`,
        p_reference_id: metadata.booking_id,
        p_reference_type: "booking_payment_failed",
        p_tenant_id: failedChargeWalletTenantId,
        p_idempotency_key: `booking_payment_failed_gift:${metadata.booking_id}`,
      });
      giftDone = !giftCreditErr;
      if (giftCreditErr) {
        console.error("Failed to return a captured gift card on charge.failed:", giftCreditErr);
      } else {
        await supabase
          .from("bookings")
          .update({ gift_card_amount: 0, gift_card_id: null })
          .eq("id", metadata.booking_id);
      }
    } else if (giftOutcome === "spent") {
      giftDone = true;
    }
  } catch (gcError) {
    console.error("Error voiding gift card redemption:", gcError);
  }

  if (bookingData.customer_id) {
    try {
      const bookingId =
        typeof metadata.booking_id === "string" ? metadata.booking_id : String(bookingData.id);
      const { finishCancellationLoyalty, markLoyaltyStillDue } = await import(
        "@/lib/bookings/settle-booking-cancellation"
      );
      const loyalty = await finishCancellationLoyalty(
        supabase,
        {
          id: bookingId,
          customer_id: bookingData.customer_id as string,
          booking_number: (bookingData.booking_number as string | null | undefined) ?? null,
        },
        "customer",
        "payment_failed",
      );
      await markLoyaltyStillDue(supabase, bookingId, loyalty.stillDue);
    } catch (loyaltyErr) {
      console.error("Failed to restore loyalty on charge.failed:", loyaltyErr);
    }
  }

  try {
    await supabase
      .from("booking_payments")
      .delete()
      .eq("booking_id", metadata.booking_id)
      .in("payment_provider_id", [
        `wallet_booking:${metadata.booking_id}`,
        `gift_card_booking:${metadata.booking_id}`,
      ]);
  } catch (paymentCleanupError) {
    console.error("Error cleaning synthetic booking payments after charge.failed:", paymentCleanupError);
  }
  return { walletDone, giftDone };
}

async function rememberFailedChargeTender(
  supabase: SupabaseClient,
  bookingId: string,
  done: boolean,
): Promise<void> {
  try {
    const { error } = await supabase
      .from("bookings")
      .update({
        cancellation_reason: done ? "Payment failed" : PAYMENT_FAILED_REFUND_STILL_DUE,
      })
      .eq("id", bookingId)
      .in("cancellation_reason", ["Payment failed", PAYMENT_FAILED_REFUND_STILL_DUE]);
    if (error) console.error("[charge.failed] could not mark the refund", bookingId, error);
  } catch (err) {
    console.error("[charge.failed] could not mark the refund", bookingId, err);
  }
}

export async function processFailedPayment(data: PaystackChargeData, supabase: SupabaseClient) {
  const paymentProvider = resolveChargePaymentProvider(data);
  const { reference, message, gateway_response } = data;
  const metadata = normalizePaystackMetadata(data.metadata);
  await fillMetadataFromCheckoutRow(supabase, reference, metadata);
  if (reference && !metadata.booking_id && !metadata.bookingId) {
    const { enrichBookingMetadataFromReference } = await import(
      "@/lib/bookings/enrich-booking-metadata-from-reference"
    );
    await enrichBookingMetadataFromReference(supabase, String(reference), metadata);
  }
  if (reference && !metadata.wallet_topup_id) {
    const { enrichWalletTopupMetadataFromReference } = await import(
      "@/lib/wallet/enrich-wallet-topup-metadata-from-reference"
    );
    await enrichWalletTopupMetadataFromReference(supabase, String(reference), metadata);
  }
  data.metadata = metadata as PaystackChargeData["metadata"];

  if (!reference || !metadata?.booking_id) {
    if (metadata?.product_order_id) {
      await handleProductOrderChargeFailed(data, supabase);
      return;
    }
    const subscriptionCode = extractPaystackSubscriptionCodeFromCharge(data);
    if (subscriptionCode) {
      emitPaystackPaymentFailedSlack(data);
      await handleSubscriptionRenewalChargeFailed(data, subscriptionCode, supabase);
      return;
    }
    if (metadata?.custom_offer_id) {
      emitPaystackPaymentFailedSlack(data);
      await handleCustomOfferFailed({ reference, metadata, message, gateway_response }, supabase);
      return;
    }
    if (metadata?.wallet_topup_id) {
      emitPaystackPaymentFailedSlack(data);
      await handleWalletTopupFailed({ reference, metadata, message, gateway_response }, supabase);
      return;
    }
    if (metadata?.gift_card_order_id) {
      const claimedGiftCard = await handleGiftCardOrderFailed({ reference, metadata, message }, supabase);
      if (claimedGiftCard) {
        emitPaystackPaymentFailedSlack(data, { orderId: String(metadata.gift_card_order_id) });
      }
      return;
    }
    if (metadata?.membership_order_id) {
      emitPaystackPaymentFailedSlack(data, { orderId: String(metadata.membership_order_id) });
      await handleMembershipOrderFailed({ reference, metadata, message }, supabase);
      return;
    }
    if (metadata?.provider_subscription_order_id) {
      emitPaystackPaymentFailedSlack(data, { orderId: String(metadata.provider_subscription_order_id) });
      await handleProviderSubscriptionOrderFailed({ reference, metadata, message }, supabase);
      return;
    }
    if (metadata?.ads_budget_order_id) {
      // Covers the success-then-failed race (a prior charge.success funded the
      // campaign, then a later charge.failed/reversal arrives): stop serving and
      // back out the revenue. For a never-paid order this just marks it failed.
      emitPaystackPaymentFailedSlack(data, { orderId: String(metadata.ads_budget_order_id) });
      await reverseAdsBudgetOrderPayment({
        supabase,
        orderId: String(metadata.ads_budget_order_id),
        finalOrderStatus: "failed",
        reason: gateway_response || message || "charge_failed",
        reference,
      });
      return;
    }
    if (
      reference &&
      (metadata?.kind === "subscription_renewal" ||
        metadata?.dunning_retry === true ||
        metadata?.dunning_retry === "true")
    ) {
      if (await renewalChargeAlreadySettled(supabase, String(reference), paymentProvider)) {
        return;
      }
      {
        const { markOnlinePaymentCheckoutStatus } = await import(
          "@/lib/payments/online-payment-checkouts"
        );
        await markOnlinePaymentCheckoutStatus(String(reference), "failed");
        const providerId =
          typeof metadata.provider_id === "string" ? metadata.provider_id : null;
        if (providerId) {
          const failedAt = new Date().toISOString();
          const failedOwners = paymentProvider === "flutterwave" ? ["flutterwave"] : paymentProvider === "stripe" ? ["stripe"] : ["paystack", "manual"];
          await supabase
            .from("provider_subscriptions")
            .update({
              status: "past_due",
              last_dunning_retry_at: failedAt,
              past_due_since: failedAt,
              updated_at: failedAt,
            })
            .eq("provider_id", providerId)
            .in("billing_provider", failedOwners)
            .eq("status", "active")
            .lte("expires_at", failedAt);
        }
      }
      return;
    }
    console.error("Missing reference or booking_id in payment data");
    return;
  }

  // Additional charge failure flow
  if (metadata?.additional_charge_id) {
    emitPaystackPaymentFailedSlack(data, {
      bookingId: typeof metadata.booking_id === "string" ? metadata.booking_id : null,
    });
    await handleAdditionalChargeFailed(
      { reference, metadata, message, gateway_response, paymentProvider },
      supabase,
    );
    return;
  }

  // A guest's failed share must never fail or cancel the organizer's lead booking;
  // the participant stays `pending` and can retry from the invite link.
  if (metadata?.payment_type === "group_participant_share" || metadata?.payment_type === "group_participant") {
    console.warn(
      `[charge.failed] group participant share failed for booking ${String(metadata.booking_id ?? "")} participant ${String(
        metadata.group_participant_id ?? metadata.booking_participant_id ?? "",
      )} ref ${reference}`,
    );
    emitPaystackPaymentFailedSlack(data, {
      bookingId: typeof metadata.booking_id === "string" ? metadata.booking_id : null,
    });
    return;
  }

  if (metadata?.payment_type === "booking_remaining") {
    const { data: booking } = await supabase
      .from("bookings")
      .select("id, customer_id, provider_id, tenant_id, booking_number, payment_status, currency")
      .eq("id", metadata.booking_id)
      .maybeSingle();
    if (!booking) {
      console.error("Booking not found for booking_remaining charge.failed:", metadata.booking_id);
      return;
    }
    const walletApplied = Number(metadata.wallet_amount_applied ?? 0);
    const giftApplied = Number(metadata.gift_card_amount_applied ?? 0);
    const remainingCustomerId = (booking as { customer_id?: string | null }).customer_id;
    if ((walletApplied > 0.009 || giftApplied > 0.009) && remainingCustomerId) {
      const { rollbackCollectibleSplitLeg } = await import(
        "@/lib/bookings/rollback-collectible-split-leg"
      );
      await rollbackCollectibleSplitLeg(supabase, {
        bookingId: String(metadata.booking_id),
        customerId: remainingCustomerId,
        currency: String(metadata.currency || (booking as { currency?: string }).currency || "ZAR"),
        tenantId: (booking as { tenant_id?: string | null }).tenant_id ?? null,
        providerId: String((booking as { provider_id?: string | null }).provider_id ?? ""),
        walletAmountToReverse: walletApplied,
        giftCardAmountToReverse: giftApplied,
        paymentLegSuffix: `:remaining:${reference}`,
        idempotencyKey: `pay_remaining_rollback:${reference}`,
      });
    }
    const currentStatus = (booking as { payment_status?: string }).payment_status;
    const nextPaymentStatus =
      currentStatus === "refunded" || currentStatus === "partially_refunded"
        ? currentStatus
        : currentStatus === "pending"
          ? "pending"
          : "partially_paid";
    await supabase
      .from("bookings")
      .update({
        payment_status: nextPaymentStatus,
        updated_at: new Date().toISOString(),
      })
      .eq("id", metadata.booking_id);

    try {
      const { sendToUser } = await import("@/lib/notifications/onesignal");
      const { insertNotification } = await import("@/lib/notifications/insert-notification");
      const bookingData = booking as { customer_id?: string; booking_number?: string; id?: string };
      if (bookingData.customer_id) {
        await sendToUser(
          bookingData.customer_id,
          {
            title: "Balance Payment Failed",
            message: `Your remaining balance payment for booking ${bookingData.booking_number ?? ""} failed. Please retry.`,
            data: { type: "booking_update", booking_id: bookingData.id },
            url: bookingData.id ? `/bookings/${bookingData.id}` : "/bookings",
          },
          ["push"],
          { appType: "customer" },
        );
        await insertNotification({
          user_id: bookingData.customer_id,
          type: "booking_update",
          title: "Balance Payment Failed",
          message: "Your remaining balance payment failed. Tap to retry.",
          data: { booking_id: bookingData.id },
          action_url: bookingData.id ? `/bookings/${bookingData.id}` : "/bookings",
        });
      }
    } catch (notifError) {
      console.error("Error sending booking_remaining failure notification:", notifError);
    }
    emitPaystackPaymentFailedSlack(data, {
      bookingId: typeof metadata.booking_id === "string" ? metadata.booking_id : null,
    });
    return;
  }

/**
 * A failed card charge cancels the visit. Return its prepaid session once.
 * When the original visit still holds that same session, the replacement only drops its copy.
 */
async function returnPackageSessionAfterFailedBookingCharge(
  supabase: SupabaseClient,
  booking: {
    id?: string | null;
    customer_id?: string | null;
    customer_package_entitlement_id?: string | null;
    rescheduled_from_booking_id?: string | null;
  },
): Promise<void> {
  const bookingId = booking.id ? String(booking.id) : "";
  const customerId = booking.customer_id ? String(booking.customer_id) : "";
  const entitlementId = booking.customer_package_entitlement_id
    ? String(booking.customer_package_entitlement_id)
    : "";
  if (!bookingId || !customerId || !entitlementId) return;

  if (booking.rescheduled_from_booking_id) {
    const { data: original } = await supabase
      .from("bookings")
      .select("customer_package_entitlement_id")
      .eq("id", String(booking.rescheduled_from_booking_id))
      .maybeSingle();
    const originalEntitlement = (original as { customer_package_entitlement_id?: string | null } | null)
      ?.customer_package_entitlement_id;
    if (originalEntitlement && String(originalEntitlement) === entitlementId) {
      await supabase
        .from("bookings")
        .update({ customer_package_entitlement_id: null })
        .eq("id", bookingId)
        .eq("customer_package_entitlement_id", entitlementId);
      return;
    }
  }

  const { data: claimed, error: claimError } = await supabase
    .from("bookings")
    .update({ customer_package_entitlement_id: null })
    .eq("id", bookingId)
    .eq("customer_package_entitlement_id", entitlementId)
    .select("id");
  if (claimError || !claimed?.length) return;

  const { data: restored, error } = await supabase.rpc("restore_customer_package_entitlement", {
    p_entitlement_id: entitlementId,
    p_customer_id: customerId,
  });
  if (error || restored !== true) {
    console.error(
      "[charge.failed] package session restore failed",
      bookingId,
      error ?? "package session was not returned",
    );
    await supabase
      .from("bookings")
      .update({ customer_package_entitlement_id: entitlementId })
      .eq("id", bookingId)
      .is("customer_package_entitlement_id", null);
  }
}


  // ── Standard booking failure ──────────────────────────────────────────────
  // Unpaid hosted checkout stays open (same idea as product-order online holds).
  // Only legacy rows already cancelled as "Payment failed" still reverse tender.

  const { data: booking } = await supabase
    .from("bookings")
    .select(
      "id, customer_id, booking_number, tenant_id, provider_id, customer_package_entitlement_id, rescheduled_from_booking_id, gift_card_amount, currency, status, payment_status",
    )
    .eq("id", metadata.booking_id)
    .single();

  if (!booking) {
    console.error("Booking not found:", metadata.booking_id);
    return;
  }

  const bookingData = booking as ChargeBookingRow & {
    status?: string | null;
    payment_status?: string | null;
  };

  const { data: successTxForRef } = await supabase
    .from("payment_transactions")
    .select("id")
    .eq("reference", reference)
    .eq("status", "success")
    .maybeSingle();
  if (successTxForRef) {
    console.log(
      `[charge.failed] Skipping booking failure — reference ${reference} already succeeded`,
    );
    return;
  }

  if (bookingData.payment_status === "pending") {
    const gatewayHint = String(gateway_response ?? "")
      .trim()
      .toLowerCase();
    const messageHint = String(message ?? "")
      .trim()
      .toLowerCase();
    const isCustomerCancel =
      gatewayHint === "cancelled" ||
      gatewayHint === "canceled" ||
      messageHint === "cancelled" ||
      messageHint === "canceled";
    const isAbandonOrReverse =
      gatewayHint === "abandoned" ||
      gatewayHint === "reversed" ||
      messageHint === "abandoned" ||
      messageHint === "reversed";
    // Card declines and charge.failed — not cancel-page or abandoned checkout.
    const isRealDecline =
      !isCustomerCancel &&
      !isAbandonOrReverse &&
      (gatewayHint === "failed" ||
        messageHint === "failed" ||
        gatewayHint.includes("declin") ||
        messageHint.includes("declin") ||
        gatewayHint.includes("insufficient") ||
        messageHint.includes("insufficient") ||
        gatewayHint.includes("do not honour") ||
        gatewayHint.includes("do not honor") ||
        Boolean(gatewayHint || messageHint));

    if (isRealDecline) {
      const { claimOnlinePaymentCheckoutFailed } = await import(
        "@/lib/payments/online-payment-checkouts"
      );
      const firstFailure = await claimOnlinePaymentCheckoutFailed(String(reference));
      if (firstFailure) {
        emitPaystackPaymentFailedSlack(data, {
          bookingId: typeof metadata.booking_id === "string" ? metadata.booking_id : null,
        });
        try {
          const { sendToUser } = await import("@/lib/notifications/onesignal");
          await sendToUser(
            bookingData.customer_id,
            {
              title: "Payment Failed",
              message: `Your payment for booking ${bookingData.booking_number} could not be processed. Please try again.`,
              data: {
                type: "payment_failed",
                booking_id: metadata.booking_id,
              },
              url: `/bookings/${metadata.booking_id}`,
            },
            ["push"],
            { appType: "customer" },
          );
        } catch (notifError) {
          console.error("Error sending notification:", notifError);
        }
        try {
          const lastResortFailed = await lastResortCurrencyFromTenantId(bookingData.tenant_id, {
            supabase,
            providerId: bookingData.provider_id,
          });
          const amt = Number(metadata?.amount_to_collect || 0);
          await trackServer(
            EVENT_PAYMENT_FAILED,
            {
              portal: "client",
              booking_id: metadata.booking_id,
              amount: amt,
              currency: metadata?.currency || lastResortFailed,
              payment_method: metadata?.save_card ? "saved_card" : "new_card",
              payment_provider: paymentProvider,
              error_code: message || gateway_response || "unknown",
            },
            bookingData.customer_id,
          );
        } catch (amplitudeError) {
          console.error("[Amplitude] Failed to track payment failed:", amplitudeError);
        }
      }
    }

    console.log(
      `[charge.failed] Leaving booking ${metadata.booking_id} open after unpaid checkout failure (${reference})`,
    );
    return;
  }

  if (bookingData.status === "cancelled" && bookingData.payment_status === "failed") {
    const { restoreBookingRetailStock } = await import("@/lib/bookings/deduct-booking-retail-stock");
    await restoreBookingRetailStock(supabase, String(metadata.booking_id));
    await returnPackageSessionAfterFailedBookingCharge(supabase, bookingData);
    const tender = await finishFailedBookingTender(supabase, metadata, bookingData);
    await rememberFailedChargeTender(
      supabase,
      String(metadata.booking_id),
      tender.walletDone && tender.giftDone,
    );
    console.log(
      `[charge.failed] Finished tender reversal for legacy cancelled booking ${metadata.booking_id}`,
    );
    return;
  }

  console.log(
    `[charge.failed] Skipping booking failure — booking ${metadata.booking_id} no longer pending payment`,
  );
}

// ─── Custom Offer ────────────────────────────────────────────────────────────

/**
 * Thin wrapper around `finalizeCustomOfferPayment`.
 *
 * The actual finalize logic (booking creation, ledger entries, gift-card capture,
 * loyalty redemption, conversation messaging, push notifications) lives in
 * `@/lib/custom-offers/finalize-custom-offer-payment` so the same code path is
 * shared by the Paystack webhook, the `transaction/verify` short-circuit, and
 * the zero-Paystack path in `POST /api/me/custom-offers/:id/pay` (when
 * wallet + gift card cover the entire collectable).
 */
async function handleCustomOfferSuccess(
  payload: {
    reference: string;
    metadata: any;
    amount?: number;
    fees?: number;
    currency?: string;
    customer?: any;
    authorization?: any;
    paymentProvider?: "paystack" | "stripe" | "flutterwave";
  },
  _supabase: SupabaseClient,
) {
  const offerId = payload.metadata?.custom_offer_id as string | undefined;
  if (!offerId || !payload.reference) return;

  const adminSupabase = getSupabaseAdmin();
  const result = await finalizeCustomOfferPaymentFromPaystackEvent(adminSupabase, {
    reference: payload.reference,
    metadata: {
      ...(payload.metadata ?? {}),
      ...(payload.paymentProvider ? { payment_provider: payload.paymentProvider } : {}),
    },
    amount: payload.amount,
    fees: payload.fees,
    currency: paystackChargeCurrency(payload),
    customer: payload.customer,
  });

  if (!result.ok) {
    console.warn("[handleCustomOfferSuccess] finalize did not succeed", {
      offerId,
      reference: payload.reference,
      reason: result.reason,
    });
    const reason = result.reason ?? "failed";
    const shouldAutoRefund =
      reason.startsWith("unexpected_status:") ||
      reason === "withdrawn" ||
      reason === "expired";
    if (shouldAutoRefund && payload.reference) {
      try {
        const { autoRefundStaleCustomOfferPayment } = await import(
          "@/lib/custom-offers/auto-refund-stale-custom-offer-payment"
        );
        const tenantId =
          (payload.metadata?.tenant_id as string | undefined) ??
          (payload.metadata?.tenantId as string | undefined) ??
          null;
        await autoRefundStaleCustomOfferPayment(adminSupabase, {
          offerId,
          reference: payload.reference,
          amountMinor: typeof payload.amount === "number" ? payload.amount : null,
          currency: paystackChargeCurrency(payload),
          offerStatus: reason.replace(/^unexpected_status:/, ""),
          finalizeReason: reason,
          tenantId,
        });
      } catch (refundErr) {
        console.error("[handleCustomOfferSuccess] stale payment auto-refund failed:", refundErr);
      }
    }
    // Customer was charged but finalize failed — alert ops when auto-refund did not apply.
    if (!shouldAutoRefund) {
      try {
        const { slackNotifyProductOrderPaymentNotRecorded } = await import(
          "@/lib/integrations/slack/ops-triggers"
        );
        slackNotifyProductOrderPaymentNotRecorded({
          productOrderId: offerId,
          reference: payload.reference,
          source: `custom_offer_finalize_${reason}`,
          amountMajor:
            typeof payload.amount === "number"
              ? convertFromSmallestUnit(payload.amount, paystackChargeCurrency(payload))
              : null,
        });
      } catch (alertErr) {
        console.error("[handleCustomOfferSuccess] ops alert failed:", alertErr);
      }
    }
  }

  // §custom-offer-save-card 2026-05: mirror the booking-success path — when
  // the customer opted into card saving for the new-card (hosted) checkout
  // flow, tokenize the returned authorization so the card shows up in their
  // saved payment methods on the next checkout. Safe to run regardless of
  // finalize outcome: the user was charged, and the card is reusable.
  const metadata = payload.metadata ?? {};
  const authorization = payload.authorization ?? null;
  const customer = payload.customer ?? null;
  const saveCardRequested =
    metadata?.save_card === true ||
    metadata?.save_card === "true" ||
    String(metadata?.save_card ?? "").toLowerCase() === "true";
  if (
    saveCardRequested &&
    authorization?.authorization_code &&
    authorization?.reusable &&
    customer?.email &&
    metadata?.customer_id
  ) {
    try {
      await savePaystackAuthorization({
        userId: String(metadata.customer_id),
        email: customer.email,
        authorizationCode: authorization.authorization_code,
        lastFour: authorization.last4,
        expiryMonth: parseInt(authorization.exp_month || "0"),
        expiryYear: parseInt(authorization.exp_year || "0"),
        cardBrand: authorization.brand || authorization.card_type || "unknown",
        isDefault:
          metadata?.set_as_default === true ||
          metadata?.set_as_default === "true" ||
          String(metadata?.set_as_default ?? "").toLowerCase() === "true",
        supabase: adminSupabase,
      });
    } catch (saveError) {
      console.error("[handleCustomOfferSuccess] saving payment method failed:", saveError);
    }
  }
}

async function handleCustomOfferFailed(
  payload: { reference: string; metadata: any; message?: string; gateway_response?: string },
  supabase: SupabaseClient,
) {
  const offerId = payload.metadata.custom_offer_id as string;
  if (!offerId) return;

  const admin = getSupabaseAdmin();
  const { data: claimedOffer } = await admin
    .from("custom_offers")
    .update({
      status: "pending",
      payment_url: null,
      payment_reference: null,
      updated_at: new Date().toISOString(),
    })
    .eq("id", offerId)
    .eq("status", "payment_pending")
    .is("booking_id", null)
    .select("id");

  if ((claimedOffer?.length ?? 0) === 0) {
    console.log(
      `[charge.failed] Skipping custom offer failure — offer ${offerId} no longer payment_pending`,
    );
    return;
  }

  await patchCustomOfferMessageAttachments(admin, offerId, { status: "pending" });

  try {
    const { data: offerRow } = await admin
      .from("custom_offers")
      .select("id, provider_id, currency, request:custom_requests(customer_id)")
      .eq("id", offerId)
      .maybeSingle();
    const offer = offerRow as {
      provider_id?: string | null;
      currency?: string | null;
      request?: { customer_id?: string | null } | null;
    } | null;
    const customerId = offer?.request?.customer_id;
    if (!customerId) return;

    const walletAmountApplied = Number(payload.metadata?.wallet_amount_applied ?? 0);
    if (walletAmountApplied > 0) {
      try {
        const { creditWalletForCustomOfferAbandon } = await import(
          "@/lib/custom-offers/credit-wallet-for-offer-abandon"
        );
        await creditWalletForCustomOfferAbandon(admin, offerId, customerId, offer?.provider_id ?? null, {
          reason: "failed",
        });
      } catch (walletErr) {
        console.error("[charge.failed] custom offer wallet return failed", offerId, walletErr);
        const { rememberCustomOfferWalletStillDue } = await import(
          "@/lib/custom-offers/credit-wallet-for-offer-abandon"
        );
        await rememberCustomOfferWalletStillDue(admin, offerId);
      }
    }

    const { sendToUser } = await import("@/lib/notifications/onesignal");
    const { insertNotification } = await import("@/lib/notifications/insert-notification");
    await sendToUser(
      customerId,
      {
        title: "Payment Failed",
        message: "Your custom offer payment did not go through. Please try again.",
        data: { type: "custom_offer", custom_offer_id: offerId },
        url: "/account-settings/custom-requests",
      },
      ["push"],
      { appType: "customer" },
    );
    await insertNotification({
      user_id: customerId,
      type: "custom_offer",
      title: "Payment Failed",
      message: "Your custom offer payment failed. Tap to try again.",
      data: { custom_offer_id: offerId },
      action_url: "/account-settings/custom-requests",
    });
  } catch (notifErr) {
    console.error("Error notifying customer for custom offer payment failure:", notifErr);
  }
}

// ─── Wallet Top-up ───────────────────────────────────────────────────────────

async function handleWalletTopupFailed(
  payload: { reference: string; metadata: any; message?: string; gateway_response?: string },
  supabase: SupabaseClient,
) {
  const topupId = payload.metadata.wallet_topup_id as string;
  if (!topupId) return;

  const { data: claimedTopup } = await supabase
    .from("wallet_topups")
    .update({
      status: "failed",
      failed_at: new Date().toISOString(),
      failure_reason: payload.message || payload.gateway_response || "Payment failed",
      paystack_reference: payload.reference,
      updated_at: new Date().toISOString(),
    })
    .eq("id", topupId)
    .eq("status", "pending")
    .select("id");

  if ((claimedTopup?.length ?? 0) === 0) {
    console.log(
      `[charge.failed] Skipping wallet top-up failure — topup ${topupId} no longer pending`,
    );
  }
}

// ─── Gift Card Order ─────────────────────────────────────────────────────────

async function handleGiftCardOrderSuccess(
  payload: {
    reference: string;
    metadata: any;
    amount: any;
    fees?: any;
    currency?: string;
    paymentProvider?: "paystack" | "stripe" | "flutterwave";
  },
  supabase: SupabaseClient,
) {
  const paymentProvider = payload.paymentProvider ?? "paystack";
  const { reference, metadata, amount: _amount, fees: _fees } = payload;
  const orderId = metadata.gift_card_order_id as string;

  const { data: order } = await supabase.from("gift_card_orders")
    .select("*")
    .eq("id", orderId)
    .single();
  if (!order) return;

  type GiftOrderRow = {
    status?: string;
    gift_card_id?: string;
    currency?: string;
    amount?: number;
    quantity?: number;
    total_amount?: number;
    purchaser_user_id?: string;
    recipient_email?: string;
    provider_id?: string | null;
    tenant_id?: string | null;
    metadata?: {
      attribution?: Record<string, unknown>;
      template_id?: string;
      template_name?: string;
      template_image_url?: string;
    } | null;
  };
  const orderData = order as GiftOrderRow;

  let cardTenantId: string | null = orderData.tenant_id ?? null;
  if (!cardTenantId && orderData.provider_id) {
    const { data: prov } = await supabase
      .from("providers")
      .select("tenant_id")
      .eq("id", orderData.provider_id)
      .maybeSingle();
    cardTenantId = (prov as { tenant_id?: string } | null)?.tenant_id ?? null;
  }

  const giftOrderFinanceTenantId = await resolveTenantIdForFinanceLedger(supabase, {
    tenant_id: cardTenantId,
    provider_id: orderData.provider_id ?? null,
  });

  const currency =
    orderData.currency || (await lastResortCurrencyFromTenantId(giftOrderFinanceTenantId));
  const value = Number(orderData.amount || 0);
  const quantity = Number(orderData.quantity || metadata.quantity || 1);
  const totalAmount = Number(orderData.total_amount || multiplyMoney(value, quantity, currency));
  const paystackCurrency = paystackChargeCurrency(payload, orderData.currency);
  const feesMajor = convertFromSmallestUnit(_fees || 0, paystackCurrency);

  if (orderData.status === "paid" && orderData.gift_card_id) {
    await ensureGiftCardSaleLedger(supabase, {
      orderId,
      quantity,
      totalAmount,
      feesMajor,
      providerId: orderData.provider_id ?? null,
      tenantId: giftOrderFinanceTenantId,
      currency,
    });
    return;
  }

  // §Gift-purchase (audit 2026-06): validate that Paystack actually charged the
  // order total before issuing cards. Issuing full value on an underpayment would
  // hand out more gift-card liability than was collected.
  const paidAmount = convertFromSmallestUnit(Number(_amount) || 0, paystackCurrency);
  if (paidAmount > 0 && paidAmount + 0.01 < totalAmount) {
    console.error(
      `[gift_card_order] CRITICAL: paid amount ${paidAmount} is less than order total ${totalAmount} for order ${orderId} — not issuing cards.`,
    );
    await supabase
      .from("gift_card_orders")
      .update({
        status: "failed",
        updated_at: new Date().toISOString(),
        metadata: { ...(orderData.metadata ?? {}), underpayment: { paid: paidAmount, expected: totalAmount } },
      })
      .eq("id", orderId)
      .neq("status", "paid");
    return;
  }

  // §Gift-purchase (audit 2026-06): ATOMIC idempotency claim. The webhook and the
  // client verify endpoint both call this handler, so a concurrent pair could
  // both pass the status read above and issue DUPLICATE cards for one payment.
  // payment_transactions has UNIQUE(provider, reference); inserting it FIRST means
  // only one caller wins the claim and proceeds to issue. The loser exits cleanly.
  const { error: claimError } = await supabase.from("payment_transactions").insert({
    booking_id: null,
    reference,
    amount: totalAmount,
    fees: convertFromSmallestUnit(_fees || 0, paystackCurrency),
    net_amount: totalAmount,
    currency: paystackCurrency,
    status: "success",
    provider: paymentProvider,
    transaction_type: "charge",
    metadata: {
      kind: "gift_card_order",
      gift_card_order_id: orderId,
      quantity,
    },
    created_at: new Date().toISOString(),
  });
  if (claimError) {
    if ((claimError as { code?: string }).code === "23505") {
      console.log(
        `[gift_card_order] reference ${reference} already claimed — skipping duplicate issuance.`,
      );
      await completeClaimedGiftCardOrder(supabase, {
        orderId,
        reference,
        paymentProvider,
        quantity,
        totalAmount,
        feesMajor,
        providerId: orderData.provider_id ?? null,
        tenantId: giftOrderFinanceTenantId,
        currency,
        orderMetadata: (orderData.metadata as Record<string, unknown> | null) ?? null,
      });
      return;
    }
    throw new Error(`Failed to claim gift card order ${orderId}: ${claimError.message}`);
  }
  const attribution =
    metadata?.attribution && typeof metadata.attribution === "object"
      ? metadata.attribution
      : orderData.metadata?.attribution && typeof orderData.metadata.attribution === "object"
        ? orderData.metadata.attribution
        : undefined;
  const templateMetadata = {
    template_id:
      typeof metadata?.template_id === "string"
        ? metadata.template_id
        : typeof orderData.metadata?.template_id === "string"
          ? orderData.metadata.template_id
          : undefined,
    template_name:
      typeof metadata?.template_name === "string"
        ? metadata.template_name
        : typeof orderData.metadata?.template_name === "string"
          ? orderData.metadata.template_name
          : undefined,
    template_image_url:
      typeof metadata?.template_image_url === "string"
        ? metadata.template_image_url
        : typeof orderData.metadata?.template_image_url === "string"
          ? orderData.metadata.template_image_url
          : undefined,
  };

  const giftCardIds: string[] = [];
  const giftCardCodes: string[] = [];
  const validityMonths = await resolveGiftCardValidityMonths(supabase, giftOrderFinanceTenantId);
  const giftCardExpiresAt = computeGiftCardExpiresAt(new Date(), validityMonths);

  for (let i = 0; i < quantity; i++) {
    let code = generateGiftCardCode();
    for (let j = 0; j < 5; j++) {
      const { data: existing } = await supabase.from("gift_cards")
        .select("id")
        .eq("code", code)
        .maybeSingle();
      if (!existing) break;
      code = generateGiftCardCode();
    }

    const { data: card, error: cardError } = await supabase.from("gift_cards")
      .insert({
        code,
        currency,
        initial_balance: value,
        balance: value,
        is_active: true,
        expires_at: giftCardExpiresAt,
        tenant_id: giftOrderFinanceTenantId,
        metadata: {
          source: "purchase",
          order_id: orderId,
          purchaser_user_id: orderData.purchaser_user_id,
          recipient_email: orderData.recipient_email,
          paystack_reference: reference,
          bulk_order_index: quantity > 1 ? i + 1 : null,
          bulk_order_total: quantity > 1 ? quantity : null,
          attribution,
          ...templateMetadata,
        },
      })
      .select("*")
      .single();

    if (cardError || !card) {
      console.error(`Failed to issue gift card ${i + 1} of ${quantity}:`, cardError);
      continue;
    }

    giftCardIds.push((card as { id: string }).id);
    giftCardCodes.push(code);
  }

  if (giftCardIds.length === 0) {
    // Total issuance failure: release the idempotency claim so a webhook retry can
    // re-attempt (otherwise the customer is charged with zero cards and no retry).
    await releaseGiftCardOrderClaim(supabase, paymentProvider, reference);
    throw new Error("Failed to issue any gift cards");
  }

  // §Gift-purchase (audit 2026-06): surface partial issuance instead of silently
  // marking a bulk order fully paid when fewer cards than purchased were issued.
  const fullyIssued = giftCardIds.length === quantity;
  if (!fullyIssued) {
    console.error(
      `[gift_card_order] CRITICAL: issued ${giftCardIds.length}/${quantity} cards for order ${orderId} — manual issuance of the remainder required.`,
    );
  }

  await supabase
    .from("gift_card_orders")
    .update({
      status: "paid",
      gift_card_id: giftCardIds[0],
      updated_at: new Date().toISOString(),
      tenant_id: giftOrderFinanceTenantId,
      metadata: {
        ...(orderData.metadata ?? {}),
        issued_count: giftCardIds.length,
        expected_count: quantity,
        ...(fullyIssued ? {} : { partial_issuance: true }),
      },
    })
    .eq("id", orderId);

  // The payment_transactions claim row was inserted before issuance; enrich it
  // with the issued card ids for reconciliation/notifications.
  await supabase
    .from("payment_transactions")
    .update({
      metadata: {
        kind: "gift_card_order",
        gift_card_order_id: orderId,
        gift_card_ids: giftCardIds,
        quantity: quantity,
        issued_count: giftCardIds.length,
        attribution,
        ...templateMetadata,
      },
    })
    .eq("provider", paymentProvider)
    .eq("reference", reference);

  await ensureGiftCardSaleLedger(supabase, {
    orderId,
    quantity,
    totalAmount,
    feesMajor,
    providerId: orderData.provider_id ?? null,
    tenantId: giftOrderFinanceTenantId,
    currency,
  });

  // Notify purchaser (best-effort)
  try {
    const { sendToUser } = await import("@/lib/notifications/onesignal");
    if (orderData.purchaser_user_id) {
      const notifMessage =
        quantity === 1
          ? `Your gift card code is ${giftCardCodes[0]}.`
          : `You purchased ${quantity} gift cards. Codes: ${giftCardCodes.join(", ")}`;

      await sendToUser(
        orderData.purchaser_user_id,
        {
          title: quantity === 1 ? "Gift Card Purchased" : `${quantity} Gift Cards Purchased`,
          message: notifMessage,
          data: {
            type: "gift_card_issued",
            gift_card_ids: giftCardIds,
            codes: giftCardCodes,
            quantity: quantity,
          },
          url: `/account-settings/payments`,
        },
        ["push"],
        { appType: "customer" }
      );
    }
  } catch (e) {
    console.error("Error notifying gift card purchaser:", e);
  }

  // Deliver the gift to the recipient when an email was supplied at purchase.
  // Email is sent to anyone (registered or not); registered recipients also get
  // a push + the card already appears in their wallet list via recipient_email.
  try {
    const recipientEmail =
      typeof orderData.recipient_email === "string" ? orderData.recipient_email.trim() : "";
    if (recipientEmail) {
      const orderMeta = (orderData.metadata ?? {}) as {
        recipient_name?: string | null;
        message?: string | null;
      };
      const recipientName =
        typeof metadata?.recipient_name === "string"
          ? metadata.recipient_name
          : (orderMeta.recipient_name ?? null);
      const giftMessage =
        typeof metadata?.message === "string" ? metadata.message : (orderMeta.message ?? null);
      const { deliverGiftCardToRecipient } = await import(
        "@/lib/notifications/gift-card-recipient-delivery"
      );
      await deliverGiftCardToRecipient({
        supabase,
        orderId,
        recipientEmail,
        recipientName,
        message: giftMessage,
        purchaserUserId: orderData.purchaser_user_id ?? null,
        codes: giftCardCodes,
        perCardAmount: value,
        currency,
        tenantId: giftOrderFinanceTenantId,
      });
    }
  } catch (e) {
    console.error("Error delivering gift card to recipient:", e);
  }
}

async function handleGiftCardOrderFailed(
  payload: { reference: string; metadata: any; message: any },
  supabase: SupabaseClient,
): Promise<boolean> {
  const orderId = payload.metadata.gift_card_order_id as string;
  if (!orderId) return false;

  const { data: claimedOrder } = await supabase
    .from("gift_card_orders")
    .update({ status: "failed", updated_at: new Date().toISOString() })
    .eq("id", orderId)
    .eq("status", "pending")
    .select("id");

  if ((claimedOrder?.length ?? 0) === 0) {
    console.log(
      `[charge.failed] Skipping gift card order failure — order ${orderId} no longer pending`,
    );
    return false;
  }
  return true;
}

// ─── Membership Order ────────────────────────────────────────────────────────

async function handleMembershipOrderSuccess(
  payload: {
    reference: string;
    metadata: any;
    amount?: number;
    fees?: number;
    currency?: string;
    authorization?: { authorization_code?: string; reusable?: boolean; last4?: string; exp_month?: string; exp_year?: string; brand?: string; card_type?: string } | null;
    customer?: { email?: string } | null;
    paymentProvider?: "paystack" | "stripe" | "flutterwave";
  },
  supabase: SupabaseClient,
) {
  const { metadata } = payload;
  const paystackCurrency = paystackChargeCurrency(payload);
  const orderId = metadata.membership_order_id as string;

  const { data: order } = await supabase
    .from("membership_orders")
    .select("*")
    .eq("id", orderId)
    .single();
  if (!order) return;
  type MembershipOrderRow = {
    status?: string;
    provider_id?: string;
    user_id?: string;
    plan_id?: string;
    amount?: number;
    metadata?: Record<string, unknown> | { attribution?: Record<string, unknown> } | null;
  };
  const orderData = order as MembershipOrderRow;
  const attribution =
    metadata?.attribution && typeof metadata.attribution === "object"
      ? metadata.attribution
      : orderData.metadata?.attribution && typeof orderData.metadata.attribution === "object"
        ? orderData.metadata.attribution
        : undefined;

  const { data: planRow } = await (supabase.from("membership_plans") as any)
    .select("id, provider_id")
    .eq("id", orderData.plan_id)
    .maybeSingle();
  const planProviderId = (planRow as { provider_id?: string | null } | null)?.provider_id ?? null;
  if (!planProviderId) {
    console.error("Membership plan missing or has no provider:", orderData.plan_id);
    // Money was captured but we cannot activate — mark the order failed so it
    // does not sit pending forever, and raise an ops alert for manual refund.
    await supabase
      .from("membership_orders")
      .update({
        status: "failed",
        updated_at: new Date().toISOString(),
        ...(payload.reference ? { paystack_reference: payload.reference } : {}),
        metadata: {
          ...((orderData.metadata as Record<string, unknown> | null) ?? {}),
          finalize_failed_reason: "plan_missing",
          finalize_failed_at: new Date().toISOString(),
          paystack_reference: payload.reference,
        },
      })
      .eq("id", orderId)
      .in("status", ["pending", "failed"]);
    try {
      const { slackNotifyProductOrderPaymentNotRecorded } = await import(
        "@/lib/integrations/slack/ops-triggers"
      );
      // Reuse the charged-but-not-recorded ops channel shape with membership context.
      slackNotifyProductOrderPaymentNotRecorded({
        productOrderId: orderId,
        reference: payload.reference,
        source: "membership_order_plan_missing",
        amountMajor:
          typeof payload.amount === "number"
            ? convertFromSmallestUnit(payload.amount, paystackCurrency)
            : null,
      });
    } catch (alertErr) {
      console.error("[membership] ops alert failed for missing plan:", alertErr);
    }
    return;
  }
  if (orderData.provider_id && orderData.provider_id !== planProviderId) {
    console.error("Membership order/provider mismatch:", {
      orderId,
      orderProviderId: orderData.provider_id,
      planProviderId,
      planId: orderData.plan_id,
    });
    await supabase
      .from("membership_orders")
      .update({
        status: "failed",
        updated_at: new Date().toISOString(),
        ...(payload.reference ? { paystack_reference: payload.reference } : {}),
        metadata: {
          ...((orderData.metadata as Record<string, unknown> | null) ?? {}),
          finalize_failed_reason: "provider_mismatch",
          finalize_failed_at: new Date().toISOString(),
          paystack_reference: payload.reference,
        },
      })
      .eq("id", orderId)
      .in("status", ["pending", "failed"]);
    return;
  }
  const providerId = planProviderId;
  const grossAmount =
    typeof payload.amount === "number"
      ? convertFromSmallestUnit(payload.amount, paystackCurrency)
      : Number(orderData.amount || 0);
  const feeAmount =
    typeof payload.fees === "number"
      ? convertFromSmallestUnit(payload.fees, paystackCurrency)
      : 0;
  const membershipFinanceTenantIdHint = await resolveTenantIdForFinanceLedger(supabase, {
    tenant_id: null,
    provider_id: providerId,
  });

  const now = new Date();
  const { data: existingMembership } = await (supabase.from("user_memberships") as any)
    .select("id, status, started_at, expires_at, metadata")
    .eq("user_id", orderData.user_id)
    .eq("provider_id", providerId)
    .maybeSingle();
  const existing = existingMembership as
    | {
        status?: string | null;
        started_at?: string | null;
        expires_at?: string | null;
        metadata?: Record<string, unknown> | null;
      }
    | null;
  const alreadyApplied =
    existing?.metadata?.membership_order_id === orderId;

  const isAutoRenewal = metadata?.kind === "membership_renewal" || metadata?.source === "auto_renewal";
  const { recordMembershipPayment } = await import("@/lib/memberships/membership-payment");
  const membershipPayment = await recordMembershipPayment({
    supabase,
    reference: payload.reference,
    orderId,
    userId: orderData.user_id,
    providerId,
    planId: orderData.plan_id ?? "",
    grossAmount,
    feeAmount,
    kind: isAutoRenewal ? "membership_renewal" : "membership_order",
    tenantIdHint: membershipFinanceTenantIdHint,
    paymentProvider: payload.paymentProvider ?? "paystack",
    currency: paystackCurrency,
  });
  if (!membershipPayment.recorded && !membershipPayment.alreadyRecorded) {
    throw new Error("membership payment was not recorded");
  }
  if (alreadyApplied) {
    const { error: paidError } = await supabase
      .from("membership_orders")
      .update({
        status: "paid",
        updated_at: new Date().toISOString(),
        ...(payload.reference ? { paystack_reference: payload.reference } : {}),
      })
      .eq("id", orderId)
      .in("status", ["pending", "failed", "paid"]);
    if (paidError) {
      console.error("[membership] order was not marked paid:", paidError);
      throw new Error("membership order was not marked paid");
    }
    return;
  }

  const stillOpen = membershipExpiresStillOpen(existing?.expires_at, now);
  const expiresAt = renewalPeriodEnd(existing?.expires_at, now);
  const startedAt = stillOpen && existing?.started_at ? existing.started_at : now.toISOString();

  // Persist the Paystack authorization so renewals can be charged automatically.
  let savedPaymentMethodId: string | null = null;
  let savedAuthCode: string | null = null;
  const authorization = payload.authorization;
  const customerEmail = payload.customer?.email ?? null;
  const enableAutoRenew = metadata?.enable_auto_renew === true || metadata?.save_card === true;
  if (
    enableAutoRenew &&
    authorization?.authorization_code &&
    authorization?.reusable === true &&
    customerEmail &&
    orderData.user_id
  ) {
    try {
      savedPaymentMethodId = await savePaystackAuthorization({
        userId: orderData.user_id,
        email: customerEmail,
        authorizationCode: authorization.authorization_code,
        lastFour: authorization.last4 ?? "0000",
        expiryMonth: parseInt(authorization.exp_month ?? "12", 10),
        expiryYear: parseInt(authorization.exp_year ?? "2099", 10),
        cardBrand: authorization.brand ?? authorization.card_type ?? "unknown",
        isDefault: false,
        supabase,
      });
      savedAuthCode = authorization.authorization_code;
    } catch (saveCardErr) {
      console.error("[membership] savePaystackAuthorization failed:", saveCardErr);
      if (enableAutoRenew && orderData.user_id) {
        try {
          const { data: existingMembership } = await supabase
            .from("user_memberships")
            .select("metadata")
            .eq("user_id", orderData.user_id)
            .eq("provider_id", providerId)
            .maybeSingle();
          const priorMeta =
            (existingMembership as { metadata?: Record<string, unknown> | null } | null)?.metadata ?? {};
          await supabase
            .from("user_memberships")
            .update({
              metadata: {
                ...priorMeta,
                renewal_payment_method_missing: true,
                renewal_payment_method_missing_at: new Date().toISOString(),
              },
              updated_at: new Date().toISOString(),
            })
            .eq("user_id", orderData.user_id)
            .eq("provider_id", providerId);
          const { insertNotification } = await import("@/lib/notifications/insert-notification");
          await insertNotification({
            user_id: orderData.user_id,
            type: "membership_payment_method",
            title: "Add a payment method",
            message:
              "Your membership is active, but we could not save your card for renewals. Add a payment method before your next billing date.",
            data: { provider_id: providerId },
            action_url: "/account-settings/membership",
          }).catch(() => undefined);
        } catch (flagErr) {
          console.error("[membership] failed to flag missing renewal payment method:", flagErr);
        }
      }
    }
  }

  const recurringFields: Record<string, unknown> = {};
  if (savedPaymentMethodId) {
    recurringFields.auto_renew = true;
    recurringFields.payment_method_id = savedPaymentMethodId;
    recurringFields.paystack_authorization_code = savedAuthCode;
    recurringFields.next_billing_at = expiresAt.toISOString();
    recurringFields.last_payment_at = now.toISOString();
    recurringFields.renewal_failure_count = 0;
    recurringFields.past_due_since = null;
    recurringFields.recurring_consent_at = now.toISOString();
    recurringFields.billing_period = "monthly";
  } else if (isAutoRenewal) {
    // Webhook recovery after a cron "false failure": keep existing payment method
    // fields, but repair the billing schedule to the new term and clear dunning.
    recurringFields.next_billing_at = expiresAt.toISOString();
    recurringFields.last_payment_at = now.toISOString();
    recurringFields.renewal_failure_count = 0;
    recurringFields.past_due_since = null;
  } else {
    // Card not reusable — keep whatever was already set; reset failure count on successful manual re-purchase.
    recurringFields.last_payment_at = now.toISOString();
    recurringFields.renewal_failure_count = 0;
    recurringFields.past_due_since = null;
  }

  const { error: membershipError } = await supabase.from("user_memberships").upsert(
    {
      user_id: orderData.user_id,
      provider_id: providerId,
      plan_id: orderData.plan_id,
      status: "active",
      started_at: startedAt,
      expires_at: expiresAt.toISOString(),
      metadata: {
        source: isAutoRenewal ? "auto_renewal" : "purchase",
        membership_order_id: orderId,
        attribution,
      },
      updated_at: new Date().toISOString(),
      ...recurringFields,
    },
    { onConflict: "user_id,provider_id" },
  );
  if (membershipError) {
    console.error("[membership] month was not opened:", membershipError);
    throw new Error("membership month was not opened");
  }

  // Atomic claim to paid when still pending/failed — webhook recovery after cron
  // marked the order failed must still settle it.
  const { error: paidError } = await supabase
    .from("membership_orders")
    .update({
      status: "paid",
      updated_at: new Date().toISOString(),
      ...(payload.reference ? { paystack_reference: payload.reference } : {}),
    })
    .eq("id", orderId)
    .in("status", ["pending", "failed"]);
  if (paidError) {
    console.error("[membership] order was not marked paid:", paidError);
    throw new Error("membership order was not marked paid");
  }

  // Only send "Membership activated" on the initial purchase, not on every auto-renewal.
  if (!isAutoRenewal) {
    try {
      const { notifyMembershipActivated } = await import("@/lib/notifications/notification-service");
      const { data: planForNotif } = await (supabase.from("membership_plans") as any)
        .select("name, description")
        .eq("id", orderData.plan_id)
        .maybeSingle();
      const planName = (planForNotif as { name?: string } | null)?.name ?? "Membership";
      const benefits = (planForNotif as { description?: string } | null)?.description ?? "exclusive member benefits";
      await notifyMembershipActivated(orderData.user_id, planName, benefits, ["push"]);
    } catch (e) {
      console.error("Membership activation notification failed:", e);
    }
  }
}

async function handleMembershipOrderFailed(
  payload: { reference: string; metadata: any; message: any },
  supabase: SupabaseClient,
) {
  const orderId = payload.metadata?.membership_order_id as string;
  if (!orderId) return;

  const { data: orderRow } = await supabase
    .from("membership_orders")
    .select("id, user_id, provider_id, metadata")
    .eq("id", orderId)
    .eq("status", "pending")
    .maybeSingle();
  const order = orderRow as {
    user_id?: string | null;
    provider_id?: string | null;
    metadata?: Record<string, unknown> | null;
  } | null;
  if (!order) {
    console.log(
      `[charge.failed] Skipping membership order failure — order ${orderId} no longer pending`,
    );
    return;
  }

  const { data: claimedOrder } = await supabase
    .from("membership_orders")
    .update({ status: "failed", updated_at: new Date().toISOString() })
    .eq("id", orderId)
    .eq("status", "pending")
    .select("id");

  if ((claimedOrder?.length ?? 0) === 0) {
    console.log(
      `[charge.failed] Skipping membership order failure — order ${orderId} no longer pending`,
    );
    return;
  }

  const orderMeta = order.metadata ?? {};
  const renewal =
    payload.metadata?.kind === "membership_renewal" ||
    payload.metadata?.source === "auto_renewal" ||
    orderMeta.source === "auto_renewal";
  if (!renewal || !order.user_id || !order.provider_id) return;

  const { data: membershipRow } = await supabase
    .from("user_memberships")
    .select("id, status, renewal_failure_count, past_due_since")
    .eq("user_id", order.user_id)
    .eq("provider_id", order.provider_id)
    .maybeSingle();
  const membership = membershipRow as {
    id?: string;
    status?: string | null;
    renewal_failure_count?: number | null;
    past_due_since?: string | null;
  } | null;
  if (!membership?.id) return;

  const { membershipRetryAfterFailedRenewal } = await import(
    "@/lib/memberships/membership-renewal-retry"
  );
  const now = new Date();
  const retry = membershipRetryAfterFailedRenewal({
    failureCount: Number(membership.renewal_failure_count ?? 0),
    status: membership.status,
    pastDueSince: membership.past_due_since,
    now,
  });
  await supabase
    .from("user_memberships")
    .update({
      status: retry.status,
      past_due_since: retry.past_due_since,
      renewal_failure_count: retry.renewal_failure_count,
      next_billing_at: retry.next_billing_at,
      ...(retry.auto_renew === false ? { auto_renew: false } : {}),
      updated_at: now.toISOString(),
    })
    .eq("id", membership.id);
}

function otherMerchantCheckoutNote(
  row: { billing_provider?: string | null } | null | undefined,
): string {
  const billing = String(row?.billing_provider ?? "").toLowerCase();
  if (billing === "stripe") {
    return "This plan is billed through Stripe. This checkout was not applied.";
  }
  if (billing === "flutterwave") {
    return "This plan is billed through Flutterwave. This checkout was not applied.";
  }
  return "This plan is billed through the App Store. This checkout was not applied.";
}

// ─── Provider Subscription Order ─────────────────────────────────────────────

async function handleProviderSubscriptionOrderSuccess(
  payload: {
    reference: string;
    metadata: any;
    amount: any;
    fees: any;
    currency?: string;
    customer: any;
    authorization?: { authorization_code?: string; reusable?: boolean };
    paymentProvider?: "paystack" | "stripe" | "flutterwave";
  },
  supabase: SupabaseClient,
) {
  const { reference, metadata, amount, fees } = payload;
  const orderId = metadata.provider_subscription_order_id as string;

  const { data: order } = await supabase.from("provider_subscription_orders")
    .select("*")
    .eq("id", orderId)
    .single();

  if (!order) return;
  type SubOrderRow = { status?: string; provider_id?: string; plan_id?: string; billing_period?: string };
  const orderData = order as SubOrderRow;

  const providerId = orderData.provider_id as string;
  const planId = orderData.plan_id as string;
  const billingPeriod = (orderData.billing_period ?? "monthly") as "monthly" | "yearly";

  const merchantRow = await loadProviderSubscriptionByProviderId(supabase, providerId);
  const paymentProvider = payload.paymentProvider ?? "paystack";
  if (
    shouldIgnorePaystackEventForRow(merchantRow) &&
    !checkoutPaymentOwnsPlan(paymentProvider, merchantRow)
  ) {
    if (paymentProvider === "paystack") {
      await returnRecordedPaystackSubscriptionCharge({
        supabase,
        reference,
        providerId,
        tenantId: (merchantRow as { tenant_id?: string | null } | null)?.tenant_id ?? null,
        amountMajor: convertFromSmallestUnit(Number(amount || 0), paystackChargeCurrency(payload)),
        currency: paystackChargeCurrency(payload),
      });
    }
    await supabase
      .from("provider_subscription_orders")
      .update({
        status: "failed",
        paystack_reference: reference,
        failed_at: new Date().toISOString(),
        failure_reason: otherMerchantCheckoutNote(merchantRow),
        updated_at: new Date().toISOString(),
      })
      .eq("id", orderId)
      .eq("status", "pending");
    console.warn(
      `[provider_subscription_order] checkout not applied — ${merchantRow?.billing_provider ?? "apple"} is merchant for provider ${providerId}`,
    );
    return;
  }

  const providerSubOrderFinanceTenantId = await resolveTenantIdForFinanceLedger(supabase, {
    tenant_id: null,
    provider_id: providerId,
  });

  const {
    amountInCurrency,
    feesInCurrency,
  } = await resolvePaystackChargeFees(
    supabase,
    amount,
    fees,
    paystackChargeCurrency(payload),
    typeof (payload as { channel?: string }).channel === "string"
      ? (payload as { channel?: string }).channel
      : null,
    paymentProvider,
  );

  const payment = await recordProviderSubscriptionPayment({
    supabase,
    reference,
    providerId,
    amountMajor: amountInCurrency,
    feesMajor: feesInCurrency,
    planId,
    orderId,
    paymentTransactionType: "charge",
    kind: "provider_subscription_order",
    description: "Provider subscription payment",
    tenantIdHint: providerSubOrderFinanceTenantId,
    paymentProvider,
    billingPeriod,
    updateBillingPeriod: false,
  });
  if (!payment.recorded && !payment.alreadyRecorded) {
    throw new Error("subscription payment was not recorded");
  }
  if (payment.chargeReturned) return;

  const { data: claimedPaidOrder } = await supabase
    .from("provider_subscription_orders")
    .update({
      status: "paid",
      paystack_reference: reference,
      paid_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("id", orderId)
    .eq("status", "pending")
    .select("id");

  if ((claimedPaidOrder?.length ?? 0) === 0) {
    const { data: savedPayments, error: savedPaymentError } = await supabase
      .from("payment_transactions")
      .select("created_at")
      .eq("provider", paymentProvider)
      .eq("reference", reference)
      .eq("status", "success")
      .limit(1);
    if (savedPaymentError) throw savedPaymentError;
    const chargedAt = (savedPayments?.[0] as { created_at?: string } | undefined)?.created_at;
    if (!chargedAt) throw new Error("subscription charge time was not saved");
  }

  const { data: currentAccessRow, error: currentAccessError } = await supabase
    .from("provider_subscriptions")
    .select("plan_id, billing_period, expires_at")
    .eq("provider_id", providerId)
    .maybeSingle();
  if (currentAccessError) throw currentAccessError;
  const currentAccess = currentAccessRow as {
    plan_id?: string | null;
    billing_period?: string | null;
    expires_at?: string | null;
  } | null;

  const now = new Date();
  const recognizedEndMs = payment.termEnd ? Date.parse(payment.termEnd) : Number.NaN;
  const chargePeriodEnd =
    Number.isFinite(recognizedEndMs) && recognizedEndMs > now.getTime()
      ? new Date(recognizedEndMs).toISOString()
      : computePaidPeriodExpiresAt(billingPeriod, now);
  const renewalAccess = checkoutRenewalAccess({
    billingPeriod,
    paidAt: now,
    currentPlanId: currentAccess?.plan_id,
    currentBillingPeriod: currentAccess?.billing_period,
    currentExpiresAt: currentAccess?.expires_at,
    orderPlanId: planId,
    chargePeriodEnd,
  });
  const storedGrant = await rememberCheckoutGrant(supabase, {
    paymentProvider,
    reference,
    granted: renewalAccess,
  });
  if (
    checkoutGrantAlreadyApplied({
      alreadyStored: storedGrant.alreadyStored,
      currentPlanId: currentAccess?.plan_id,
      currentBillingPeriod: currentAccess?.billing_period,
      currentExpiresAt: currentAccess?.expires_at,
      orderPlanId: planId,
      billingPeriod,
      grantedExpiresAt: storedGrant.expiresAt,
    })
  ) {
    console.log(
      `[provider_subscription_order] skip activation — order ${orderId} period already applied`,
    );
    return;
  }
  const expiresAtIso = storedGrant.expiresAt;

  const { CLEAR_PENDING_UPGRADE_FIELDS } = await import(
    "@/lib/subscriptions/pending-upgrade-fields"
  );
  const previousPaystackCode = String(
    (merchantRow as { paystack_subscription_code?: string | null } | null)?.paystack_subscription_code ?? "",
  ).trim();
  const { stopPaystackSubscriptionBeforeClear } = await import(
    "@/lib/subscriptions/provider-billing-merchant"
  );
  const keepPaystackRenewal =
    paymentProvider === "paystack" &&
    Boolean(previousPaystackCode) &&
    !merchantRow?.cancelled_at &&
    (merchantRow?.status === "past_due" ||
      merchantRow?.status === "trialing" ||
      merchantRow?.auto_renew !== false);
  const flutterwaveCardToken =
    paymentProvider === "flutterwave" &&
    payload.authorization?.reusable === true &&
    typeof payload.authorization.authorization_code === "string"
      ? payload.authorization.authorization_code.trim()
      : "";
  const keepExistingCardRenewal =
    (paymentProvider === "flutterwave" || paymentProvider === "stripe") &&
    merchantRow?.auto_renew === true &&
    !merchantRow?.cancelled_at;
  const renewsAutomatically =
    keepPaystackRenewal || keepExistingCardRenewal || Boolean(flutterwaveCardToken);
  const checkoutPaystackStop =
    previousPaystackCode && !keepPaystackRenewal
    ? await stopPaystackSubscriptionBeforeClear({
        supabase,
        code: previousPaystackCode,
        tenantId:
          (merchantRow as { tenant_id?: string | null } | null)?.tenant_id ??
          providerSubOrderFinanceTenantId,
        providerId,
      })
    : "none";
  await supabase.from("provider_subscriptions").upsert(
    {
      provider_id: providerId,
      tenant_id: providerSubOrderFinanceTenantId,
      plan_id: planId,
      status: "active",
      past_due_since: null,
      started_at: now.toISOString(),
      expires_at: expiresAtIso,
      billing_period_start: storedGrant.periodStart,
      billing_period_end: expiresAtIso,
      cancelled_at: null,
      billing_period: billingPeriod,
      auto_renew: renewsAutomatically,
      ...(renewsAutomatically ? { next_payment_date: expiresAtIso } : {}),
      ...(flutterwaveCardToken ? { paystack_authorization_code: flutterwaveCardToken } : {}),
      ...subscriptionActivationFields(paymentProvider),
      ...CLEAR_PENDING_UPGRADE_FIELDS,
    },
    { onConflict: "provider_id" },
  );
  if (checkoutPaystackStop === "cleared") {
    await supabase
      .from("provider_subscriptions")
      .update({
        paystack_subscription_code: null,
        paystack_sync_pending: false,
        paystack_sync_note: null,
      })
      .eq("provider_id", providerId)
      .eq("paystack_subscription_code", previousPaystackCode);
  } else if (checkoutPaystackStop === "kept") {
    await supabase
      .from("provider_subscriptions")
      .update({
        paystack_sync_note:
          "We could not stop automatic billing. Contact support if charges continue.",
      })
      .eq("provider_id", providerId)
      .eq("paystack_subscription_code", previousPaystackCode);
  }
  await alignRecognizedSubscriptionTerm(supabase, {
    financeTransactionId: payment.financeTransactionId,
    recognizedEnd: Number.isFinite(recognizedEndMs) ? new Date(recognizedEndMs).toISOString() : null,
    accessEnd: expiresAtIso,
  });

  try {
    const { trackProviderCheckoutFunnel } = await import(
      "@/lib/analytics/provider-subscription-funnel"
    );
    const { data: ownerRow } = await supabase
      .from("providers")
      .select("user_id")
      .eq("id", providerId)
      .maybeSingle();
    trackProviderCheckoutFunnel(
      "provider_checkout_completed",
      {
        source: "charge_success",
        gateway: paymentProvider,
        subscription_plan_id: planId,
        billing_period: billingPeriod,
        order_id: orderId,
      },
      (ownerRow as { user_id?: string | null } | null)?.user_id ?? undefined,
    );
  } catch {
    /* non-fatal analytics */
  }

  try {
    const { data: plan } = await supabase
      .from("subscription_plans")
      .select("name")
      .eq("id", planId)
      .maybeSingle();
    const { notifyProviderTeamUsers } = await import("@/lib/notifications/notify-provider-team");
    await notifyProviderTeamUsers(providerId, {
      type: "subscription_update",
      title: "Subscription payment confirmed",
      message: `Your ${(plan as { name?: string } | null)?.name ?? "subscription"} payment is complete.`,
      data: {
        provider_subscription_order_id: orderId,
        plan_id: planId,
        amount: amountInCurrency,
      },
      action_url: "/provider/subscription",
    });
  } catch (notificationError) {
    console.warn("Provider subscription payment notification failed:", notificationError);
  }
}

/**
 * Recurring renewal that arrives as charge.success (rather than invoice.update).
 * Resolves the provider from the Paystack subscription code, then recognizes the
 * payment via the shared invoice recogniser. Idempotent across charge.success +
 * invoice.update because both carry the same underlying transaction reference.
 */
async function handleSubscriptionRenewalChargeSuccess(
  payload: { reference: string; subscriptionCode: string; amount: any; fees: any; data: any },
  supabase: SupabaseClient,
) {
  const { reference, subscriptionCode, amount, fees, data } = payload;
  const merchantRow = await loadProviderSubscriptionByPaystackCode(supabase, subscriptionCode);
  if (shouldIgnorePaystackEventForRow(merchantRow)) {
    const currency = typeof data?.currency === "string" ? data.currency : "ZAR";
    await returnPaystackChargeForOtherMerchant(supabase, {
      reference,
      tenantId: (merchantRow as { tenant_id?: string | null } | null)?.tenant_id ?? null,
      providerId: merchantRow?.provider_id ?? null,
      amountMajor: convertFromSmallestUnit(Number(amount || 0), currency),
      currency,
    });
    console.log(
      `[subscription] returned Paystack renewal ${reference} — ${merchantRow?.billing_provider} is merchant for ${subscriptionCode}`,
    );
    if (merchantRow?.provider_id) {
      await trackInboundPaystackSubscription({
        supabase,
        row: merchantRow,
        subscriptionCode,
        tenantId: (merchantRow as { tenant_id?: string | null }).tenant_id ?? null,
        providerId: merchantRow.provider_id,
      });
    }
    return;
  }
  const providerId = merchantRow?.provider_id;
  if (!providerId) {
    const byCustomer = await loadProviderSubscriptionForPaystackCustomer(supabase, {
      email: data?.customer?.email,
      customerCode: data?.customer?.customer_code,
    });
    if (shouldIgnorePaystackEventForRow(byCustomer) && byCustomer?.provider_id) {
      const currency = typeof data?.currency === "string" ? data.currency : "ZAR";
      await returnPaystackChargeForOtherMerchant(supabase, {
        reference,
        tenantId: (byCustomer as { tenant_id?: string | null }).tenant_id ?? null,
        providerId: byCustomer.provider_id,
        amountMajor: convertFromSmallestUnit(Number(amount || 0), currency),
      currency,
      });
      await trackInboundPaystackSubscription({
        supabase,
        row: byCustomer,
        subscriptionCode,
        tenantId: (byCustomer as { tenant_id?: string | null }).tenant_id ?? null,
        providerId: byCustomer.provider_id,
      });
      console.log(
        `[subscription] returned Paystack renewal ${reference} — ${byCustomer.billing_provider} is merchant for ${subscriptionCode}`,
      );
      return;
    }
    console.log(
      `[subscription] renewal charge.success for unknown subscription_code ${subscriptionCode}; deferring to invoice.update`,
    );
    return;
  }
  await recordSuccessfulProviderSubscriptionRenewalFromInvoice(supabase, {
    subscriptionCode,
    invoiceCode: undefined,
    amount: Number(amount || 0),
    fees: Number(fees || 0),
    paidAt: (data?.paid_at as string) || new Date().toISOString(),
    payload: { transaction: { reference } },
    providerId,
  });
}

async function handleProviderSubscriptionOrderFailed(
  payload: { reference: string; metadata: any; message: any },
  supabase: SupabaseClient,
) {
  const orderId = payload.metadata.provider_subscription_order_id as string;
  if (!orderId) return;

  // Atomically claim failure only while the order is still pending. A duplicate
  // or out-of-order charge.failed that arrives after a charge.success already
  // marked the order `paid` (subscription activated, revenue recognized) must
  // NOT downgrade it to `failed` — that would leave provider_subscription_orders
  // inconsistent with an active provider_subscriptions row + recognized payment.
  // Mirrors handleMembershipOrderFailed / booking + product-order failure guards.
  const { data: claimedOrder } = await supabase
    .from("provider_subscription_orders")
    .update({
      status: "failed",
      paystack_reference: payload.reference,
      failed_at: new Date().toISOString(),
      failure_reason: payload.message || "Payment failed",
      updated_at: new Date().toISOString(),
    })
    .eq("id", orderId)
    .eq("status", "pending")
    .select("id");

  if ((claimedOrder?.length ?? 0) === 0) {
    console.log(
      `[charge.failed] Skipping provider subscription order failure — order ${orderId} no longer pending`,
    );
  }
}

// ─── Ads budget order (pre-pay for campaign) ──────────────────────────────────

async function handleAdsBudgetOrderSuccess(
  payload: {
    reference: string;
    metadata: any;
    amount: number;
    fees: number;
    currency?: string;
    paymentProvider?: "paystack" | "stripe" | "flutterwave";
  },
  supabase: SupabaseClient,
) {
  const orderId = String(payload.metadata?.ads_budget_order_id ?? "").trim();
  if (!orderId) {
    console.error("[ads_budget_order] missing ads_budget_order_id in charge metadata");
    return;
  }
  const paystackCurrency = paystackChargeCurrency(payload);

  // All funding side effects live in the shared idempotent finalize helper so
  // the webhook and the client verify path can never diverge.
  await recordAdsBudgetOrderPayment({
    supabase,
    orderId,
    reference: payload.reference,
    amountMajor: convertFromSmallestUnit(Number(payload.amount || 0), paystackCurrency),
    feesMajor: convertFromSmallestUnit(Number(payload.fees || 0), paystackCurrency),
    providerIdHint: payload.metadata?.provider_id ? String(payload.metadata.provider_id) : null,
    campaignIdHint: payload.metadata?.campaign_id ? String(payload.metadata.campaign_id) : null,
    paymentProvider: payload.paymentProvider ?? "paystack",
  });
}

// ─── Platform invoice paid online (Beautonomi → provider) ──────────────────

async function handleProviderInvoicePaymentSuccess(
  payload: {
    reference: string;
    metadata: any;
    amount: number;
    currency?: string;
    paymentProvider?: "paystack" | "stripe" | "flutterwave";
  },
  supabase: SupabaseClient,
) {
  const invoiceId = String(payload.metadata?.provider_invoice_id ?? "").trim();
  if (!invoiceId) {
    console.error("[provider_invoice] missing provider_invoice_id in charge metadata");
    return;
  }

  const { recordProviderInvoicePayment } = await import(
    "@/lib/invoices/record-provider-invoice-payment"
  );
  const { isNonPayableInvoiceType } = await import("@/lib/invoices/provider-invoice-status");

  const { data: invoiceRow } = await supabase
    .from("provider_invoices")
    .select("invoice_type, status")
    .eq("id", invoiceId)
    .maybeSingle();
  const invMeta = invoiceRow as { invoice_type?: string; status?: string } | null;
  if (
    invMeta &&
    isNonPayableInvoiceType(invMeta.invoice_type) &&
    invMeta.status !== "cancelled" &&
    invMeta.status !== "refunded"
  ) {
    console.error("[provider_invoice] charge succeeded for non-payable fee invoice — not applying", {
      invoiceId,
      reference: payload.reference,
      invoice_type: invMeta.invoice_type,
      status: invMeta.status,
    });
    return;
  }

  try {
    await recordProviderInvoicePayment({
      supabase,
      invoiceId,
      amount: convertFromSmallestUnit(Number(payload.amount || 0), paystackChargeCurrency(payload)),
      paymentReference: payload.reference,
      metadata: {
        source: payload.paymentProvider ?? "paystack",
        payment_provider: payload.paymentProvider ?? "paystack",
        provider_id: payload.metadata?.provider_id ?? null,
      },
    });
  } catch (err) {
    console.error("[provider_invoice] failed to record invoice payment", {
      invoiceId,
      reference: payload.reference,
      error: err instanceof Error ? err.message : String(err),
    });
    throw err instanceof Error ? err : new Error(String(err));
  }
}

// ─── Customer standalone card verification (profile → add card) ─────────────

async function handleCustomerCardVerificationSuccess(
  payload: {
    reference: string;
    metadata: Record<string, unknown>;
    amount: number;
    fees: number;
    currency?: string;
    paymentProvider?: "paystack" | "stripe" | "flutterwave";
    customer: PaystackChargeData["customer"];
    authorization?: PaystackChargeData["authorization"];
  },
  supabase: SupabaseClient,
): Promise<void> {
  const paymentProvider = payload.paymentProvider ?? "paystack";
  const { reference, metadata, amount, fees, customer, authorization } = payload;
  const customerId = typeof metadata.customer_id === "string" ? metadata.customer_id : null;
  if (!customerId) {
    console.error("[card_verification] missing customer_id in metadata");
    return;
  }

  const { data: existingTx } = await supabase
    .from("payment_transactions")
    .select("id")
    .eq("provider", paymentProvider)
    .eq("reference", reference)
    .maybeSingle();
  if (existingTx) {
    return;
  }

  const saveCardRequested =
    metadata.save_card === true ||
    metadata.save_card === "true" ||
    String(metadata.save_card ?? "").toLowerCase() === "true";
  const setAsDefault =
    metadata.set_as_default === true ||
    metadata.set_as_default === "true" ||
    String(metadata.set_as_default ?? "").toLowerCase() === "true";

  const verificationCurrency = paystackChargeCurrency(payload);
  const {
    amountInCurrency,
    feesInCurrency,
    netAmount,
  } = await resolvePaystackChargeFees(
    supabase,
    amount,
    fees,
    verificationCurrency,
    null,
    paymentProvider,
  );
  const email = customer?.email;
  const authCode = authorization?.authorization_code;
  const reusable = authorization?.reusable === true;
  const stripePmFromMeta =
    typeof metadata.stripe_payment_method_id === "string"
      ? metadata.stripe_payment_method_id.trim()
      : "";
  const stripeCustomerFromMeta =
    typeof metadata.stripe_customer_id === "string" ? metadata.stripe_customer_id.trim() : "";

  let savedCard = false;

  if (saveCardRequested && paymentProvider === "stripe" && stripePmFromMeta.startsWith("pm_") && email) {
    try {
      await saveStripePaymentMethod({
        userId: customerId,
        email,
        stripePaymentMethodId: stripePmFromMeta,
        stripeCustomerId: stripeCustomerFromMeta || undefined,
        lastFour: String(metadata.stripe_card_last4 ?? authorization?.last4 ?? "0000"),
        expiryMonth: parseInt(
          String(metadata.stripe_card_exp_month ?? authorization?.exp_month ?? "0"),
          10,
        ),
        expiryYear: parseInt(
          String(metadata.stripe_card_exp_year ?? authorization?.exp_year ?? "0"),
          10,
        ),
        cardBrand: String(metadata.stripe_card_brand ?? authorization?.brand ?? "unknown"),
        isDefault: setAsDefault,
        supabase,
      });
      savedCard = true;
    } catch (e) {
      console.error("[card_verification] saveStripePaymentMethod failed:", e);
      throw e instanceof Error ? e : new Error(String(e));
    }
  } else if (saveCardRequested && authCode && reusable && email) {
    try {
      if (paymentProvider === "flutterwave") {
        await saveFlutterwaveCardToken({
          userId: customerId,
          email,
          token: authCode,
          lastFour: String(authorization?.last4 ?? "0000"),
          expiryMonth: parseInt(String(authorization?.exp_month ?? "0"), 10),
          expiryYear: parseInt(String(authorization?.exp_year ?? "0"), 10),
          cardBrand: String(authorization?.brand ?? authorization?.card_type ?? "unknown"),
          isDefault: setAsDefault,
          supabase,
        });
      } else {
        await savePaystackAuthorization({
          userId: customerId,
          email,
          authorizationCode: authCode,
          lastFour: String(authorization?.last4 ?? "0000"),
          expiryMonth: parseInt(String(authorization?.exp_month ?? "0"), 10),
          expiryYear: parseInt(String(authorization?.exp_year ?? "0"), 10),
          cardBrand: String(authorization?.brand ?? authorization?.card_type ?? "unknown"),
          isDefault: setAsDefault,
          supabase,
        });
      }
      savedCard = true;
    } catch (e) {
      console.error("[card_verification] save card failed:", e);
      throw e instanceof Error ? e : new Error(String(e));
    }
  } else if (saveCardRequested) {
    console.warn(
      "[card_verification] charge succeeded but card not saved (missing reusable auth or email)",
      { reference, hasAuth: Boolean(authCode), reusable, hasEmail: Boolean(email), paymentProvider },
    );
  }

  const { error: paymentTxInsertError } = await supabase.from("payment_transactions").insert({
    booking_id: null,
    reference,
    amount: amountInCurrency,
    fees: feesInCurrency,
    net_amount: netAmount,
    currency: verificationCurrency,
    status: "success",
    provider: paymentProvider,
    transaction_type: "charge",
    metadata: {
      kind: "card_verification",
      customer_id: customerId,
      saved_card: savedCard,
    },
    created_at: new Date().toISOString(),
  });
  if (paymentTxInsertError) {
    if (paymentTxInsertError.code === "23505") {
      console.log(`[card_verification] Paystack ref ${reference} was recorded concurrently`);
      return;
    }
    throw paymentTxInsertError;
  }
}

// ─── Subscription Authorization ──────────────────────────────────────────────

async function handleSubscriptionAuthorizationSuccess(
  payload: {
    reference: string;
    metadata: any;
    amount: number;
    fees: number;
    currency?: string;
    customer: any;
    authorization?: any;
    paymentProvider?: "paystack" | "stripe" | "flutterwave";
  },
  supabase: SupabaseClient,
) {
  const paymentProvider = payload.paymentProvider ?? "paystack";
  const { reference, metadata, amount, fees, authorization } = payload;
  const paystackCurrency = paystackChargeCurrency(payload);
  const orderId = metadata.provider_subscription_order_id as string;
  const providerId = metadata.provider_id as string;
  const planId = metadata.plan_id as string;
  const billingPeriod = (metadata.billing_period || "monthly") as "monthly" | "yearly";
  const customerCode = metadata.customer_code as string;

  if (!orderId || !providerId || !planId) {
    console.error("Missing required metadata for subscription authorization");
    return;
  }

  const merchantRow = await loadProviderSubscriptionByProviderId(supabase, providerId);
  if (
    shouldIgnorePaystackEventForRow(merchantRow) &&
    !checkoutPaymentOwnsPlan(paymentProvider, merchantRow)
  ) {
    if (paymentProvider === "paystack") {
      await returnRecordedPaystackSubscriptionCharge({
        supabase,
        reference,
        providerId,
        tenantId: (merchantRow as { tenant_id?: string | null } | null)?.tenant_id ?? null,
        amountMajor: convertFromSmallestUnit(Number(amount || 0), paystackCurrency),
        currency: paystackCurrency,
      });
    }
    await supabase
      .from("provider_subscription_orders")
      .update({
        status: "failed",
        paystack_reference: reference,
        failed_at: new Date().toISOString(),
        failure_reason: otherMerchantCheckoutNote(merchantRow),
        updated_at: new Date().toISOString(),
      })
      .eq("id", orderId)
      .eq("status", "pending");
    console.warn(
      `[subscription_auth] checkout not applied — ${merchantRow?.billing_provider ?? "apple"} is merchant for provider ${providerId}`,
    );
    return;
  }

  if (paymentProvider === "paystack") {
    const { data: returnedCharge } = await supabase
      .from("payment_transactions")
      .select("status")
      .eq("provider", "paystack")
      .eq("reference", reference)
      .maybeSingle();
    const returnedStatus = String(
      (returnedCharge as { status?: string } | null)?.status ?? "",
    ).toLowerCase();
    if (returnedStatus === "refunded" || returnedStatus === "partially_refunded") return;
  }

  // Idempotency: verify + charge.success both call this path. If the order is
  // already paid (or the Paystack subscription was already created), do not call
  // createSubscription again — that would register a second Paystack subscription
  // and double-bill the provider on renewals.
  const { data: existingOrder } = await supabase
    .from("provider_subscription_orders")
    .select("id, status, paystack_reference")
    .eq("id", orderId)
    .maybeSingle();
  const orderAlreadyPaid =
    String((existingOrder as { status?: string } | null)?.status ?? "") === "paid";

  const { data: existingSubForGuard } = await supabase
    .from("provider_subscriptions")
    .select("id, paystack_subscription_code, status")
    .eq("provider_id", providerId)
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  const alreadyHasPaystackSub = Boolean(
    (existingSubForGuard as { paystack_subscription_code?: string | null } | null)
      ?.paystack_subscription_code,
  );

  if (orderAlreadyPaid && alreadyHasPaystackSub) {
    console.log(
      `[subscription_auth] order ${orderId} already paid with Paystack subscription; skipping createSubscription`,
    );
    // Still ensure the authorization charge is recognized (idempotent).
    const {
      amountInCurrency: amt,
      feesInCurrency: feeAmt,
    } = await resolvePaystackChargeFees(
      supabase,
      amount,
      fees,
      paystackCurrency,
      null,
      paymentProvider,
    );
    const tenantHint = await resolveTenantIdForFinanceLedger(supabase, {
      tenant_id: null,
      provider_id: providerId,
    });
    const replayedPayment = await recordProviderSubscriptionPayment({
      supabase,
      reference,
      providerId,
      amountMajor: amt,
      feesMajor: feeAmt,
      planId,
      orderId,
      paymentTransactionType: "charge",
      kind: "subscription_authorization",
      description: "Provider subscription payment",
      tenantIdHint: tenantHint,
      paymentProvider,
      billingPeriod,
      updateBillingPeriod: false,
    });
    if (replayedPayment.chargeReturned) return;
    const openedPeriod = await openSavedAuthorizationPeriod({
      supabase,
      providerId,
      reference,
      paymentProvider,
      billingPeriod,
    });
    if (openedPeriod.expiresAt) {
      await alignRecognizedSubscriptionTerm(supabase, {
        financeTransactionId: replayedPayment.financeTransactionId,
        recognizedEnd: replayedPayment.termEnd,
        accessEnd: openedPeriod.expiresAt,
      });
    }
    return;
  }

  const authCode = authorization?.authorization_code;
  const isReusableAuth = !!(authCode && authorization?.reusable);

  const {
    amountInCurrency,
    feesInCurrency,
  } = await resolvePaystackChargeFees(
    supabase,
    amount,
    fees,
    paystackCurrency,
    null,
    paymentProvider,
  );

  const subscriptionAuthTenantId = await resolveTenantIdForFinanceLedger(supabase, {
    tenant_id: null,
    provider_id: providerId,
  });

  // Atomic claim: only one concurrent verify/webhook delivery can mark paid.
  // Subsequent deliveries see status !== pending and skip createSubscription.
  const { data: claimedAuthOrder } = await supabase
    .from("provider_subscription_orders")
    .update({
      status: "paid",
      paystack_reference: reference,
      paid_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("id", orderId)
    .eq("status", "pending")
    .select("id");

  if ((claimedAuthOrder?.length ?? 0) === 0) {
    // Another delivery already claimed, or order never pending. If Paystack sub
    // already exists, stop. Otherwise fall through carefully: still recognize
    // money + ensure local activation, but never create a second Paystack sub.
    if (alreadyHasPaystackSub || orderAlreadyPaid) {
      console.log(
        `[subscription_auth] order ${orderId} claim lost (already settled); skipping createSubscription`,
      );
      const replayedPayment = await recordProviderSubscriptionPayment({
        supabase,
        reference,
        providerId,
        amountMajor: amountInCurrency,
        feesMajor: feesInCurrency,
        planId,
        orderId,
        paymentTransactionType: "charge",
        kind: "subscription_authorization",
        description: "Provider subscription payment",
        tenantIdHint: subscriptionAuthTenantId,
        paymentProvider,
        billingPeriod,
        updateBillingPeriod: false,
      });
      if (replayedPayment.chargeReturned) return;
    const openedPeriod = await openSavedAuthorizationPeriod({
        supabase,
        providerId,
        reference,
        paymentProvider,
        billingPeriod,
      });
      if (openedPeriod.expiresAt) {
        await alignRecognizedSubscriptionTerm(supabase, {
          financeTransactionId: replayedPayment.financeTransactionId,
          recognizedEnd: replayedPayment.termEnd,
          accessEnd: openedPeriod.expiresAt,
        });
      }
      return;
    }
    // Order paid but no Paystack sub yet (prior createSubscription failed) —
    // continue below to retry setup, but guard createSubscription on code.
    console.warn(
      `[subscription_auth] order ${orderId} not pending; retrying local activation / Paystack sync`,
    );
  }

  const { data: existingSubRows, error: existingSubErr } = await supabase
    .from("provider_subscriptions")
    .select("id, status, paystack_subscription_code, plan_id, billing_period, expires_at")
    .eq("provider_id", providerId)
    .order("created_at", { ascending: true })
    .limit(5);

  if (existingSubErr) {
    console.error("Failed to load provider subscription row:", existingSubErr);
    return;
  }

  let subscriptionRowId: string | null = null;
  if (existingSubRows && existingSubRows.length > 0) {
    if (existingSubRows.length > 1) {
      console.warn(
        `[subscription_auth] provider ${providerId} has ${existingSubRows.length} subscription rows; using oldest`,
      );
    }
    const existingSub = existingSubRows[0] as { id: string; status?: string | null };
    subscriptionRowId = String(existingSub.id);
    await supabase
      .from("provider_subscriptions")
      .update(
        authorizationLinkPatch({
          planId,
          billingPeriod,
          authorizationCode: authCode,
          customerCode,
          status: existingSub.status,
        }),
      )
      .eq("id", subscriptionRowId);
  } else {
    const { data: insertedSub, error: insertErr } = await supabase
      .from("provider_subscriptions")
      .insert({
        provider_id: providerId,
        tenant_id: subscriptionAuthTenantId,
        plan_id: planId,
        status: "pending",
        billing_period: billingPeriod,
        auto_renew: false,
        ...(authCode ? { paystack_authorization_code: authCode } : {}),
        paystack_customer_code: customerCode,
        updated_at: new Date().toISOString(),
      })
      .select("id")
      .single();
    if (insertErr || !insertedSub) {
      console.error("Failed to insert provider subscription row:", insertErr);
      return;
    }
    subscriptionRowId = String((insertedSub as { id: string }).id);
  }

  if (!subscriptionRowId) {
    console.error("Could not resolve provider subscription row id");
    return;
  }

  let billingPeriodStartIso = new Date().toISOString();
  const applyActiveSubscriptionUpdate = async (
    extra: Record<string, unknown>,
  ): Promise<void> => {
    await supabase
      .from("provider_subscriptions")
      .update({
        plan_id: planId,
        billing_period: billingPeriod,
        status: "active",
        past_due_since: null,
        billing_period_start: billingPeriodStartIso,
        ...subscriptionActivationFields(paymentProvider, extra),
      })
      .eq("id", subscriptionRowId);
  };

  const applyPendingSyncFailure = async (
    message: string,
    accessEnd: string,
    periodStart: string,
  ): Promise<void> => {
    await supabase
      .from("provider_subscriptions")
      .update({
        plan_id: planId,
        billing_period: billingPeriod,
        status: "active",
        past_due_since: null,
        expires_at: accessEnd,
        billing_period_start: periodStart,
        billing_period_end: accessEnd,
        paystack_sync_pending: true,
        paystack_sync_note: message,
        billing_provider: paymentProvider,
        updated_at: new Date().toISOString(),
      })
      .eq("id", subscriptionRowId);
  };

  const notifySubscriptionActivated = async (): Promise<void> => {
    try {
      const { data: plan } = await supabase
        .from("subscription_plans")
        .select("name")
        .eq("id", planId)
        .maybeSingle();
      const { notifyProviderTeamUsers } = await import("@/lib/notifications/notify-provider-team");
      await notifyProviderTeamUsers(providerId, {
        type: "subscription_update",
        title: "Subscription activated",
        message: `${(plan as { name?: string } | null)?.name ?? "Your subscription"} is active.`,
        data: {
          provider_subscription_order_id: orderId,
          plan_id: planId,
        },
        action_url: "/provider/subscription",
      });
    } catch (notificationError) {
      console.warn("Subscription activation notification failed:", notificationError);
    }
  };

  const activatePeriodBasedSubscription = async (
    syncNote: string | null,
    expiresAtIso: string,
    extra: Record<string, unknown> = {},
  ): Promise<void> => {
    await applyActiveSubscriptionUpdate({
      started_at: new Date().toISOString(),
      expires_at: expiresAtIso,
      billing_period_end: expiresAtIso,
      auto_renew: false,
      ...(syncNote ? { paystack_sync_note: syncNote, paystack_sync_pending: true } : {}),
      ...extra,
    });
  };

  const stopPreviousPaystackSubscription = async (): Promise<"cleared" | "kept" | "none"> => {
    const code = String(
      (existingSubRows?.[0] as { paystack_subscription_code?: string | null } | undefined)
        ?.paystack_subscription_code ?? "",
    ).trim();
    if (!code) return "none";
    const { stopPaystackSubscriptionBeforeClear } = await import(
      "@/lib/subscriptions/provider-billing-merchant"
    );
    return stopPaystackSubscriptionBeforeClear({
      supabase,
      code,
      tenantId: subscriptionAuthTenantId,
      providerId,
    });
  };

  // Recognize the initial authorization charge through the unified idempotent
  // helper. Previously this path posted only payment_transactions and NO
  // finance_transactions, so the first paid month was never recognized as
  // revenue until the next invoice — the helper closes that gap.
  const authorizationPayment = await recordProviderSubscriptionPayment({
    supabase,
    reference,
    providerId,
    amountMajor: amountInCurrency,
    feesMajor: feesInCurrency,
    planId,
    orderId,
    paymentTransactionType: "charge",
    kind: "subscription_authorization",
    description: "Provider subscription payment",
    tenantIdHint: subscriptionAuthTenantId,
    paymentProvider,
    billingPeriod,
    updateBillingPeriod: false,
  });
  if (!authorizationPayment.recorded && !authorizationPayment.alreadyRecorded) {
    throw new Error("subscription payment was not recorded");
  }
  if (authorizationPayment.chargeReturned) return;
  const recognizedMs = authorizationPayment.termEnd
    ? Date.parse(authorizationPayment.termEnd)
    : Number.NaN;
  const paidAt = new Date();
  const chargePeriodEnd =
    Number.isFinite(recognizedMs) && recognizedMs > paidAt.getTime()
      ? new Date(recognizedMs).toISOString()
      : computePaidPeriodExpiresAt(billingPeriod, paidAt);
  const existingAccess = existingSubRows?.[0] as {
    plan_id?: string | null;
    billing_period?: string | null;
    expires_at?: string | null;
  } | undefined;
  const renewalAccess = checkoutRenewalAccess({
    billingPeriod,
    paidAt,
    currentPlanId: existingAccess?.plan_id,
    currentBillingPeriod: existingAccess?.billing_period,
    currentExpiresAt: existingAccess?.expires_at,
    orderPlanId: planId,
    chargePeriodEnd,
  });
  const storedGrant = await rememberCheckoutGrant(supabase, {
    paymentProvider,
    reference,
    granted: renewalAccess,
  });
  const paidAccessEnd = storedGrant.expiresAt;
  billingPeriodStartIso = storedGrant.periodStart;

  if (paymentProvider === "stripe") {
    const stripeCustomerId =
      typeof metadata.stripe_customer_id === "string" ? metadata.stripe_customer_id : null;
    const stripePaymentMethodId =
      typeof metadata.stripe_payment_method_id === "string"
        ? metadata.stripe_payment_method_id
        : null;
    const stripePaystackStop = await stopPreviousPaystackSubscription();
    await applyActiveSubscriptionUpdate({
      auto_renew: Boolean(stripePaymentMethodId),
      started_at: new Date().toISOString(),
      expires_at: paidAccessEnd,
      billing_period_end: paidAccessEnd,
      ...(stripeCustomerId ? { stripe_customer_id: stripeCustomerId } : {}),
      ...(stripePaymentMethodId ? { stripe_payment_method_id: stripePaymentMethodId } : {}),
      ...(stripePaystackStop === "cleared" ? { paystack_subscription_code: null } : {}),
      ...(stripePaystackStop === "kept"
        ? {
            paystack_sync_note:
              "We could not stop automatic billing. Contact support if charges continue.",
          }
        : {}),
    });
    await notifySubscriptionActivated();
    return;
  }

  if (paymentProvider === "flutterwave") {
    const flutterwavePaystackStop = await stopPreviousPaystackSubscription();
    await applyActiveSubscriptionUpdate({
      auto_renew: isReusableAuth,
      started_at: new Date().toISOString(),
      expires_at: paidAccessEnd,
      billing_period_end: paidAccessEnd,
      ...(flutterwavePaystackStop === "cleared" ? { paystack_subscription_code: null } : {}),
      ...(flutterwavePaystackStop === "kept"
        ? {
            paystack_sync_note:
              "We could not stop automatic billing. Contact support if charges continue.",
          }
        : {}),
    });
    await notifySubscriptionActivated();
    return;
  }

  if (!isReusableAuth) {
    console.warn(
      `[subscription_auth] non-reusable authorization for order ${orderId}; activating period-based subscription`,
    );
    const onePeriodPaystackStop = await stopPreviousPaystackSubscription();
    await activatePeriodBasedSubscription(
      onePeriodPaystackStop === "kept"
        ? "We could not stop automatic billing. This card cannot renew automatically. Contact support if charges continue."
        : "Card authorization is not reusable. Subscription activated for one billing period — renew manually or update your card for auto-renew.",
      paidAccessEnd,
      onePeriodPaystackStop === "kept" ? {} : { paystack_subscription_code: null },
    );
    await notifySubscriptionActivated();
    return;
  }

  // Now automatically create the Paystack subscription (once).
  try {
    const existingCodeOnRow = String(
      (
        (existingSubRows?.[0] as { paystack_subscription_code?: string | null } | undefined)
          ?.paystack_subscription_code ?? ""
      ).trim(),
    );
    if (existingCodeOnRow) {
      console.log(
        `[subscription_auth] provider ${providerId} already has paystack_subscription_code; skipping createSubscription`,
      );
      await applyActiveSubscriptionUpdate({
        paystack_subscription_code: existingCodeOnRow,
        auto_renew: true,
        started_at: new Date().toISOString(),
        expires_at: paidAccessEnd,
        billing_period_end: paidAccessEnd,
      });
      await notifySubscriptionActivated();
      return;
    }

    const { createSubscription } = await import("@/lib/payments/paystack-complete");
    const paystackPlanCode =
      billingPeriod === "yearly"
        ? (
            await supabase
              .from("subscription_plans")
              .select("paystack_plan_code_yearly")
              .eq("id", planId)
              .single()
          ).data?.paystack_plan_code_yearly
        : (
            await supabase
              .from("subscription_plans")
              .select("paystack_plan_code_monthly")
              .eq("id", planId)
              .single()
          ).data?.paystack_plan_code_monthly;

    if (paystackPlanCode) {
      const grantMs = Date.parse(paidAccessEnd);
      const subscriptionResponse = await createSubscription(
        {
          customer: customerCode,
          plan: paystackPlanCode,
          authorization: authCode,
          ...(Number.isFinite(grantMs) && grantMs > Date.now()
            ? { start_date: paidAccessEnd }
            : {}),
        },
        { tenantId: subscriptionAuthTenantId },
      );

      const paystackSubscription = subscriptionResponse.data;

      const paystackNextMs = paystackSubscription?.next_payment_date
        ? Date.parse(paystackSubscription.next_payment_date)
        : Number.NaN;
      const accessEnd =
        Number.isFinite(paystackNextMs) &&
        paystackNextMs > Date.now() &&
        (!Number.isFinite(grantMs) || paystackNextMs > grantMs)
          ? new Date(paystackNextMs).toISOString()
          : paidAccessEnd;
      await applyActiveSubscriptionUpdate({
        paystack_subscription_code: paystackSubscription?.subscription_code,
        next_payment_date: accessEnd,
        started_at: new Date().toISOString(),
        expires_at: accessEnd,
        billing_period_end: accessEnd,
        auto_renew: true,
      });
      await alignRecognizedSubscriptionTerm(supabase, {
        financeTransactionId: authorizationPayment.financeTransactionId,
        recognizedEnd: paidAccessEnd,
        accessEnd,
      });
    } else {
      await activatePeriodBasedSubscription(null, paidAccessEnd);
    }

    await notifySubscriptionActivated();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("Failed to create Paystack subscription after authorization:", err);
    await applyPendingSyncFailure(
      `We could not finish setting up automatic billing (${msg}). Payment was recorded — if your plan does not activate soon, contact support.`,
      paidAccessEnd,
      billingPeriodStartIso,
    );
  }
}

// ─── Pay remaining balance (deposit-only bookings) ───────────────────────────

async function handleBookingRemainingSuccess(
  payload: {
    reference: string;
    metadata: any;
    amount: any;
    fees: any;
    currency?: string;
    customer: any;
    paymentProvider?: "paystack" | "stripe" | "flutterwave";
  },
  supabase: SupabaseClient,
) {
  const paymentProvider = payload.paymentProvider ?? "paystack";
  const { reference, metadata, amount, fees, customer } = payload;
  const bookingId = metadata.booking_id as string;

  const { data: booking, error: bookingError } = await supabase
    .from("bookings")
    .select("*")
    .eq("id", bookingId)
    .single();
  if (bookingError || !booking) {
    // B2: pay-remaining success with unknown booking. Money was taken, so
    // throw to force Paystack retry rather than silently returning 200.
    const err = new Error(
      `pay-remaining charge.success: booking ${bookingId} not found (reference=${reference})`
    );
    (err as Error & { cause?: unknown }).cause = bookingError ?? null;
    throw err;
  }
  const bookingData = booking as ChargeBookingRow;
  const providerId = bookingData.provider_id ?? null;

  const payRemainingFinanceTenantId = await resolveTenantIdForFinanceLedger(supabase, {
    tenant_id: bookingData.tenant_id as string | null | undefined,
    provider_id: bookingData.provider_id as string | null | undefined,
  });

  const {
    amountInCurrency,
    feesInCurrency,
    feeSource: payRemainingFeeSource,
  } = await resolvePaystackChargeFees(
    supabase,
    amount,
    fees,
    paystackChargeCurrency(payload, bookingData.currency),
    typeof (payload as { channel?: string }).channel === "string"
      ? (payload as { channel?: string }).channel
      : null,
    paymentProvider,
  );

  let payRemainVerifiedPending: Record<string, unknown> | null = null;
  if (ONLINE_VERIFY_PROVIDERS.has(paymentProvider)) {
    const payRemainVerified = await verifyBookingCharge({
      supabase,
      bookingId,
      reference: String(reference),
      amountSmallest: amount || 0,
      chargeCurrency: null,
      tenantId: payRemainingFinanceTenantId,
      bookingPaymentReference:
        typeof bookingData.payment_reference === "string" ? bookingData.payment_reference : null,
      bookingCurrency: typeof bookingData.currency === "string" ? bookingData.currency : null,
      psp: paymentProvider,
    });
    if (payRemainVerified.ok === false) {
      console.error("[pay-remaining] charge rejected:", payRemainVerified.reason, reference);
      slackNotifyUnrecognizedPayments({
        tenantId: payRemainingFinanceTenantId,
        count: 1,
        amountMajor: amountInCurrency,
        currency: typeof bookingData.currency === "string" ? bookingData.currency : null,
        source: `${paymentProvider}_webhook:booking_remaining:${payRemainVerified.reason}`,
      });
      return;
    }
    payRemainVerifiedPending = payRemainVerified.pendingPayment as Record<string, unknown>;
  }

  const payRemainMeta =
    metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? (metadata as Record<string, unknown>)
      : null;
  const stripePiId =
    paymentProvider === "stripe" &&
    typeof payRemainMeta?.stripe_payment_intent_id === "string"
      ? payRemainMeta.stripe_payment_intent_id.trim()
      : "";
  const bookingPaymentProviderId =
    paymentProvider === "stripe" && stripePiId ? stripePiId : reference;

  if (isMoneyTerminalBookingStatus(bookingData.status)) {
    const { data: recorded } = await supabase
      .from("booking_payments")
      .select("id")
      .eq("booking_id", bookingId)
      .eq("payment_provider_id", bookingPaymentProviderId)
      .maybeSingle();
    if (!recorded) {
      await handleLateChargeSuccessOnTerminalBooking(supabase, {
        bookingId,
        bookingStatus: String(bookingData.status),
        tenantId: payRemainingFinanceTenantId,
        reference: String(reference),
        paymentProvider,
        amountMajor: amountInCurrency,
        currency:
          typeof bookingData.currency === "string"
            ? bookingData.currency
            : paystackChargeCurrency(payload, bookingData.currency),
      });
    }
    return;
  }

  const payRemainPendingMeta =
    payRemainVerifiedPending?.metadata &&
    typeof payRemainVerifiedPending.metadata === "object" &&
    !Array.isArray(payRemainVerifiedPending.metadata)
      ? (payRemainVerifiedPending.metadata as Record<string, unknown>)
      : {};
  const payRemainIsDeposit = isDepositFromPendingPaymentMetadata(payRemainVerifiedPending);
  const payRemainPaymentOption = String(
    payRemainPendingMeta.payment_option ?? bookingData.payment_option ?? "full",
  );
  const payRemainRequiresDeposit = Boolean(
    payRemainPendingMeta.requires_deposit ?? payRemainIsDeposit,
  );

  const { data: existingBookingPayment } = await supabase
    .from("booking_payments")
    .select("id")
    .eq("payment_provider", paymentProvider)
    .eq("payment_provider_id", bookingPaymentProviderId)
    .maybeSingle();

  let payRemainingSourcePaymentId: string | null = existingBookingPayment?.id
    ? String(existingBookingPayment.id)
    : null;

  const incrementalTipFromMeta = Math.max(
    0,
    Number(
      payRemainMeta?.tip_amount ??
        (metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>).tip_amount : 0) ??
        0,
    ),
  );
  if (!existingBookingPayment) {
    const railLabel = onlineGatewayRailLabel(paymentProvider);
    const recordedRemain = await recordGatewayBookingPayment(supabase, paymentProvider, {
      bookingId,
      tenantId: payRemainingFinanceTenantId,
      reference,
      amountMajor: amountInCurrency,
      source: `${paymentProvider}_webhook_pay_remaining`,
      notes: payRemainIsDeposit
        ? `Deposit paid via ${railLabel}. Ref: ${reference}`
        : `Remaining balance paid via ${railLabel}. Ref: ${reference}`,
      currency:
        typeof bookingData.currency === "string" ? bookingData.currency : paystackChargeCurrency(payload),
      paymentOption: payRemainPaymentOption,
      requiresDeposit: payRemainRequiresDeposit,
      metadata: payRemainMeta,
    });
    if (recordedRemain.ok === false) {
      console.error("Pay-remaining: booking_payments insert failed", recordedRemain);
      throw new Error(
        `pay-remaining booking_payments insert failed for ${reference}: ${"reason" in recordedRemain ? recordedRemain.reason : "unknown"}`,
      );
    }
    payRemainingSourcePaymentId = recordedRemain.bookingPaymentId;
  } else {
    console.log(`Pay-remaining payment ${reference} already recorded — checking ledger (idempotent retry).`);
  }

  const payRemainFinancials = bookingFinancialsFromDb(
    bookingData as Record<string, unknown>,
    payRemainVerifiedPending as Parameters<typeof bookingFinancialsFromDb>[1] | undefined,
  );
  let ledgerBaseTip = payRemainFinancials.tipAmount;
  if (incrementalTipFromMeta > 0) {
    if (!payRemainingSourcePaymentId) {
      throw new Error(
        `pay-remaining charge.success: tip ${incrementalTipFromMeta} has no booking payment row (reference=${reference})`,
      );
    }
    const { applyBookingPaymentTip } = await import("@/lib/bookings/increment-booking-tip");
    const { bookingLevelTip } = await applyBookingPaymentTip(
      supabase,
      bookingId,
      payRemainingSourcePaymentId,
      incrementalTipFromMeta,
    );
    ledgerBaseTip = bookingLevelTip;
  }
  const walletAmountFromMeta = payRemainFinancials.walletAmountFromMeta;
  let giftCardAmountFromMeta = payRemainFinancials.giftCardAmountFromMeta;
  if (giftCardAmountFromMeta > 0) {
    try {
      const { data: captureResult, error: giftCaptureError } = await supabase.rpc(
        "capture_gift_card_redemption",
        {
          p_booking_id: bookingId,
        },
      );
      if (giftCaptureError) throw giftCaptureError;
      if (giftCardCaptureAnswer(captureResult) === "absent") {
        giftCardAmountFromMeta = 0;
        await supabase
          .from("booking_payments")
          .delete()
          .eq("booking_id", bookingId)
          .eq("payment_provider", "gift_card")
          .eq("status", "pending");
        await supabase
          .from("bookings")
          .update({
            gift_card_id: null,
            gift_card_amount: 0,
            payment_status: "partially_paid",
          })
          .eq("id", bookingId);
      } else if (giftCardCaptureAnswer(captureResult) === "unknown") {
        const { rememberGiftCaptureStillDue } = await import(
          "@/lib/bookings/rollback-collectible-split-leg"
        );
        await rememberGiftCaptureStillDue(
          supabase,
          bookingId,
          (bookingData.tenant_id as string | null | undefined) ?? null,
        );
      }
    } catch (giftCaptureErr) {
      const giftCaptureMessage =
        giftCaptureErr instanceof Error ? giftCaptureErr.message : String(giftCaptureErr);
      console.error("[pay-remaining] gift card capture failed:", giftCaptureErr);
      if (/expired|no longer active/i.test(giftCaptureMessage)) {
        giftCardAmountFromMeta = 0;
        await supabase
          .from("booking_payments")
          .delete()
          .eq("booking_id", bookingId)
          .eq("payment_provider", "gift_card")
          .eq("status", "pending");
        await supabase
          .from("bookings")
          .update({
            gift_card_id: null,
            gift_card_amount: 0,
            payment_status: "partially_paid",
          })
          .eq("id", bookingId);
      } else {
        const { rememberGiftCaptureStillDue } = await import(
          "@/lib/bookings/rollback-collectible-split-leg"
        );
        await rememberGiftCaptureStillDue(
          supabase,
          bookingId,
          (bookingData.tenant_id as string | null | undefined) ?? null,
        );
      }
    }
  }

  const taxAmount = payRemainFinancials.taxAmount;
  const travelFee = payRemainFinancials.travelFee;
  const serviceFeeAmount = payRemainFinancials.serviceFeeAmount;
  const bookingTotal = Number(bookingData.total_amount || 0);

  const ledger = await recordBookingOnlineChargeLedger(supabase, {
    bookingId,
    reference,
    provider: paymentProvider,
    amountMajor: amountInCurrency,
    feesMajor: feesInCurrency,
    feeSource: payRemainingFeeSource,
    walletAmountApplied: walletAmountFromMeta,
    giftCardAmountApplied: giftCardAmountFromMeta,
    customerEmail: customer?.email ?? null,
    sourcePaymentId: payRemainingSourcePaymentId,
    incrementalTipAmount: incrementalTipFromMeta > 0 ? incrementalTipFromMeta : undefined,
    bookingLevelAmountOverrides: {
      tip: ledgerBaseTip,
      tax: taxAmount,
      travel: travelFee,
      platformFee: serviceFeeAmount,
    },
    isDeposit: payRemainIsDeposit,
    descriptions: {
      payment: payRemainIsDeposit
        ? `Deposit for booking ${bookingData.booking_number}`
        : `Remaining balance for booking ${bookingData.booking_number}`,
      providerEarnings: payRemainIsDeposit
        ? `Provider earnings (deposit) for booking ${bookingData.booking_number}`
        : `Provider earnings (remaining balance) for booking ${bookingData.booking_number}`,
    },
    paymentTransactionType: "charge",
    auditLegStyle: "paystack_pay_remaining",
    metadata: {
      payment_type: "booking_remaining",
      paystack_reference: reference,
      customer_code: customer?.customer_code ?? null,
    },
  });
  if (ledger.ok === false) {
    throw ledger.error ?? new Error(`Failed to record pay-remaining finance ledger: ${ledger.reason}`);
  }
  await completeWalletGiftSyntheticPayments(supabase, bookingId, {
    paymentLegSuffix: `:remaining:${String(reference)}`,
  });
  if (ledger.skipped) {
    await syncBookingAfterPaystackSuccess(supabase, bookingId, {
      paymentReference: reference,
      paymentProvider,
    });
    return;
  }

  await syncBookingAfterPaystackSuccess(supabase, bookingId, {
    paymentReference: reference,
    paymentProvider,
  });

  const payRemainRegion = payRemainingFinanceTenantId
    ? await getTenantRegionConfig(payRemainingFinanceTenantId)
    : null;
  const payRemainCurrency =
    (typeof bookingData.currency === "string" && bookingData.currency) ||
    payRemainRegion?.defaultCurrency ||
    LAST_RESORT_CURRENCY;
  const payRemainLocale = getTenantLocaleTagFromRegionConfig(payRemainRegion);
  const payRemainFormatted = new Intl.NumberFormat(payRemainLocale, {
    style: "currency",
    currency: payRemainCurrency,
  }).format(amountInCurrency);

  try {
    const { sendToUser } = await import("@/lib/notifications/onesignal");
    await sendToUser(
      bookingData.customer_id,
      {
        title: "Payment Confirmed",
        message: payRemainIsDeposit
          ? `Your deposit of ${payRemainFormatted} for booking ${bookingData.booking_number} has been paid.`
          : `Your remaining balance of ${payRemainFormatted} for booking ${bookingData.booking_number} has been paid.`,
        data: { type: "payment_success", booking_id: bookingId },
        url: `/account-settings/bookings`,
      },
      ["push"],
      { appType: "customer" }
    );
    const { data: providerRow } = await supabase
      .from("providers")
      .select("user_id, receipt_auto_send")
      .eq("id", providerId)
      .single();
    const providerUserId = (providerRow as { user_id?: string } | null)?.user_id;
    if (providerUserId) {
      await sendToUser(
        providerUserId,
        {
          title: payRemainIsDeposit ? "Deposit Paid" : "Remaining Balance Paid",
          message: payRemainIsDeposit
            ? `Deposit for booking ${bookingData.booking_number} has been paid.`
            : `Remaining balance for booking ${bookingData.booking_number} has been paid.`,
          data: { type: "booking_payment", booking_id: bookingId },
          url: `/provider/bookings/${bookingId}`,
        },
        ["push"],
        { appType: "provider" }
      );
    }

    // The booking is now fully paid — auto-email the customer their receipt
    // when the provider has `receipt_auto_send` enabled (default on). Guarded by
    // the pay-remaining idempotency check above, so it fires exactly once.
    const payRemainReceiptAutoSend =
      (providerRow as { receipt_auto_send?: boolean | null } | null)?.receipt_auto_send !== false;
    if (payRemainReceiptAutoSend && bookingData.customer_id) {
      try {
        const { notifyReceiptSent } = await import("@/lib/notifications/notification-service");
        await notifyReceiptSent(bookingId, bookingTotal, new Date(), ["email"]);
      } catch (receiptError) {
        console.error("Error auto-sending pay-remaining booking receipt:", receiptError);
      }
    }
  } catch (notifError) {
    console.error("Error sending pay-remaining notifications:", notifError);
  }
}

// ─── Additional Charges ──────────────────────────────────────────────────────

async function handleAdditionalChargeSuccess(
  payload: {
    reference: string;
    metadata: any;
    amount: any;
    fees: any;
    currency?: string;
    customer: any;
    paymentProvider?: "paystack" | "stripe" | "flutterwave";
  },
  supabase: SupabaseClient,
) {
  const paymentProvider = payload.paymentProvider ?? "paystack";
  const { reference, metadata, amount, fees, customer } = payload;

  const bookingId = metadata.booking_id as string;
  const chargeId = metadata.additional_charge_id as string;

  const { data: booking, error: additionalBookingError } = await supabase
    .from("bookings")
    .select("*")
    .eq("id", bookingId)
    .single();
  if (!booking) {
    // B2: additional-charge success but booking is gone. Throw so Paystack retries.
    const err = new Error(
      `additional-charge.success: booking ${bookingId} not found (reference=${reference}, charge=${chargeId})`
    );
    (err as Error & { cause?: unknown }).cause = additionalBookingError ?? null;
    throw err;
  }
  const bookingData = booking as ChargeBookingRow;
  const providerId = bookingData.provider_id ?? null;

  const additionalChargeFinanceTenantId = await resolveTenantIdForFinanceLedger(supabase, {
    tenant_id: bookingData.tenant_id as string | null | undefined,
    provider_id: bookingData.provider_id as string | null | undefined,
  });

  const { data: charge } = await supabase
    .from("additional_charges")
    .select("*")
    .eq("id", chargeId)
    .eq("booking_id", bookingId)
    .single();

  if (!charge) {
    const err = new Error(
      `additional-charge.success: charge ${chargeId} not found for booking ${bookingId} (reference=${reference})`
    );
    throw err;
  }
  if ((charge as { status?: string }).status === "paid") {
    const { data: sameReference } = await supabase
      .from("payment_transactions")
      .select("id")
      .eq("reference", reference)
      .eq("booking_id", bookingId)
      .limit(1);
    if ((sameReference ?? []).length > 0) {
      await settleAdditionalChargeOnBooking(supabase, bookingId, chargeId);
      try {
        const { notifyAdditionalChargePaid } = await import(
          "@/lib/notifications/notify-additional-charge-paid"
        );
        await notifyAdditionalChargePaid(supabase, chargeId);
      } catch {
        /* best-effort */
      }
      return;
    }
    const { data: otherChargePayments } = await supabase
      .from("payment_transactions")
      .select("id")
      .eq("booking_id", bookingId)
      .eq("transaction_type", "additional_charge")
      .filter("metadata->>additional_charge_id", "eq", chargeId)
      .limit(1);
    const { data: otherChargeFinance } = await supabase
      .from("finance_transactions")
      .select("id")
      .eq("booking_id", bookingId)
      .eq("transaction_type", "provider_earnings")
      .ilike("description", `%${chargeId}%`)
      .limit(1);
    const settledBySomeoneElse =
      (otherChargePayments ?? []).length > 0 || (otherChargeFinance ?? []).length > 0;
    if (settledBySomeoneElse) {
      const capturedMajor = convertFromSmallestUnit(
        amount || 0,
        paystackChargeCurrency(payload, bookingData.currency),
      );
      if (capturedMajor > 0.009) {
        try {
          const { refundGatewayCharge } = await import("@/lib/payments/refund-gateway-charge");
          await refundGatewayCharge({
            reference: String(reference),
            amountMajor: capturedMajor,
            currency: String(bookingData.currency || "ZAR"),
            tenantId: additionalChargeFinanceTenantId,
            reason: `Additional charge ${chargeId} was already paid`,
            idempotencyKey: `additional-charge-duplicate:${chargeId}:${reference}`,
            fallbackProvider: paymentProvider,
          });
        } catch (refundErr) {
          console.error("[additional-charge] duplicate capture refund failed:", refundErr);
          throw refundErr;
        }
      }
    }
    return;
  }

  if (ONLINE_VERIFY_PROVIDERS.has(paymentProvider)) {
    const addChargeVerified = await verifyBookingCharge({
      supabase,
      bookingId,
      reference: String(reference),
      amountSmallest: amount || 0,
      chargeCurrency: null,
      tenantId: additionalChargeFinanceTenantId,
      bookingPaymentReference:
        typeof bookingData.payment_reference === "string" ? bookingData.payment_reference : null,
      bookingCurrency: typeof bookingData.currency === "string" ? bookingData.currency : null,
      psp: paymentProvider,
    });
    if (addChargeVerified.ok === false) {
      console.error("[additional-charge] charge rejected:", addChargeVerified.reason, reference);
      slackNotifyUnrecognizedPayments({
        tenantId: additionalChargeFinanceTenantId,
        count: 1,
        source: `${paymentProvider}_webhook:additional_charge:${addChargeVerified.reason}`,
      });
      return;
    }
  }

  const walletAmountFromMeta = Number(metadata?.wallet_amount_applied ?? 0);
  let giftCardAmountFromMeta = Number(metadata?.gift_card_amount_applied ?? 0);
  if (giftCardAmountFromMeta > 0) {
    try {
      const { data: captureResult, error: giftCaptureError } = await supabase.rpc(
        "capture_gift_card_redemption",
        { p_booking_id: bookingId },
      );
      if (giftCaptureError) throw giftCaptureError;
      if (giftCardCaptureAnswer(captureResult) === "absent") {
        giftCardAmountFromMeta = 0;
        await supabase
          .from("booking_payments")
          .delete()
          .eq("booking_id", bookingId)
          .eq("payment_provider", "gift_card")
          .eq("status", "pending");
        await supabase
          .from("bookings")
          .update({
            gift_card_id: null,
            gift_card_amount: 0,
            payment_status: "partially_paid",
          })
          .eq("id", bookingId);
      } else if (giftCardCaptureAnswer(captureResult) === "unknown") {
        const { rememberGiftCaptureStillDue } = await import(
          "@/lib/bookings/rollback-collectible-split-leg"
        );
        await rememberGiftCaptureStillDue(
          supabase,
          bookingId,
          (bookingData.tenant_id as string | null | undefined) ?? null,
        );
      }
    } catch (giftCaptureErr) {
      const giftCaptureMessage =
        giftCaptureErr instanceof Error ? giftCaptureErr.message : String(giftCaptureErr);
      console.error("[additional-charge] gift card capture failed:", giftCaptureErr);
      if (/expired|no longer active/i.test(giftCaptureMessage)) {
        giftCardAmountFromMeta = 0;
        await supabase
          .from("booking_payments")
          .delete()
          .eq("booking_id", bookingId)
          .eq("payment_provider", "gift_card")
          .eq("status", "pending");
        await supabase
          .from("bookings")
          .update({
            gift_card_id: null,
            gift_card_amount: 0,
            payment_status: "partially_paid",
          })
          .eq("id", bookingId);
      } else {
        const { rememberGiftCaptureStillDue } = await import(
          "@/lib/bookings/rollback-collectible-split-leg"
        );
        await rememberGiftCaptureStillDue(
          supabase,
          bookingId,
          (bookingData.tenant_id as string | null | undefined) ?? null,
        );
      }
    }
  }

  const additionalChargeCurrency = paystackChargeCurrency(payload, bookingData.currency);
  const {
    amountInCurrency,
    feesInCurrency,
    netAmount,
  } = await resolvePaystackChargeFees(
    supabase,
    amount,
    fees,
    additionalChargeCurrency,
    typeof (payload as { channel?: string }).channel === "string"
      ? (payload as { channel?: string }).channel
      : null,
    paymentProvider,
  );
  const chargeAmountMajor = roundCurrency(
    Number((charge as { amount?: number }).amount ?? 0),
    additionalChargeCurrency,
  );
  const totalEconomicAmount =
    chargeAmountMajor > 0
      ? chargeAmountMajor
      : addMoney(
          addMoney(amountInCurrency, walletAmountFromMeta, additionalChargeCurrency),
          giftCardAmountFromMeta,
          additionalChargeCurrency,
        );

  const commissionRate = await resolveCommissionPercentageForBooking(supabase, {
    bookingId,
    tenantId: bookingData.tenant_id ?? additionalChargeFinanceTenantId ?? null,
    providerId,
  });
  const platformCommission =
    commissionRate > 0 ? percentOf(totalEconomicAmount, commissionRate, additionalChargeCurrency) : 0;
  const providerEarnings = subtractMoney(totalEconomicAmount, platformCommission, additionalChargeCurrency);

  const { error: paymentTxInsertError } = await supabase.from("payment_transactions").insert({
    booking_id: bookingId,
    reference,
    amount: amountInCurrency,
    fees: feesInCurrency,
    net_amount: netAmount,
    currency: additionalChargeCurrency,
    status: "success",
    provider: paymentProvider,
    transaction_type: "additional_charge",
    metadata: {
      additional_charge_id: chargeId,
      customer_email: customer?.email,
    },
    created_at: new Date().toISOString(),
  });
  if (paymentTxInsertError && paymentTxInsertError.code !== "23505") {
    throw paymentTxInsertError;
  }
  // Only the call that flips the charge to paid writes the ledger, so a retry after a
  // recorded payment whose settlement failed finishes the job without double-posting.
  const settlement = await settleAdditionalChargeOnBooking(supabase, bookingId, chargeId);
  if (settlement.alreadySettled) {
    if (!paymentTxInsertError) {
      console.error(
        `[additional-charge] ${reference} captured after charge ${chargeId} was already settled by another path; review for refund`,
      );
    } else {
      console.log(`Additional charge payment ${reference} was settled concurrently`);
    }
    try {
      const { notifyAdditionalChargePaid } = await import(
        "@/lib/notifications/notify-additional-charge-paid"
      );
      await notifyAdditionalChargePaid(supabase, chargeId);
    } catch {
      /* best-effort */
    }
    return;
  }

  const heldSuffix = `:additional:${chargeId}`;
  const { data: heldTenderRows } = await supabase
    .from("booking_payments")
    .select("id, payment_provider")
    .eq("booking_id", bookingId)
    .in("payment_provider", ["wallet", "gift_card"])
    .like("payment_provider_id", `%${heldSuffix}`);
  const heldWalletPaymentId =
    (heldTenderRows ?? []).find((row) => (row as { payment_provider?: string }).payment_provider === "wallet") as
      | { id?: string }
      | undefined;
  const heldGiftPaymentId =
    (heldTenderRows ?? []).find((row) => (row as { payment_provider?: string }).payment_provider === "gift_card") as
      | { id?: string }
      | undefined;
  const walletTenderId = heldWalletPaymentId?.id ? String(heldWalletPaymentId.id) : null;
  const giftTenderId = heldGiftPaymentId?.id ? String(heldGiftPaymentId.id) : null;

  const addlFinanceNow = new Date().toISOString();
  await supabase.from("finance_transactions").insert({
    booking_id: bookingId,
    provider_id: providerId,
    tenant_id: additionalChargeFinanceTenantId,
    source_payment_id: walletTenderId ?? giftTenderId,
    transaction_type: "additional_charge_payment",
    amount: totalEconomicAmount,
    currency: additionalChargeCurrency,
    fees: feesInCurrency,
    commission: platformCommission,
    net: platformCommission,
    description: `Additional charge payment for booking ${bookingData.booking_number}`,
    metadata: {
      reference,
      fee_source:
        paymentProvider === "stripe"
          ? "stripe"
          : paymentProvider === "flutterwave"
            ? "flutterwave"
            : "paystack",
      fee_journaled: feesInCurrency,
      additional_charge_id: chargeId,
    },
    created_at: addlFinanceNow,
  });

  await supabase.from("finance_transactions").insert({
    booking_id: bookingId,
    provider_id: providerId,
    tenant_id: additionalChargeFinanceTenantId,
    source_payment_id: walletTenderId ?? giftTenderId,
    transaction_type: "provider_earnings",
    amount: providerEarnings,
    fees: 0,
    commission: 0,
    net: providerEarnings,
    currency: additionalChargeCurrency,
    description: `Provider earnings (additional charge) for booking ${bookingData.booking_number}`,
    created_at: addlFinanceNow,
  });

  if (walletAmountFromMeta > 0) {
    await supabase.from("finance_transactions").insert({
      booking_id: bookingId,
      provider_id: providerId,
      tenant_id: additionalChargeFinanceTenantId,
      source_payment_id: walletTenderId,
      transaction_type: "wallet_payment",
      amount: walletAmountFromMeta,
      currency: additionalChargeCurrency,
      fees: 0,
      commission: 0,
      net: walletAmountFromMeta,
      description: `Wallet (additional charge split) ref ${reference} charge ${chargeId}`,
      created_at: addlFinanceNow,
    });
  }
  if (giftCardAmountFromMeta > 0) {
    await supabase.from("finance_transactions").insert({
      booking_id: bookingId,
      provider_id: providerId,
      tenant_id: additionalChargeFinanceTenantId,
      source_payment_id: giftTenderId,
      transaction_type: "gift_card_payment",
      amount: giftCardAmountFromMeta,
      currency: additionalChargeCurrency,
      fees: 0,
      commission: 0,
      net: giftCardAmountFromMeta,
      description: `Gift card (additional charge split) ref ${reference} charge ${chargeId}`,
      created_at: addlFinanceNow,
    });
    await supabase.from("finance_transactions").insert({
      booking_id: bookingId,
      provider_id: providerId,
      tenant_id: additionalChargeFinanceTenantId,
      transaction_type: "gift_card_liability_reduction",
      amount: giftCardAmountFromMeta,
      currency: additionalChargeCurrency,
      fees: 0,
      commission: 0,
      net: -giftCardAmountFromMeta,
      description: `Gift card liability reduction (additional charge split) ref ${reference} charge ${chargeId}`,
      created_at: addlFinanceNow,
    });
  }

  await completeWalletGiftSyntheticPayments(supabase, bookingId, {
    paymentLegSuffix: heldSuffix,
  });

  await supabase.from("payments")
    .update({
      status: "paid",
      payment_provider: paymentProvider,
      payment_provider_transaction_id: reference,
      processed_at: new Date().toISOString(),
      payment_provider_response: { ...payload },
    })
    .eq("booking_id", bookingId)
    .eq("payment_provider", paymentProvider)
    .eq("payment_provider_transaction_id", reference);

  // Create booking_payments row for ledger parity with walk-in mark-paid flow
  const { error: additionalBpError } = await supabase.from("booking_payments").insert({
    booking_id: bookingId,
    amount: amountInCurrency,
    currency: additionalChargeCurrency,
    payment_method: "card",
    payment_provider: paymentProvider,
    payment_provider_id: reference,
    payment_provider_data: {
      additional_charge_id: chargeId,
      paystack_reference: reference,
      paystack_fees: feesInCurrency,
    },
    status: "completed",
    notes: `Additional charge payment via Paystack (${(charge as { description?: string }).description || "add-on"})`,
    created_by: bookingData.customer_id,
    ...(bookingData.tenant_id ? { tenant_id: bookingData.tenant_id } : {}),
  });
  if (additionalBpError && additionalBpError.code !== "23505") {
    throw additionalBpError;
  }

  await supabase.from("booking_events").insert({
    booking_id: bookingId,
    event_type: "additional_payment_paid",
    event_data: { charge_id: chargeId, reference, amount: amountInCurrency },
    created_by: bookingData.customer_id,
  });

  try {
    const { notifyAdditionalChargePaid } = await import(
      "@/lib/notifications/notify-additional-charge-paid"
    );
    await notifyAdditionalChargePaid(supabase, chargeId);
  } catch (notifErr) {
    console.warn("[additional-charge-webhook] notification failed:", notifErr);
  }

  try {
    const { trackAdditionalChargePaidServer } = await import(
      "@/lib/analytics/amplitude/track-additional-charge-paid-server"
    );
    await trackAdditionalChargePaidServer({
      reference,
      bookingId,
      chargeId,
      amount: totalEconomicAmount,
      currency: bookingData.currency,
      customerId: bookingData.customer_id,
      paymentMethod: "card",
      paymentProvider,
    });
  } catch (analyticsErr) {
    console.error("[Amplitude] Failed to track additional_charge_paid:", analyticsErr);
  }
}

async function handleAdditionalChargeFailed(
  payload: {
    reference: string;
    metadata: any;
    message: any;
    gateway_response: any;
    paymentProvider?: "paystack" | "stripe" | "flutterwave";
  },
  supabase: SupabaseClient,
) {
  const paymentProvider = payload.paymentProvider ?? "paystack";
  const { reference, metadata, message, gateway_response } = payload;
  const bookingId = metadata.booking_id as string;
  const chargeId = metadata.additional_charge_id as string;

  const { data: booking } = await supabase
    .from("bookings")
    .select("*")
    .eq("id", bookingId)
    .single();
  if (!booking) return;
  const bookingData = booking as ChargeBookingRow;
  const walletApplied = Number(metadata?.wallet_amount_applied ?? 0);
  const giftApplied = Number(metadata?.gift_card_amount_applied ?? 0);
  if ((walletApplied > 0.009 || giftApplied > 0.009) && bookingData.customer_id && chargeId) {
    const { rollbackCollectibleSplitLeg } = await import(
      "@/lib/bookings/rollback-collectible-split-leg"
    );
    await rollbackCollectibleSplitLeg(supabase, {
      bookingId,
      customerId: bookingData.customer_id,
      currency: String(metadata?.currency || bookingData.currency || "ZAR"),
      tenantId: bookingData.tenant_id ?? null,
      providerId: String(bookingData.provider_id ?? ""),
      walletAmountToReverse: walletApplied,
      giftCardAmountToReverse: giftApplied,
      paymentLegSuffix: `:additional:${chargeId}`,
      idempotencyKey: `additional_charge_rollback:${chargeId}:${reference}`,
    });
  }

  await supabase.from("payment_transactions").insert({
    booking_id: bookingId,
    reference,
    amount: 0,
    fees: 0,
    net_amount: 0,
    currency: String(metadata?.currency || bookingData.currency || "ZAR").trim().toUpperCase(),
    status: "failed",
    provider: paymentProvider,
    transaction_type: "additional_charge",
    metadata: {
      additional_charge_id: chargeId,
      failure_reason: message || gateway_response || "paystack_charge_failed",
    },
    created_at: new Date().toISOString(),
  });

  await supabase.from("payments")
    .update({
      status: "failed",
      payment_provider: paymentProvider,
      payment_provider_transaction_id: reference,
      failed_at: new Date().toISOString(),
      failure_reason: message || gateway_response || "paystack_charge_failed",
      payment_provider_response: { ...payload },
    })
    .eq("booking_id", bookingId)
    .eq("payment_provider", paymentProvider)
    .eq("payment_provider_transaction_id", reference);

  await supabase.from("booking_events").insert({
    booking_id: bookingId,
    event_type: "additional_payment_failed",
    event_data: { charge_id: chargeId, reference },
    created_by: bookingData.customer_id,
  });

  try {
    const { sendToUser } = await import("@/lib/notifications/onesignal");
    await sendToUser(
      bookingData.customer_id,
      {
        title: "Additional Payment Failed",
        message: `Your additional payment could not be processed. Please try again.`,
        data: {
          type: "additional_payment_failed",
          booking_id: bookingId,
          charge_id: chargeId,
        },
        url: `/account-settings/bookings/${bookingId}`,
      },
      ["push"],
      { appType: "customer" }
    );
  } catch (notifError) {
    console.error("Error sending additional charge failure notification:", notifError);
  }
}
