/**
 * Finalize a custom-offer payment.
 *
 * Single source of truth for "customer paid for a custom offer → create the booking
 * and all bookkeeping rows". Called from:
 *   - Paystack `charge.success` webhook
 *   - Paystack `transaction/verify` short-circuit
 *   - The zero-Paystack path in `POST /api/me/custom-offers/:id/pay` when the
 *     offer is fully covered by wallet + gift card (+ loyalty discount)
 *
 * Idempotent on `(offer_id, payment_reference)`. Tolerates split tenders:
 *   amount_paid (cashCollected) = paystackAmount + walletAmount + giftCardAmount
 *   bookings.total_amount = cashCollected for full payments; coTotalAmount for deposit payments
 *   loyaltyDiscountAmount is stored in bookings.loyalty_discount_amount — NOT added to total_amount
 *   Persist membership on the booking row from metadata: membership_discount_amount,
 *   membership_plan_id (salon plan), membership_id (platform memberships.id when platform tier wins).
 *
 * Caller MUST pass an admin-scoped Supabase client (service_role).
 */
import { bookingGiftVoidOutcome, giftCardCaptureAnswer } from "@/lib/bookings/gift-value-still-due";
import type { SupabaseClient } from "@supabase/supabase-js";
import { convertFromSmallestUnit } from "@/lib/payments/paystack";
import { addMoney, percentOf, subtractMoney } from "@beautonomi/utils";
import { providerVatSnapshotColumns, resolveProviderVat } from "@/lib/tax/resolve-provider-vat";
import { resolveTenantIdForFinanceLedger } from "@/lib/finance/resolve-tenant-id-for-ledger";
import { resolveCommissionPercentageForBooking } from "@/lib/finance/resolve-commission-percentage-for-booking";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import {
  completeWalletGiftSyntheticPayments,
  ensureWalletGiftBookingPayments,
} from "@/lib/bookings/ensure-wallet-gift-booking-payments";
import { recordLoyaltyRedemption } from "@/lib/loyalty/record-redemption";
import { patchCustomOfferMessageAttachments } from "@/lib/custom-offers/sync-offer-message-attachments";
import { slackNotifyCustomOfferFinalizeFailed } from "@/lib/integrations/slack/ops-triggers";
import { resolveCustomerProviderConversation } from "@/lib/chat/resolve-conversation";
import { invalidateProviderBookingsReadCache } from "@/lib/bookings/provider-bookings-read-cache";
import { fetchBookingCommissionContext } from "@/lib/bookings/fetch-booking-commission-context";
import {
  resolveCommissionBaseForBookingPayment,
  sumPendingBookingLevelCatchUpNet,
} from "@/lib/bookings/resolve-commission-base-for-booking-payment";
import { postBookingAuditLedgerLegsIfMissing } from "@/lib/bookings/post-booking-audit-ledger-legs";
import { holdGiftCardOnBooking } from "@/lib/gift-cards/hold-gift-card-for-booking";
import { markGiftCardStillHeld } from "@/lib/bookings/settle-booking-cancellation";

export interface FinalizeCustomOfferPaymentInput {
  offerId: string;
  /** Stable, unique reference for idempotency (paystack ref OR `co_split_<offerId>` for zero-paystack). */
  reference: string;
  /**
   * Amount Paystack actually charged (in major units of the offer currency).
   * Pass 0 when the entire collectable was covered by wallet + gift card.
   */
  paystackAmountMajor: number;
  /** Paystack gateway fees (major units). 0 for non-Paystack settlements. */
  paystackFeesMajor: number;
  /** Wallet contribution applied to this offer (major units, already debited if > 0). */
  walletAmountApplied: number;
  /** Gift-card contribution applied to this offer (major units). Collected after the booking exists. */
  giftCardAmountApplied: number;
  /** Gift card row id (populated when the offer pay route validated balance upfront). */
  giftCardId?: string | null;
  /** Gift card code. Finalize holds this amount on the card after the booking exists. */
  giftCardCode?: string | null;
  /** Loyalty points the customer asked to redeem (already validated upstream). */
  loyaltyPointsRedeemed?: number;
  /** Loyalty discount amount (major units). */
  loyaltyDiscountAmount?: number;
  /**
   * Pricing breakdown — passed via Paystack metadata or computed in the pay endpoint.
   * Mirrors the keys we already write to `bookings`.
   */
  pricingMetadata?: Record<string, unknown>;
  customerEmail?: string | null;
  /** "paystack" | "stripe" | "wallet" | "gift_card" | "split". Used for booking row & receipts. */
  paymentProvider?: "paystack" | "stripe" | "wallet" | "gift_card" | "split";
}

export interface FinalizeCustomOfferPaymentResult {
  ok: boolean;
  /** Booking id when finalize succeeded (idempotent path returns the existing one). */
  bookingId?: string;
  /** Reason when ok=false; e.g. "withdrawn" / "expired" / "insert_failed". */
  reason?: string;
}

type OfferRow = {
  id?: string;
  status?: string;
  payment_reference?: string | null;
  booking_id?: string;
  duration_minutes?: number;
  price?: number;
  currency?: string;
  scheduled_at?: string;
  location_id?: string | null;
  staff_id?: string | null;
  travel_fee?: number;
  request?: CustomRequestRow;
};

/**
 * Mark a custom offer as `finalize_failed`, patch the chat attachment, and
 * fan a single Slack alert so the team can reconcile the captured payment.
 */
async function markFinalizeFailed(
  adminSupabase: SupabaseClient,
  args: {
    offerId: string;
    reference: string;
    reason: string;
    bookingId?: string | null;
    tenantId?: string | null;
    providerId?: string | null;
  },
): Promise<void> {
  await adminSupabase
    .from("custom_offers")
    .update({ status: "finalize_failed", updated_at: new Date().toISOString() })
    .eq("id", args.offerId);
  await patchCustomOfferMessageAttachments(adminSupabase, args.offerId, {
    status: "finalize_failed",
  });
  let tenantId = args.tenantId ?? null;
  if (!tenantId && args.providerId) {
    try {
      const { data: prov } = await adminSupabase
        .from("providers")
        .select("tenant_id")
        .eq("id", args.providerId)
        .maybeSingle();
      tenantId = (prov as { tenant_id?: string | null } | null)?.tenant_id ?? null;
    } catch {
      /* best-effort */
    }
  }
  slackNotifyCustomOfferFinalizeFailed({
    tenantId,
    offerId: args.offerId,
    reference: args.reference,
    reason: args.reason,
    bookingId: args.bookingId ?? null,
  });
}
type CustomRequestRow = {
  id?: string;
  provider_id?: string;
  customer_id?: string;
  service_name?: string;
  description?: string;
  location_type?: string;
  preferred_start_at?: string;
  address_line1?: string;
  address_line2?: string;
  address_city?: string;
  address_state?: string;
  address_country?: string;
  address_postal_code?: string;
  service_category_id?: string;
};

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

type BookingFinanceBackfillRow = {
  id: string;
  provider_id?: string | null;
  tenant_id?: string | null;
  total_amount?: number | null;
  tip_amount?: number | null;
  tax_amount?: number | null;
  travel_fee?: number | null;
  service_fee_amount?: number | null;
  platform_fee_amount?: number | null;
  wallet_amount?: number | null;
  gift_card_amount?: number | null;
  promotion_discount_amount?: number | null;
  loyalty_discount_amount?: number | null;
  payment_reference?: string | null;
  payment_provider?: string | null;
  currency?: string | null;
};

/**
 * Safety net for a crash between "mark custom offer paid" (step 7, below) and
 * "write finance ledger" (step 10, below) inside `finalizeCustomOfferPayment`.
 * A Paystack webhook retry for the same reference short-circuits on
 * `offer.status === "paid"` (or the `payment_transactions` dedupe check) and
 * would otherwise never write the missing `finance_transactions` rows —
 * silently leaving the booking's revenue unbooked forever. Idempotent:
 * no-ops if a `provider_earnings` row already exists for the booking.
 * Never touches the booking/offering rows — those already exist.
 */
async function backfillMissingCustomOfferFinance(
  adminSupabase: SupabaseClient,
  bookingId: string,
  offerId: string,
): Promise<void> {
  const { data: existingFinance } = await adminSupabase
    .from("finance_transactions")
    .select("id")
    .eq("booking_id", bookingId)
    .eq("transaction_type", "provider_earnings")
    .maybeSingle();
  if (existingFinance) return;

  const { data: bookingRow } = await adminSupabase
    .from("bookings")
    .select(
      "id, provider_id, tenant_id, total_amount, tip_amount, tax_amount, travel_fee, service_fee_amount, platform_fee_amount, wallet_amount, gift_card_amount, promotion_discount_amount, loyalty_discount_amount, payment_reference, payment_provider, currency",
    )
    .eq("id", bookingId)
    .maybeSingle();
  if (!bookingRow) {
    console.error(
      `[finalizeCustomOfferPayment] finance backfill: booking ${bookingId} not found for offer ${offerId}`,
    );
    return;
  }
  const b = bookingRow as BookingFinanceBackfillRow;

  const tipAmount = Number(b.tip_amount ?? 0);
  const taxAmount = Number(b.tax_amount ?? 0);
  const travelFee = Number(b.travel_fee ?? 0);
  const serviceFeeAmount = Number(b.platform_fee_amount ?? b.service_fee_amount ?? 0);
  const walletAmountApplied = Math.max(0, Number(b.wallet_amount ?? 0));
  const giftCardAmountApplied = Math.max(0, Number(b.gift_card_amount ?? 0));
  const promotionDiscountAmount = Math.max(0, Number(b.promotion_discount_amount ?? 0));
  const loyaltyDiscountAmount = Math.max(0, Number(b.loyalty_discount_amount ?? 0));
  const bookingTotal = Number(b.total_amount ?? 0);
  const reference = b.payment_reference || `custom_offer_backfill:${offerId}`;

  const commissionContext = await fetchBookingCommissionContext(adminSupabase, bookingId, {
    chargeAmount: bookingTotal,
    excludeReference: reference,
  });
  const commissionBase = resolveCommissionBaseForBookingPayment({
    paymentAmount: bookingTotal,
    bookingTotal,
    platformFee: serviceFeeAmount,
    tip: tipAmount,
    tax: taxAmount,
    travel: travelFee,
    postedLegsSum: commissionContext.postedLegsSum,
    cumulativePaid: commissionContext.cumulativePaid,
    bookingLevelItemsAlreadyPosted: commissionContext.bookingLevelItemsAlreadyPosted,
  });

  const financeTenantId = await resolveTenantIdForFinanceLedger(adminSupabase, {
    tenant_id: b.tenant_id ?? null,
    provider_id: b.provider_id ?? null,
  });
  const commissionRate = await resolveCommissionPercentageForBooking(adminSupabase, {
    bookingId: b.id as string,
    tenantId: financeTenantId,
    providerId: b.provider_id ?? null,
  });
  const backfillCurrency = /^[A-Za-z]{3}$/.test(String(b.currency ?? "").trim())
    ? String(b.currency).trim().toUpperCase()
    : LAST_RESORT_CURRENCY;
  const platformCommission = percentOf(commissionBase, commissionRate, backfillCurrency);
  const providerEarnings = subtractMoney(commissionBase, platformCommission, backfillCurrency);

  const provider = b.payment_provider || "paystack";

  const { data: existingPaymentTx } = await adminSupabase
    .from("payment_transactions")
    .select("id")
    .eq("provider", provider)
    .eq("reference", reference)
    .maybeSingle();
  if (!existingPaymentTx) {
    const paystackLeg = Math.max(
      0,
      subtractMoney(
        subtractMoney(bookingTotal, walletAmountApplied, backfillCurrency),
        giftCardAmountApplied,
        backfillCurrency,
      ),
    );
    try {
      await adminSupabase.from("payment_transactions").insert({
        booking_id: bookingId,
        reference,
        amount: bookingTotal,
        fees: 0,
        net_amount: paystackLeg,
        currency: backfillCurrency,
        status: "success",
        provider,
        metadata: {
          custom_offer_id: offerId,
          backfilled: true,
          wallet_amount_applied: walletAmountApplied,
          gift_card_amount_applied: giftCardAmountApplied,
        },
        created_at: new Date().toISOString(),
      });
    } catch (ptErr) {
      console.error(
        `[finalizeCustomOfferPayment] finance backfill: payment_transactions insert failed for booking ${bookingId}:`,
        ptErr,
      );
    }
  }

  const nowIso = new Date().toISOString();
  const rows: Array<Record<string, unknown>> = [
    {
      booking_id: bookingId,
      provider_id: b.provider_id,
      tenant_id: financeTenantId,
      transaction_type: "payment",
      amount: commissionBase,
      fees: 0,
      commission: platformCommission,
      net: platformCommission,
      description: `Custom order payment (backfilled) [custom_offer:${offerId}]`,
      created_at: nowIso,
    },
    {
      booking_id: bookingId,
      provider_id: b.provider_id,
      tenant_id: financeTenantId,
      transaction_type: "provider_earnings",
      amount: providerEarnings,
      fees: 0,
      commission: 0,
      net: providerEarnings,
      description: `Provider earnings (custom order, backfilled) [custom_offer:${offerId}]`,
      created_at: nowIso,
    },
  ];
  if (serviceFeeAmount > 0) {
    rows.push({
      booking_id: bookingId,
      provider_id: b.provider_id,
      tenant_id: financeTenantId,
      transaction_type: "platform_fee",
      amount: serviceFeeAmount,
      fees: 0,
      commission: 0,
      net: serviceFeeAmount,
      description: `Platform fee (custom order, backfilled) [custom_offer:${offerId}]`,
      created_at: nowIso,
    });
  }
  if (tipAmount > 0) {
    rows.push({
      booking_id: bookingId,
      provider_id: b.provider_id,
      tenant_id: financeTenantId,
      transaction_type: "tip",
      amount: tipAmount,
      fees: 0,
      commission: 0,
      net: tipAmount,
      description: `Tip (custom order, backfilled) [custom_offer:${offerId}]`,
      created_at: nowIso,
    });
  }
  if (taxAmount > 0) {
    rows.push({
      booking_id: bookingId,
      provider_id: b.provider_id,
      tenant_id: financeTenantId,
      transaction_type: "tax",
      amount: taxAmount,
      fees: 0,
      commission: 0,
      net: 0,
      description: `Tax (custom order, backfilled) [custom_offer:${offerId}]`,
      created_at: nowIso,
    });
  }
  if (travelFee > 0) {
    rows.push({
      booking_id: bookingId,
      provider_id: b.provider_id,
      tenant_id: financeTenantId,
      transaction_type: "travel_fee",
      amount: travelFee,
      fees: 0,
      commission: 0,
      net: travelFee,
      description: `Travel fee (custom order, backfilled) [custom_offer:${offerId}]`,
      created_at: nowIso,
    });
  }
  if (promotionDiscountAmount > 0) {
    rows.push({
      booking_id: bookingId,
      provider_id: b.provider_id,
      tenant_id: financeTenantId,
      transaction_type: "promotion_discount",
      amount: promotionDiscountAmount,
      fees: 0,
      commission: 0,
      net: -promotionDiscountAmount,
      description: `Promotion discount (custom order, backfilled) [custom_offer:${offerId}]`,
      created_at: nowIso,
    });
  }
  if (walletAmountApplied > 0) {
    rows.push({
      booking_id: bookingId,
      provider_id: b.provider_id,
      tenant_id: financeTenantId,
      transaction_type: "wallet_payment",
      amount: walletAmountApplied,
      fees: 0,
      commission: 0,
      net: walletAmountApplied,
      description: `Wallet payment (custom order, backfilled) [custom_offer:${offerId}]`,
      created_at: nowIso,
    });
  }
  if (giftCardAmountApplied > 0) {
    rows.push(
      {
        booking_id: bookingId,
        provider_id: b.provider_id,
        tenant_id: financeTenantId,
        transaction_type: "gift_card_payment",
        amount: giftCardAmountApplied,
        fees: 0,
        commission: 0,
        net: giftCardAmountApplied,
        description: `Gift card payment (custom order, backfilled) [custom_offer:${offerId}]`,
        created_at: nowIso,
      },
      {
        booking_id: bookingId,
        provider_id: b.provider_id,
        tenant_id: financeTenantId,
        transaction_type: "gift_card_liability_reduction",
        amount: giftCardAmountApplied,
        fees: 0,
        commission: 0,
        net: -giftCardAmountApplied,
        description: `Gift card liability redeemed (custom order, backfilled) [custom_offer:${offerId}]`,
        created_at: nowIso,
      },
    );
  }
  if (loyaltyDiscountAmount > 0) {
    rows.push({
      booking_id: bookingId,
      provider_id: b.provider_id,
      tenant_id: financeTenantId,
      transaction_type: "loyalty_redemption",
      amount: loyaltyDiscountAmount,
      fees: 0,
      commission: 0,
      net: -loyaltyDiscountAmount,
      description: `Loyalty redemption (custom order, backfilled) [custom_offer:${offerId}]`,
      created_at: nowIso,
    });
  }

  try {
    const { error } = await adminSupabase.from("finance_transactions").insert(
      rows.map((row) => ({ ...row, currency: backfillCurrency })),
    );
    if (error) {
      console.error(
        `[finalizeCustomOfferPayment] finance backfill: finance_transactions insert failed for booking ${bookingId}:`,
        error,
      );
    } else {
      console.warn(
        `[finalizeCustomOfferPayment] backfilled missing finance ledger for booking ${bookingId} (offer ${offerId})`,
      );
      if (tipAmount > 0) {
        void import("@/lib/notifications/notify-staff-event")
          .then(({ notifyStaffTipReceivedForBooking }) =>
            notifyStaffTipReceivedForBooking(adminSupabase, bookingId),
          )
          .catch(() => undefined);
      }
    }
  } catch (err) {
    console.error(
      `[finalizeCustomOfferPayment] finance backfill: finance_transactions insert threw for booking ${bookingId}:`,
      err,
    );
  }
}

export async function finalizeCustomOfferPayment(
  adminSupabase: SupabaseClient,
  input: FinalizeCustomOfferPaymentInput,
): Promise<FinalizeCustomOfferPaymentResult> {
  const offerId = input.offerId;
  if (!offerId) return { ok: false, reason: "missing_offer_id" };

  // ── 1. Load offer + request ────────────────────────────────────────────────
  const { data: offerRow } = await adminSupabase
    .from("custom_offers")
    .select("*, request:custom_requests(*)")
    .eq("id", offerId)
    .single();
  if (!offerRow) return { ok: false, reason: "offer_not_found" };

  const offer = offerRow as OfferRow;
  const req = offer.request as CustomRequestRow | undefined;
  if (!req) return { ok: false, reason: "request_missing" };

  // ── 2. Idempotency ─────────────────────────────────────────────────────────
  if (offer.status === "paid") {
    // Already paid from a different card capture: this reference is a duplicate
    // payment. Report it as stale so the caller refunds it.
    if (
      input.paystackAmountMajor > 0 &&
      offer.payment_reference &&
      offer.payment_reference !== input.reference
    ) {
      const { data: ownTx } = await adminSupabase
        .from("payment_transactions")
        .select("id")
        .eq("reference", input.reference)
        .maybeSingle();
      if (!ownTx) {
        console.warn(
          `[finalizeCustomOfferPayment] offer ${offerId} already paid via ${offer.payment_reference}; ${input.reference} needs a refund`,
        );
        return { ok: false, reason: "unexpected_status:paid" };
      }
    }
    if (offer.booking_id) {
      // Defensive: a prior run may have marked the offer paid (this step) but
      // crashed before writing the finance ledger (step 10). Don't leave the
      // booking's revenue permanently unbooked on a webhook retry.
      await backfillMissingCustomOfferFinance(adminSupabase, offer.booking_id, offerId);
    }
    return { ok: true, bookingId: offer.booking_id, reason: "already_paid" };
  }
  if (offer.status === "withdrawn" || offer.status === "expired") {
    console.warn(
      `[finalizeCustomOfferPayment] offer ${offerId} is ${offer.status}; refusing to create booking`,
    );
    return { ok: false, reason: offer.status };
  }
  // Prefer payment_pending. After cancel-payment the offer is `pending` again;
  // accept that only when this reference still matches the offer's checkout
  // and the captured amount covers the offer (wallet was credited back).
  if (offer.status !== "payment_pending") {
    if (offer.status === "pending") {
      const { getOnlinePaymentCheckoutByReference } = await import(
        "@/lib/payments/online-payment-checkouts"
      );
      const checkout = await getOnlinePaymentCheckoutByReference(String(input.reference ?? ""));
      const metaOfferId = String(
        (checkout?.metadata as { custom_offer_id?: string } | undefined)?.custom_offer_id ??
          (checkout?.metadata as { offer_id?: string } | undefined)?.offer_id ??
          "",
      ).trim();
      // Wallet and gift card value were returned when the checkout was abandoned,
      // so only a card-only checkout can settle from `pending` without the
      // platform absorbing the returned tender. The card must cover the price
      // this checkout was issued for (deposit or total).
      const checkoutMeta = (checkout?.metadata ?? {}) as Record<string, unknown>;
      const cardOnly =
        Number(checkoutMeta.wallet_amount_applied ?? 0) <= 0.009 &&
        Number(checkoutMeta.gift_card_amount_applied ?? 0) <= 0.009;
      const expectedCard =
        String(checkoutMeta.payment_option ?? "full") === "deposit" &&
        Number(checkoutMeta.deposit_amount ?? 0) > 0
          ? Number(checkoutMeta.deposit_amount)
          : Number(checkoutMeta.total_amount ?? 0);
      const captured = Number(input.paystackAmountMajor ?? 0);
      const amountOk =
        expectedCard > 0 && captured > 0 && Math.abs(captured - expectedCard) <= 0.01;
      if (metaOfferId === offerId && cardOnly && amountOk) {
        const { data: reopened } = await adminSupabase
          .from("custom_offers")
          .update({
            status: "payment_pending",
            payment_reference: String(input.reference),
            updated_at: new Date().toISOString(),
          })
          .eq("id", offerId)
          .eq("status", "pending")
          .is("booking_id", null)
          .select("id");
        if ((reopened?.length ?? 0) > 0) {
          offer.status = "payment_pending";
          offer.payment_reference = String(input.reference);
        }
      }
    }
    if (offer.status !== "payment_pending") {
      console.warn(
        `[finalizeCustomOfferPayment] offer ${offerId} is ${offer.status}; refusing to create booking (expected payment_pending)`,
      );
      return { ok: false, reason: `unexpected_status:${offer.status}` };
    }
  }

  // Reference-based dedupe: another concurrent finalize for the same payment.
  const { data: existingTx } = await adminSupabase
    .from("payment_transactions")
    .select("id, booking_id")
    .eq("reference", input.reference)
    .maybeSingle();
  if (existingTx) {
    const bookingIdFromTx = (existingTx as { booking_id?: string }).booking_id;
    if (bookingIdFromTx) {
      const { data: existingFinance } = await adminSupabase
        .from("finance_transactions")
        .select("id")
        .eq("booking_id", bookingIdFromTx)
        .eq("transaction_type", "provider_earnings")
        .maybeSingle();
      if (existingFinance) {
        return {
          ok: true,
          bookingId: bookingIdFromTx,
          reason: "duplicate_reference",
        };
      }
      // Booking already exists for this reference but the finance ledger
      // never got written (crash between booking creation and ledger write).
      // Backfill instead of falling through to a full re-finalize below,
      // which would create a duplicate offering + booking for the same offer.
      console.warn(
        `[finalizeCustomOfferPayment] offer ${offerId} reference ${input.reference} has booking ${bookingIdFromTx} but no finance ledger; backfilling instead of re-finalizing`,
      );
      await backfillMissingCustomOfferFinance(adminSupabase, bookingIdFromTx, offerId);
      return {
        ok: true,
        bookingId: bookingIdFromTx,
        reason: "duplicate_reference_backfilled",
      };
    } else {
      return {
        ok: true,
        bookingId: bookingIdFromTx,
        reason: "duplicate_reference",
      };
    }
  }

  // ── 3. Currency + pricing inputs ───────────────────────────────────────────
  const { data: provForCurrency } = await adminSupabase
    .from("providers")
    .select("tenant_id, tax_rate_percent, tax_inclusive, is_vat_registered, vat_number")
    .eq("id", req.provider_id ?? "")
    .maybeSingle();
  const offerCurrencyFallback = await lastResortCurrencyFromTenantId(
    (provForCurrency as { tenant_id?: string } | null)?.tenant_id,
  );

  const meta = input.pricingMetadata || {};
  const travelFee =
    Number(meta.travel_fee ?? offer.travel_fee ?? 0) >= 0
      ? Number(meta.travel_fee ?? offer.travel_fee ?? 0)
      : 0;
  const tipAmount = Number(meta.tip_amount ?? 0);
  const taxAmount = Number(meta.tax_amount ?? 0);
  const taxRate = Number(meta.tax_rate ?? 0);
  const resolvedVat = await resolveProviderVat(adminSupabase, {
    tax_rate_percent: (provForCurrency as { tax_rate_percent?: number | null } | null)?.tax_rate_percent ?? null,
    tax_inclusive: (provForCurrency as { tax_inclusive?: boolean | null } | null)?.tax_inclusive ?? null,
    is_vat_registered: (provForCurrency as { is_vat_registered?: boolean | null } | null)?.is_vat_registered ?? null,
    vat_number: (provForCurrency as { vat_number?: string | null } | null)?.vat_number ?? null,
    tenant_id: (provForCurrency as { tenant_id?: string | null } | null)?.tenant_id ?? null,
    tax_rate_override_percent: null,
  });
  const vatSnapshot = {
    ...providerVatSnapshotColumns(resolvedVat),
    ...(typeof meta.tax_inclusive === "boolean" ? { tax_inclusive: meta.tax_inclusive } : {}),
    ...(typeof meta.provider_vat_number_snapshot === "string"
      ? { provider_vat_number_snapshot: meta.provider_vat_number_snapshot }
      : {}),
  };
  const serviceFeeAmount = Number(meta.service_fee_amount ?? 0);
  const serviceFeePercentage = Number(meta.service_fee_percentage ?? 0);
  const promotionDiscountAmount = Number(meta.promotion_discount_amount ?? 0);
  const promotionId =
    meta.promotion_id && String(meta.promotion_id).trim() ? String(meta.promotion_id) : null;
  const membershipDiscountAmount = Math.max(0, Number(meta.membership_discount_amount ?? 0));
  const membershipPlanIdRaw = meta.membership_plan_id != null ? String(meta.membership_plan_id).trim() : "";
  const membershipPlanId =
    membershipPlanIdRaw && membershipPlanIdRaw !== "null" ? membershipPlanIdRaw : null;
  const membershipIdRaw = meta.membership_id != null ? String(meta.membership_id).trim() : "";
  const membershipId = membershipIdRaw && membershipIdRaw !== "null" ? membershipIdRaw : null;

  /** `bookings.promotion_id` FK → `promotions(id)` only. Coupon checkout uses `coupons.id` as the resolved code id. */
  let promotionIdForBooking: string | null = promotionId;
  if (promotionId) {
    const { data: promoFkRow } = await adminSupabase
      .from("promotions")
      .select("id")
      .eq("id", promotionId)
      .maybeSingle();
    if (!promoFkRow?.id) {
      promotionIdForBooking = null;
    }
  }

  const coPaymentOption = String(meta.payment_option || "full");
  const coTotalAmount = Number(meta.total_amount || 0);
  const coDepositAmount = Number(meta.deposit_amount || 0);
  const coDepositPct = Number(meta.deposit_percentage || 0);
  const coRequiresDeposit = Boolean(meta.requires_deposit);
  const isDepositPayment = coPaymentOption === "deposit" && coDepositAmount > 0;

  const paystackAmountMajor = Math.max(0, Number(input.paystackAmountMajor || 0));
  const paystackFeesMajor = Math.max(0, Number(input.paystackFeesMajor || 0));
  const walletAmountApplied = Math.max(0, Number(input.walletAmountApplied || 0));
  let giftCardAmountApplied = Math.max(0, Number(input.giftCardAmountApplied || 0));
  let loyaltyPointsRedeemed = Math.max(0, Number(input.loyaltyPointsRedeemed || 0));
  let loyaltyDiscountAmount = Math.max(0, Number(input.loyaltyDiscountAmount || 0));

  const offerPayCurrency = offer.currency || offerCurrencyFallback;
  let cashCollected = addMoney(
    addMoney(paystackAmountMajor, walletAmountApplied, offerPayCurrency),
    giftCardAmountApplied,
    offerPayCurrency,
  );
  // For deposit, use the metadata total; otherwise the actual collected amount
  // (loyalty discount is reflected in pricing — not a tender — so doesn't add here).
  const bookingTotalAmount = isDepositPayment ? coTotalAmount : cashCollected;
  const netGatewayAmount = subtractMoney(paystackAmountMajor, paystackFeesMajor, offerPayCurrency);

  // ── 4. Create offering (ephemeral; cleaned up if booking insert fails) ────
  const offeringTitle =
    req.service_name && String(req.service_name).trim()
      ? String(req.service_name).trim()
      : "Custom Service";
  const { data: createdOffering, error: offeringError } = await adminSupabase
    .from("offerings")
    .insert({
      provider_id: req.provider_id,
      master_service_id: null,
      title: offeringTitle,
      description: req.description,
      category_id: req.service_category_id || null,
      subcategory_id: null,
      duration_minutes: offer.duration_minutes,
      buffer_minutes: 0,
      price: offer.price,
      currency: offer.currency || offerCurrencyFallback,
      supports_at_home: req.location_type === "at_home",
      supports_at_salon: req.location_type === "at_salon",
      is_active: false,
      display_order: 0,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .select()
    .single();

  if (offeringError || !createdOffering) {
    console.error("[finalizeCustomOfferPayment] Failed to create offering:", offeringError);
    await markFinalizeFailed(adminSupabase, {
      offerId,
      reference: input.reference,
      reason: "offering_insert_failed",
      providerId: req.provider_id ?? null,
    });
    return { ok: false, reason: "offering_insert_failed" };
  }

  // ── 5. Resolve scheduled_at + booking insert (with conflict guard) ────────
  let scheduledAt: string;
  if (offer.scheduled_at) {
    scheduledAt = new Date(offer.scheduled_at).toISOString();
  } else if (req.preferred_start_at) {
    scheduledAt = new Date(req.preferred_start_at).toISOString();
  } else {
    const nextHour = new Date(Date.now() + 60 * 60 * 1000);
    nextHour.setMinutes(0, 0, 0);
    scheduledAt = nextHour.toISOString();
    console.warn(
      `[finalizeCustomOfferPayment] offer ${offerId} has no scheduled_at or preferred_start_at — ` +
      `defaulting to next rounded hour (${scheduledAt}). Provider should confirm the booking time with the customer.`,
    );
  }
  const bookingSubtotal = Number(offer.price || 0);

  const bookingInsert: Record<string, unknown> = {
    booking_number: "",
    customer_id: req.customer_id,
    provider_id: req.provider_id,
    custom_offer_id: offerId,
    status: "confirmed",
    location_type: req.location_type || "at_salon",
    location_id:
      req.location_type === "at_salon" && offer.location_id ? offer.location_id : null,
    scheduled_at: scheduledAt,
    subtotal: bookingSubtotal,
    tip_amount: tipAmount,
    discount_amount: promotionDiscountAmount,
    membership_discount_amount: membershipDiscountAmount,
    ...(membershipPlanId ? { membership_plan_id: membershipPlanId } : {}),
    ...(membershipId ? { membership_id: membershipId } : {}),
    tax_rate: taxRate || resolvedVat.ratePercent,
    tax_amount: taxAmount,
    ...vatSnapshot,
    service_fee_percentage: serviceFeePercentage,
    service_fee_amount: serviceFeeAmount,
    total_amount: bookingTotalAmount,
    currency: offer.currency || offerCurrencyFallback,
    payment_status: isDepositPayment ? "partially_paid" : "paid",
    ...(coRequiresDeposit
      ? {
          deposit_required: true,
          deposit_percentage: coDepositPct,
          deposit_amount: coDepositAmount,
          payment_option: coPaymentOption,
        }
      : {}),
    payment_reference: input.reference,
    payment_date: new Date().toISOString(),
    payment_provider:
      input.paymentProvider ??
      (paystackAmountMajor > 0 ? "paystack" : walletAmountApplied > 0 ? "wallet" : "gift_card"),
    booking_source: "online",
    special_requests: `Custom order: ${req.description}`,
    loyalty_points_earned: 0,
    loyalty_points_used: loyaltyPointsRedeemed,
    loyalty_discount_amount: loyaltyDiscountAmount,
    promotion_id: promotionIdForBooking,
    promotion_discount_amount: promotionDiscountAmount,
    wallet_amount: walletAmountApplied,
    gift_card_amount: giftCardAmountApplied,
    ...(input.giftCardId ? { gift_card_id: input.giftCardId } : {}),
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  if (
    req.location_type === "at_home" &&
    (req.address_line1 || req.address_city || req.address_country)
  ) {
    bookingInsert.address_line1 = req.address_line1 ?? null;
    bookingInsert.address_line2 = req.address_line2 ?? null;
    bookingInsert.address_city = req.address_city ?? null;
    bookingInsert.address_state = req.address_state ?? null;
    bookingInsert.address_country = req.address_country ?? null;
    bookingInsert.address_postal_code = req.address_postal_code ?? null;
  }
  if (travelFee > 0) {
    bookingInsert.travel_fee = travelFee;
  }

  // Conflict guard (mirror standard booking flow): re-schedule + flip to pending if the slot
  // was taken between offer acceptance and webhook delivery (paid customer must not be lost).
  const _start = new Date(scheduledAt);
  const _end = new Date(_start.getTime() + Number(offer.duration_minutes || 60) * 60 * 1000);
  const _staffId = offer.staff_id || null;
  let conflictResolved = false;
  try {
    const { canOverrideDoubleBooking, checkBookingConflict, checkBookingConflictForProvider } = await import(
      "@/lib/bookings/conflict-check"
    );
    const allowStaffOverlap = req.provider_id
      ? await canOverrideDoubleBooking(adminSupabase, req.provider_id)
      : false;
    const conflictResult = _staffId
      ? await checkBookingConflict(adminSupabase, _staffId, _start, _end, 0)
      : await checkBookingConflictForProvider(
          adminSupabase,
          req.provider_id ?? "",
          _start,
          _end,
          0,
        );
    if (conflictResult.hasConflict && !allowStaffOverlap) {
      console.warn(
        "[finalizeCustomOfferPayment] booking conflict detected, deferring to next available hour",
        {
          offerId,
          provider_id: req.provider_id,
          original: scheduledAt,
          conflicts: conflictResult.conflictingBookings,
        },
      );
      const next = new Date(Math.max(_end.getTime(), Date.now()) + 60 * 60 * 1000);
      next.setMinutes(0, 0, 0);
      scheduledAt = next.toISOString();
      bookingInsert.scheduled_at = scheduledAt;
      bookingInsert.status = "pending";
      bookingInsert.special_requests = `Custom order: ${req.description} — auto-rescheduled (slot conflict)`;
      conflictResolved = true;
    }
  } catch (conflictErr) {
    console.error(
      "[finalizeCustomOfferPayment] conflict check failed; proceeding anyway:",
      conflictErr,
    );
  }

  const { data: booking, error: bookingError } = await adminSupabase
    .from("bookings")
    .insert(bookingInsert)
    .select()
    .single();

  if (bookingError || !booking) {
    console.error("[finalizeCustomOfferPayment] Failed to create booking:", bookingError);
    try {
      await adminSupabase.from("offerings").delete().eq("id", createdOffering.id);
    } catch {
      /* best-effort */
    }
    await markFinalizeFailed(adminSupabase, {
      offerId,
      reference: input.reference,
      reason: "booking_insert_failed",
      providerId: req.provider_id ?? null,
    });
    return { ok: false, reason: "booking_insert_failed" };
  }

  // ── 6. Booking service row ────────────────────────────────────────────────
  const start = new Date(scheduledAt);
  const end = new Date(start.getTime() + Number(offer.duration_minutes || 60) * 60 * 1000);
  const assignedStaffId = offer.staff_id || null;
  const bookingTenantId = (booking as { tenant_id?: string | null }).tenant_id ?? null;
  if (conflictResolved) {
    try {
      await adminSupabase.from("booking_events").insert({
        booking_id: booking.id,
        event_type: "auto_rescheduled",
        event_data: {
          reason: "custom_offer_payment_slot_conflict",
          new_scheduled_at: scheduledAt,
        },
      });
    } catch {
      /* booking_events optional in test fixtures */
    }
  }

  const { error: bookingServiceError } = await adminSupabase.from("booking_services").insert({
    booking_id: booking.id,
    offering_id: createdOffering.id,
    staff_id: assignedStaffId,
    duration_minutes: Number(offer.duration_minutes || 60),
    price: bookingSubtotal,
    currency: offer.currency || offerCurrencyFallback,
    scheduled_start_at: start.toISOString(),
    scheduled_end_at: end.toISOString(),
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  if (bookingServiceError) {
    console.error(
      "[finalizeCustomOfferPayment] Failed to create booking service:",
      bookingServiceError,
    );
    await adminSupabase
      .from("bookings")
      .update({
        status: "cancelled",
        payment_status: "failed",
        cancellation_reason: "Custom offer finalization failed while creating booking service",
        updated_at: new Date().toISOString(),
      })
      .eq("id", booking.id);
    await markFinalizeFailed(adminSupabase, {
      offerId,
      reference: input.reference,
      reason: "booking_service_insert_failed",
      bookingId: booking.id as string,
      providerId: req.provider_id ?? null,
      tenantId: bookingTenantId,
    });
    return { ok: false, reason: "booking_service_insert_failed" };
  }

  // The booking RPC refuses a service-role caller (auth.uid() is null). Hold the
  // card here, matching the balance we just read, before the offer is marked paid.
  if (giftCardAmountApplied > 0) {
    const held = await holdGiftCardOnBooking(adminSupabase, {
      code: (input.giftCardCode || "").toString(),
      amount: giftCardAmountApplied,
      bookingId: booking.id as string,
      currency: offer.currency || offerCurrencyFallback,
      userId: req.customer_id ?? null,
    });
    const { data: captured, error: captureError } = held.ok
      ? await (adminSupabase.rpc as typeof adminSupabase.rpc)("capture_gift_card_redemption", {
          p_booking_id: booking.id,
        })
      : { data: false, error: null };
    const captureAnswer = !held.ok
      ? "absent"
      : captureError && /expired|no longer active/i.test(String(captureError.message ?? captureError))
        ? "absent"
        : captureError
          ? "unknown"
          : giftCardCaptureAnswer(captured);
    const giftTaken = captureAnswer === "taken";
    if (captureAnswer === "unknown") {
      const { rememberGiftCaptureStillDue } = await import(
        "@/lib/bookings/rollback-collectible-split-leg"
      );
      await rememberGiftCaptureStillDue(adminSupabase, booking.id as string, bookingTenantId);
    }
    if (giftTaken || captureAnswer === "unknown") {
      if (held.ok && held.giftCardId) {
        await adminSupabase.from("bookings").update({ gift_card_id: held.giftCardId }).eq("id", booking.id);
      }
    } else if (!giftTaken) {
      let giftStillHeld = false;
      if (held.ok) {
        try {
          const { data: voided, error: voidErr } = await (adminSupabase.rpc as typeof adminSupabase.rpc)(
            "void_gift_card_redemption",
            { p_booking_id: booking.id },
          );
          giftStillHeld = Boolean(voidErr) || bookingGiftVoidOutcome(voided) === "unknown";
          if (voidErr) {
            console.warn("[finalizeCustomOfferPayment] gift card void failed:", voidErr);
          }
        } catch (voidErr) {
          giftStillHeld = true;
          console.warn("[finalizeCustomOfferPayment] gift card void failed:", voidErr);
        }
      }
      giftCardAmountApplied = 0;
      cashCollected = addMoney(paystackAmountMajor, walletAmountApplied, offerPayCurrency);
      const nothingElseCollected = cashCollected <= 0.01;
      await adminSupabase
        .from("bookings")
        .update({
          gift_card_amount: 0,
          gift_card_id: null,
          payment_status: nothingElseCollected ? "pending" : "partially_paid",
          ...(nothingElseCollected
            ? { status: "cancelled", cancellation_reason: "Gift card was not collected" }
            : {}),
          updated_at: new Date().toISOString(),
        })
        .eq("id", booking.id);
      if (giftStillHeld) {
        await markGiftCardStillHeld(adminSupabase, booking.id as string, true);
      }
      if (nothingElseCollected) {
        return { ok: false, reason: held.ok ? "gift_card_capture_failed" : "gift_card_reserve_failed" };
      }
    }
  }

  // ── 7. Update offer status + attachment ────────────────────────────────────
  await adminSupabase
    .from("custom_offers")
    .update({
      status: "paid",
      booking_id: booking.id,
      paid_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("id", offerId);

  await patchCustomOfferMessageAttachments(adminSupabase, offerId, {
    status: "paid",
    bookingId: booking.id,
  });

  // ── 8. booking_payments rows for each tender ───────────────────────────────
  const paystackTxId = paystackAmountMajor > 0 ? input.reference : null;

  if (paystackAmountMajor > 0) {
    try {
      await adminSupabase.from("booking_payments").insert({
        booking_id: booking.id,
        ...(bookingTenantId ? { tenant_id: bookingTenantId } : {}),
        amount: paystackAmountMajor,
        currency: offer.currency || offerCurrencyFallback,
        payment_method: "card",
        payment_provider: "paystack",
        payment_provider_id: paystackTxId,
        status: "completed",
        notes: isDepositPayment
          ? `Custom offer deposit payment. Ref: ${paystackTxId ?? ""}`
          : `Custom offer payment. Ref: ${paystackTxId ?? ""}`,
        payment_provider_data: {
          source: "custom_offer_finalize",
          custom_offer_id: offerId,
          payment_option: coPaymentOption,
          ...(coRequiresDeposit ? { requires_deposit: true } : {}),
        },
      });
    } catch (bpErr) {
      console.error("[finalizeCustomOfferPayment] booking_payments paystack insert failed:", bpErr);
    }
  }

  // Loyalty redemption: append to ledger (idempotent on booking_id).
  if (loyaltyPointsRedeemed > 0 && req.customer_id) {
    try {
      const redemptionResult = await recordLoyaltyRedemption(adminSupabase, {
        customerId: req.customer_id,
        points: loyaltyPointsRedeemed,
        description: `Redeemed for custom offer ${offerId}`,
        bookingId: booking.id,
        metadata: { custom_offer_id: offerId },
      });
      if (!redemptionResult.recorded && redemptionResult.reason !== "already_redeemed") {
        throw new Error(redemptionResult.reason || "loyalty_redemption_not_recorded");
      }
    } catch (loyErr) {
      console.error("[finalizeCustomOfferPayment] loyalty redemption failed:", loyErr);
      loyaltyPointsRedeemed = 0;
      loyaltyDiscountAmount = 0;
      await adminSupabase
        .from("bookings")
        .update({
          loyalty_points_used: 0,
          loyalty_points_redeemed: 0,
          loyalty_discount_amount: 0,
          updated_at: new Date().toISOString(),
        })
        .eq("id", booking.id);
    }
  }

  if (walletAmountApplied > 0 || giftCardAmountApplied > 0) {
    await ensureWalletGiftBookingPayments(adminSupabase, {
      bookingId: booking.id,
      tenantId: bookingTenantId,
      walletAmount: walletAmountApplied,
      giftCardAmount: giftCardAmountApplied,
      currency: offer.currency || offerCurrencyFallback,
      initialStatus: paystackAmountMajor > 0 ? "pending" : "completed",
    });
  }

  // ── 9. legacy `payments` row (used by receipt + customer history) ─────────
  await adminSupabase.from("payments").insert({
    booking_id: booking.id,
    user_id: req.customer_id,
    provider_id: req.provider_id,
    payment_number: "",
    amount: cashCollected,
    currency: offer.currency || offerCurrencyFallback,
    status: "paid",
    payment_provider:
      input.paymentProvider ??
      (paystackAmountMajor > 0 ? "paystack" : walletAmountApplied > 0 ? "wallet" : "gift_card"),
    payment_provider_transaction_id: input.reference,
    payment_provider_response: {},
    processed_at: new Date().toISOString(),
    description: isDepositPayment ? `Custom offer deposit payment` : `Custom offer payment`,
    metadata: {
      custom_offer_id: offerId,
      payment_option: coPaymentOption,
      paystack_amount_applied: paystackAmountMajor,
      wallet_amount_applied: walletAmountApplied,
      gift_card_amount_applied: giftCardAmountApplied,
      loyalty_points_used: loyaltyPointsRedeemed,
      loyalty_discount_amount: loyaltyDiscountAmount,
    },
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });

  // ── 10. Commission + finance ledger ───────────────────────────────────────
  const commissionRate = await resolveCommissionPercentageForBooking(adminSupabase, {
    bookingId: (booking as { id: string }).id,
    tenantId: (provForCurrency as { tenant_id?: string | null } | null)?.tenant_id ?? null,
    providerId: req.provider_id ?? null,
  });

  const bRow = booking as Record<string, unknown>;
  const bookingTotalForCommission = Number(bRow.total_amount ?? bookingTotalAmount ?? 0);
  const tipForCommission = Number(bRow.tip_amount ?? tipAmount ?? 0);
  const taxForCommission = Number(bRow.tax_amount ?? taxAmount ?? 0);
  const travelForCommission = Number(bRow.travel_fee ?? travelFee ?? 0);
  const serviceFeeForCommission = Number(
    (bRow.platform_fee_amount as number | undefined) ??
      (bRow.service_fee_amount as number | undefined) ??
      serviceFeeAmount ??
      0,
  );

  const customOfferFinanceTenantId = await resolveTenantIdForFinanceLedger(adminSupabase, {
    tenant_id: bookingTenantId,
    provider_id: req.provider_id,
  });

  let sourcePaymentId: string | null = null;
  if (paystackTxId) {
    const { data: paystackPaymentRow } = await adminSupabase
      .from("booking_payments")
      .select("id")
      .eq("booking_id", booking.id)
      .eq("payment_provider_id", paystackTxId)
      .maybeSingle();
    sourcePaymentId = (paystackPaymentRow as { id?: string } | null)?.id ?? null;
  }

  const commissionContext = await fetchBookingCommissionContext(adminSupabase, booking.id, {
    chargeAmount: cashCollected,
    excludeReference: input.reference,
    excludePaymentId: sourcePaymentId,
  });
  const postBookingLevelFees =
    !isDepositPayment && !commissionContext.bookingLevelItemsAlreadyPosted;
  const pendingCatchUpNet = postBookingLevelFees
    ? sumPendingBookingLevelCatchUpNet({
        tipAmount: tipForCommission,
        travelFee: travelForCommission,
        platformFee: serviceFeeForCommission,
        existingTypes: commissionContext.existingBookingLevelTypes,
      })
    : 0;
  const postedLegsForResidual =
    commissionContext.postedLegsSum +
    (commissionContext.bookingLevelItemsAlreadyPosted ? pendingCatchUpNet : 0);
  const commissionBase = resolveCommissionBaseForBookingPayment({
    paymentAmount: cashCollected,
    bookingTotal: bookingTotalForCommission,
    platformFee: serviceFeeForCommission,
    tip: tipForCommission,
    tax: taxForCommission,
    travel: travelForCommission,
    postedLegsSum: postedLegsForResidual,
    cumulativePaid: commissionContext.cumulativePaid,
    bookingLevelItemsAlreadyPosted: commissionContext.bookingLevelItemsAlreadyPosted,
  });
  const offerLedgerCurrency = offer.currency || offerCurrencyFallback;
  const platformCommission = percentOf(commissionBase, commissionRate, offerLedgerCurrency);
  const providerEarnings = subtractMoney(commissionBase, platformCommission, offerLedgerCurrency);
  const financeNow = new Date().toISOString();
  const bookingNumber = String(bRow.booking_number ?? booking.id);

  const withSourcePaymentId = (row: Record<string, unknown>) => {
    const stamped = { ...row, currency: offerLedgerCurrency };
    return sourcePaymentId ? { ...stamped, source_payment_id: sourcePaymentId } : stamped;
  };

  await adminSupabase.from("payment_transactions").insert({
    booking_id: booking.id,
    reference: input.reference,
    amount: cashCollected,
    fees: paystackFeesMajor,
    // net_amount represents the Paystack leg only (not wallet/gift — those have their own
    // finance_transactions rows and would double-count if included here).
    net_amount: subtractMoney(paystackAmountMajor, paystackFeesMajor, offerLedgerCurrency),
    currency: offerLedgerCurrency,
    status: "success",
    provider:
      input.paymentProvider ??
      (paystackAmountMajor > 0 ? "paystack" : walletAmountApplied > 0 ? "wallet" : "gift_card"),
    metadata: {
      custom_offer_id: offerId,
      customer_email: input.customerEmail ?? null,
      paystack_amount_applied: paystackAmountMajor,
      wallet_amount_applied: walletAmountApplied,
      gift_card_amount_applied: giftCardAmountApplied,
      loyalty_points_used: loyaltyPointsRedeemed,
      loyalty_discount_amount: loyaltyDiscountAmount,
      paystack_net_amount: netGatewayAmount,
    },
    created_at: new Date().toISOString(),
  });

  try {
    const { error: ftErr } = await adminSupabase.from("finance_transactions").insert([
      withSourcePaymentId({
        booking_id: booking.id,
        provider_id: req.provider_id,
        tenant_id: customOfferFinanceTenantId,
        transaction_type: "payment",
        amount: commissionBase,
        fees: paystackFeesMajor,
        commission: platformCommission,
        net: platformCommission,
        description: `Custom order payment [custom_offer:${offerId}]`,
        created_at: financeNow,
      }),
      withSourcePaymentId({
        booking_id: booking.id,
        provider_id: req.provider_id,
        tenant_id: customOfferFinanceTenantId,
        transaction_type: "provider_earnings",
        amount: providerEarnings,
        fees: 0,
        commission: 0,
        net: providerEarnings,
        description: `Provider earnings (custom order) [custom_offer:${offerId}]`,
        created_at: financeNow,
      }),
    ]);
    if (ftErr) {
      console.error(
        `[finalizeCustomOfferPayment] finance_transactions core insert failed for booking ${booking.id}:`,
        ftErr,
      );
    }
  } catch (ftCoreErr) {
    console.error(
      `[finalizeCustomOfferPayment] finance_transactions core insert threw for booking ${booking.id}:`,
      ftCoreErr,
    );
  }

  const extraRows: Array<Record<string, unknown>> = [];
  if (postBookingLevelFees && serviceFeeForCommission > 0) {
    extraRows.push(
      withSourcePaymentId({
        booking_id: booking.id,
        provider_id: req.provider_id,
        tenant_id: customOfferFinanceTenantId,
        transaction_type: "platform_fee",
        amount: serviceFeeForCommission,
        fees: 0,
        commission: 0,
        net: serviceFeeForCommission,
        description: `Platform fee (custom order) [custom_offer:${offerId}]`,
        created_at: financeNow,
      }),
    );
  }
  if (postBookingLevelFees && tipForCommission > 0) {
    extraRows.push(
      withSourcePaymentId({
        booking_id: booking.id,
        provider_id: req.provider_id,
        tenant_id: customOfferFinanceTenantId,
        transaction_type: "tip",
        amount: tipForCommission,
        fees: 0,
        commission: 0,
        net: tipForCommission,
        description: `Tip (custom order) [custom_offer:${offerId}]`,
        created_at: financeNow,
      }),
    );
  }
  if (postBookingLevelFees && taxForCommission > 0) {
    extraRows.push(
      withSourcePaymentId({
        booking_id: booking.id,
        provider_id: req.provider_id,
        tenant_id: customOfferFinanceTenantId,
        transaction_type: "tax",
        amount: taxForCommission,
        fees: 0,
        commission: 0,
        net: 0,
        description: `Tax (custom order) [custom_offer:${offerId}]`,
        created_at: financeNow,
      }),
    );
  }
  if (postBookingLevelFees && travelForCommission > 0) {
    extraRows.push(
      withSourcePaymentId({
        booking_id: booking.id,
        provider_id: req.provider_id,
        tenant_id: customOfferFinanceTenantId,
        transaction_type: "travel_fee",
        amount: travelForCommission,
        fees: 0,
        commission: 0,
        net: travelForCommission,
        description: `Travel fee (custom order) [custom_offer:${offerId}]`,
        created_at: financeNow,
      }),
    );
  }
  if (extraRows.length > 0) {
    try {
      const { error: extraFtErr } = await adminSupabase.from("finance_transactions").insert(extraRows);
      if (extraFtErr) {
        console.error(
          `[finalizeCustomOfferPayment] finance_transactions extras insert failed for booking ${booking.id}:`,
          extraFtErr,
        );
      } else if (postBookingLevelFees && tipForCommission > 0) {
        void import("@/lib/notifications/notify-staff-event")
          .then(({ notifyStaffTipReceivedForBooking }) =>
            notifyStaffTipReceivedForBooking(adminSupabase, booking.id),
          )
          .catch(() => undefined);
      }
    } catch (extraFtCoreErr) {
      console.error(
        `[finalizeCustomOfferPayment] finance_transactions extras insert threw for booking ${booking.id}:`,
        extraFtCoreErr,
      );
    }
  }

  await postBookingAuditLedgerLegsIfMissing(adminSupabase, {
    bookingId: booking.id,
    providerId: req.provider_id ?? null,
    tenantId: customOfferFinanceTenantId,
    bookingNumber,
    sourcePaymentId,
    walletAmount: walletAmountApplied,
    giftCardAmount: giftCardAmountApplied,
    promotionDiscount: promotionDiscountAmount,
    membershipDiscount: membershipDiscountAmount,
    loyaltyDiscount: loyaltyDiscountAmount,
    currency: offer.currency || offerCurrencyFallback,
    createdAt: financeNow,
  });

  if (walletAmountApplied > 0 || giftCardAmountApplied > 0) {
    await completeWalletGiftSyntheticPayments(adminSupabase, booking.id, {
      paymentLegSuffix: "",
    });
  }

  // Promotion usage (idempotent) — only for rows in `promotions` (coupons use a different id space).
  if (promotionId && promotionDiscountAmount > 0) {
    const { data: promoRow } = await adminSupabase
      .from("promotions")
      .select("id, usage_count")
      .eq("id", promotionId)
      .maybeSingle();
    if (promoRow?.id) {
      try {
        await adminSupabase
          .from("promotion_usage")
          .insert({
            promotion_id: promotionId,
            user_id: req.customer_id,
            booking_id: booking.id,
            discount_amount: promotionDiscountAmount,
            used_at: new Date().toISOString(),
          })
          .select("id")
          .single();
        const nextCount = Number((promoRow as { usage_count?: number }).usage_count || 0) + 1;
        await adminSupabase.from("promotions").update({ usage_count: nextCount }).eq("id", promotionId);
      } catch (promoErr) {
        const msg = promoErr instanceof Error ? promoErr.message : String(promoErr);
        if (!msg.toLowerCase().includes("duplicate") && !msg.toLowerCase().includes("unique")) {
          console.error("[finalizeCustomOfferPayment] promotion_usage insert failed:", promoErr);
        }
      }
    }
  }

  // Update custom request status to fulfilled
  await adminSupabase
    .from("custom_requests")
    .update({ status: "fulfilled", updated_at: new Date().toISOString() })
    .eq("id", req.id);

  // ── 11. Conversation message + push (best-effort) ──────────────────────────
  try {
    const { data: providerRow } = await adminSupabase
      .from("providers")
      .select("user_id")
      .eq("id", req.provider_id)
      .single();
    const providerUserId = (providerRow as { user_id?: string } | null)?.user_id as
      | string
      | undefined;

    const offerMsgFilter = [
      { type: "custom_offer", offer_id: offerId },
    ] as unknown as Record<string, unknown>;
    const { data: offerSourceMsg } = await adminSupabase
      .from("messages")
      .select("conversation_id")
      .contains("attachments", offerMsgFilter)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    let convId = (offerSourceMsg as { conversation_id?: string } | null)?.conversation_id;

    if (!convId) {
      const { id: resolvedConvId } = await resolveCustomerProviderConversation(adminSupabase, {
        customerId: req.customer_id,
        providerId: req.provider_id,
        bookingId: booking.id,
        lastMessageSenderId: providerUserId ?? req.customer_id,
      });
      convId = resolvedConvId;
    }

    if (convId) {
      const { data: convFull } = await adminSupabase
        .from("conversations")
        .select("id, booking_id")
        .eq("id", convId)
        .maybeSingle();
      const convRow = convFull as { id?: string; booking_id?: string } | null;
      if (!convRow?.booking_id) {
        await adminSupabase
          .from("conversations")
          .update({ booking_id: booking.id, updated_at: new Date().toISOString() })
          .eq("id", convId);
      }
      if (providerUserId) {
        await adminSupabase.from("messages").insert({
          conversation_id: convId,
          sender_id: providerUserId,
          sender_role: "provider_owner",
          content: `Payment received — booking created${
            booking.booking_number ? ` (#${booking.booking_number})` : ""
          }.`,
          attachments: [
            {
              type: "custom_offer_paid",
              offer_id: offerId,
              booking_id: booking.id,
              booking_number: booking.booking_number || null,
            },
          ],
          is_read: false,
          created_at: new Date().toISOString(),
        });
      }
    }
  } catch (convErr) {
    console.error("[finalizeCustomOfferPayment] post-paid messaging failed:", convErr);
  }

  try {
    const { sendToUser } = await import("@/lib/notifications/onesignal");
    const { insertNotification } = await import("@/lib/notifications/insert-notification");
    const { notifyProviderNewBooking } = await import("@/lib/notifications/notification-service");
    const baseData = {
      type: "custom_order_paid" as const,
      custom_offer_id: offerId,
      booking_id: booking.id,
    };
    if (req.customer_id) {
      const customerBookingUrl = `/account-settings/bookings/${booking.id}`;
      const customerOfferContext = `/account-settings/custom-requests?offer=${encodeURIComponent(
        offerId,
      )}`;
      await sendToUser(
        req.customer_id,
        {
          title: "Custom Order Paid",
          message: "Your custom order has been paid and a booking has been created.",
          data: baseData,
          url: customerBookingUrl,
        },
        ["push"],
        { appType: "customer" },
      );
      await insertNotification({
        user_id: req.customer_id,
        type: "custom_offer",
        title: "Booking Confirmed",
        message: "Your custom offer is paid and your booking is confirmed.",
        data: { ...baseData, custom_requests_url: customerOfferContext },
        action_url: customerBookingUrl,
      });
    }

    const { providerBookingChannels } = await import(
      "@/lib/notifications/customer-booking-channels"
    );
    const offerTenantId =
      (booking as { tenant_id?: string | null }).tenant_id ??
      (req as { tenant_id?: string | null }).tenant_id ??
      null;
    await notifyProviderNewBooking(
      booking.id as string,
      await providerBookingChannels(offerTenantId),
    );

    const { data: providerRow } = await adminSupabase
      .from("providers")
      .select("user_id")
      .eq("id", req.provider_id)
      .single();
    const providerUserId = (providerRow as { user_id?: string } | null)?.user_id;
    if (providerUserId) {
      await insertNotification({
        user_id: providerUserId,
        type: "custom_offer",
        title: "Custom order paid",
        message: "A client paid your custom offer. Booking confirmed.",
        data: baseData,
        action_url: `/provider/bookings/${booking.id}`,
      });
    }

    invalidateProviderBookingsReadCache(req.provider_id);
  } catch (notifyErr) {
    console.error("[finalizeCustomOfferPayment] notifications failed:", notifyErr);
  }

  return { ok: true, bookingId: booking.id as string };
}

/**
 * Convenience wrapper used by the Paystack webhook (`charge.success`).
 * Pulls split tenders out of the metadata blob the customer sent at init time.
 */
export async function finalizeCustomOfferPaymentFromPaystackEvent(
  adminSupabase: SupabaseClient,
  payload: {
    reference: string;
    metadata: Record<string, unknown>;
    amount?: number; // smallest unit
    fees?: number; // smallest unit
    currency?: string;
    customer?: { email?: string };
  },
): Promise<FinalizeCustomOfferPaymentResult> {
  const offerId = String(payload.metadata?.custom_offer_id ?? "");
  if (!offerId) return { ok: false, reason: "missing_offer_id" };

  const paystackCurrency = String(payload.currency || "ZAR").toUpperCase();
  return finalizeCustomOfferPayment(adminSupabase, {
    offerId,
    reference: payload.reference,
    paystackAmountMajor: convertFromSmallestUnit(payload.amount || 0, paystackCurrency),
    paystackFeesMajor: convertFromSmallestUnit(payload.fees || 0, paystackCurrency),
    walletAmountApplied: Number(payload.metadata?.wallet_amount_applied ?? 0),
    giftCardAmountApplied: Number(payload.metadata?.gift_card_amount_applied ?? 0),
    giftCardId: (payload.metadata?.gift_card_id as string | null | undefined) ?? null,
    giftCardCode: (payload.metadata?.gift_card_code as string | null | undefined) ?? null,
    loyaltyPointsRedeemed: Number(payload.metadata?.loyalty_points_used ?? 0),
    loyaltyDiscountAmount: Number(payload.metadata?.loyalty_discount_amount ?? 0),
    pricingMetadata: payload.metadata,
    customerEmail: payload.customer?.email ?? null,
    paymentProvider:
      payload.metadata?.payment_provider === "stripe" ||
      String(payload.metadata?.stripe_payment_intent_id ?? "").startsWith("pi_")
        ? "stripe"
        : "paystack",
  });
}
