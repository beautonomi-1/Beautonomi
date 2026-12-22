/**
 * Finance ledger writer for platform-held online gateway charges (Paystack, Stripe, Flutterwave).
 * Trigger `create_finance_ledger_from_payment` skips these providers; rows are posted by the
 * Paystack webhook, in-process capture (`recordPaystackBookingSettlement`), or the reconcile cron.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { storedPlatformFeeAmount } from "@/lib/bookings/provider-booking-platform-fee";
import { resolveTenantIdForFinanceLedger } from "@/lib/finance/resolve-tenant-id-for-ledger";
import { resolveCommissionPercentageForBooking } from "@/lib/finance/resolve-commission-percentage-for-booking";
import { addMoney, percentOf, subtractMoney } from "@beautonomi/utils";
import { fetchBookingCommissionContext } from "./fetch-booking-commission-context";
import {
  resolveCommissionBaseForBookingPayment,
  sumPendingBookingLevelCatchUpNet,
} from "./resolve-commission-base-for-booking-payment";
import {
  postBookingAuditLedgerLegsIfMissing,
  type AuditLegDescriptionStyle,
} from "./post-booking-audit-ledger-legs";
import { isFeatureEnabledServer } from "@/lib/server/feature-flags";
import { FEATURE_FLAG_KEYS } from "@/lib/server/feature-flag-keys";

export type OnlineGatewayLedgerProvider = "paystack" | "stripe" | "flutterwave";

/** platform_settings: online checkout; provider_collected: terminal / card-machine (commission 0). */
export type CommissionMode = "platform_settings" | "provider_collected";

export type RecordBookingOnlineChargeLedgerInput = {
  bookingId: string;
  reference: string;
  provider: OnlineGatewayLedgerProvider;
  amountMajor: number;
  feesMajor?: number;
  walletAmountApplied?: number;
  giftCardAmountApplied?: number;
  customerEmail?: string | null;
  feeSource?: string;
  metadata?: Record<string, unknown>;
  /** When true, defer tip/tax/travel/platform_fee until a later non-deposit charge. */
  isDeposit?: boolean;
  /** booking_payments.id for this charge — written to finance_transactions.source_payment_id. */
  sourcePaymentId?: string | null;
  bookingLevelAmountOverrides?: {
    tip?: number;
    tax?: number;
    travel?: number;
    platformFee?: number;
  };
  /** Tip collected on this charge only (pay-remaining). Posted as its own leg; excluded from commission. */
  incrementalTipAmount?: number;
  descriptions?: { payment?: string; providerEarnings?: string };
  paymentTransactionType?: string;
  auditLegStyle?: AuditLegDescriptionStyle;
  commissionMode?: CommissionMode;
};

export type RecordBookingOnlineChargeLedgerResult =
  | { ok: true; skipped: boolean; isSecondCharge: boolean }
  | { ok: false; reason: "booking_not_found" | "insert_failed"; error?: unknown };

type BookingRow = {
  id: string;
  booking_number?: string | null;
  provider_id?: string | null;
  tenant_id?: string | null;
  currency?: string | null;
  total_amount?: number | null;
  additional_charges_amount?: number | null;
  tip_amount?: number | null;
  tax_amount?: number | null;
  travel_fee?: number | null;
  platform_fee_amount?: number | null;
  service_fee_amount?: number | null;
  platform_service_fee?: number | null;
  promotion_discount_amount?: number | null;
  membership_discount_amount?: number | null;
  loyalty_discount_amount?: number | null;
};

function withSourcePaymentId(
  row: Record<string, unknown>,
  sourcePaymentId?: string | null,
  currency?: string | null,
): Record<string, unknown> {
  const base = sourcePaymentId ? { ...row, source_payment_id: sourcePaymentId } : row;
  return currency ? { ...base, currency } : base;
}

function paymentLedgerMetadata(
  input: RecordBookingOnlineChargeLedgerInput,
  feesMajor: number,
): Record<string, unknown> {
  return {
    reference: input.reference,
    fee_source: input.feeSource ?? `${input.provider}_webhook`,
    fee_journaled: feesMajor,
    ...(input.metadata ?? {}),
  };
}

function resolveBookingLevelAmounts(
  bookingData: BookingRow,
  overrides?: RecordBookingOnlineChargeLedgerInput["bookingLevelAmountOverrides"],
): { tip: number; tax: number; travel: number; platformFee: number } {
  return {
    tip: Number(overrides?.tip ?? bookingData.tip_amount ?? 0),
    tax: Number(overrides?.tax ?? bookingData.tax_amount ?? 0),
    travel: Number(overrides?.travel ?? bookingData.travel_fee ?? 0),
    platformFee: Number(
      overrides?.platformFee ??
        storedPlatformFeeAmount({
          platform_fee_amount: bookingData.platform_fee_amount,
          service_fee_amount:
            bookingData.service_fee_amount ?? bookingData.platform_service_fee,
        }),
    ),
  };
}

function platformFeeAlreadyPosted(existingTypes: Set<string>): boolean {
  return existingTypes.has("platform_fee") || existingTypes.has("service_fee");
}

type PaymentSourceRow = { source_payment_id?: string | null };

/**
 * Load `payment` source ids for a booking. `null` means the read failed;
 * callers fail closed and skip rather than post a second copy of the same cash.
 */
async function loadPaymentSourceRows(
  supabase: SupabaseClient,
  bookingId: string,
): Promise<PaymentSourceRow[] | null> {
  const { data, error } = await supabase
    .from("finance_transactions")
    .select("source_payment_id")
    .eq("booking_id", bookingId)
    .eq("transaction_type", "payment");
  if (error || !data) return null;
  return data as PaymentSourceRow[];
}

/**
 * Retry of a charge that already has a `payment_transactions` row.
 * No source id, or a legacy payment row with no source id, cannot be told apart
 * from this charge, so treat it as posted. A new source id against only
 * attributed rows is a crash backfill and must still be written.
 */
function isRetryChargeAlreadyPosted(
  rows: PaymentSourceRow[],
  sourcePaymentId: string | null,
): boolean {
  if (!sourcePaymentId) return rows.length > 0;
  if (rows.some((row) => !row.source_payment_id)) return true;
  return rows.some((row) => String(row.source_payment_id) === sourcePaymentId);
}

/**
 * A new charge. An existing payment row is an earlier charge, including rows
 * written before source_payment_id existed. Skip only when this source id is
 * already on a payment row.
 */
function isThisSourcePaymentAlreadyPosted(
  rows: PaymentSourceRow[],
  sourcePaymentId: string | null,
): boolean {
  if (!sourcePaymentId) return false;
  return rows.some((row) => String(row.source_payment_id ?? "") === sourcePaymentId);
}

export async function recordBookingOnlineChargeLedger(
  supabase: SupabaseClient,
  input: RecordBookingOnlineChargeLedgerInput,
): Promise<RecordBookingOnlineChargeLedgerResult> {
  const { data: booking, error: bookingError } = await supabase
    .from("bookings")
    .select(
      "id, booking_number, provider_id, tenant_id, currency, total_amount, additional_charges_amount, tip_amount, tax_amount, travel_fee, platform_fee_amount, service_fee_amount, platform_service_fee, promotion_discount_amount, membership_discount_amount, loyalty_discount_amount",
    )
    .eq("id", input.bookingId)
    .maybeSingle();

  if (bookingError || !booking) {
    return { ok: false, reason: "booking_not_found", error: bookingError };
  }

  const bookingData = booking as BookingRow;
  const financeTenantId = await resolveTenantIdForFinanceLedger(supabase, {
    tenant_id: bookingData.tenant_id,
    provider_id: bookingData.provider_id,
  });
  const vatHeldForProviderPayout = await isFeatureEnabledServer(
    FEATURE_FLAG_KEYS.FINANCE_PROVIDER_VAT_PAYOUT,
    financeTenantId,
  );
  const taxLegMetadata = (): Record<string, unknown> | undefined =>
    vatHeldForProviderPayout ? { vat_held_for_provider: true } : undefined;

  const { data: existingPaymentTxForRef } = await supabase
    .from("payment_transactions")
    .select("id")
    .eq("provider", input.provider)
    .eq("reference", input.reference)
    .maybeSingle();

  const { data: existingFinancePaymentRow } = await supabase
    .from("finance_transactions")
    .select("id")
    .eq("booking_id", input.bookingId)
    .eq("transaction_type", "payment")
    .maybeSingle();
  const isSecondCharge = Boolean(existingFinancePaymentRow);

  if (existingPaymentTxForRef && existingFinancePaymentRow) {
    // A `payment` row on the booking does not prove *this* charge was posted: a second
    // charge (pay-remaining, top-up) always finds the first charge's row. Attribute via
    // source_payment_id so a crash between the payment_transactions and finance inserts
    // is backfilled on retry instead of being silently skipped.
    const paymentSources = await loadPaymentSourceRows(supabase, input.bookingId);
    if (
      paymentSources == null ||
      isRetryChargeAlreadyPosted(paymentSources, input.sourcePaymentId ?? null)
    ) {
      return { ok: true, skipped: true, isSecondCharge: false };
    }
  }

  const bookingCurrency = bookingData.currency?.trim() || "ZAR";
  const amountInCurrency = Math.max(0, Number(input.amountMajor || 0));
  const feesInCurrency = Math.max(0, Number(input.feesMajor ?? 0));
  const netAmount = subtractMoney(amountInCurrency, feesInCurrency, bookingCurrency);
  const walletAmountFromMeta = Math.max(0, Number(input.walletAmountApplied ?? 0));
  const giftCardAmountFromMeta = Math.max(0, Number(input.giftCardAmountApplied ?? 0));
  const totalCollectedForCommission = addMoney(
    addMoney(amountInCurrency, walletAmountFromMeta, bookingCurrency),
    giftCardAmountFromMeta,
    bookingCurrency,
  );

  const resolvedLevels = resolveBookingLevelAmounts(bookingData, input.bookingLevelAmountOverrides);
  const incrementalTip = Math.max(0, Number(input.incrementalTipAmount ?? 0));
  const baseTip = Math.max(0, resolvedLevels.tip);
  const tipAmount = addMoney(baseTip, incrementalTip, bookingCurrency);
  const taxAmount = resolvedLevels.tax;
  const travelFee = resolvedLevels.travel;
  const serviceFeeAmount = resolvedLevels.platformFee;

  const settledAdditional = Math.max(0, Number(bookingData.additional_charges_amount ?? 0));
  const bookingTotal = Math.max(
    0,
    subtractMoney(Number(bookingData.total_amount || 0), settledAdditional, bookingCurrency),
  );
  const commissionContext = await fetchBookingCommissionContext(supabase, input.bookingId, {
    chargeAmount: totalCollectedForCommission,
    excludeReference: input.reference,
    excludePaymentId: input.sourcePaymentId ?? null,
  });
  const postBookingLevelFees =
    !input.isDeposit && !commissionContext.bookingLevelItemsAlreadyPosted;
  // Booking-level legs this run will still post (second-charge catch-up). Must be
  // netted off the residual before allocation, otherwise that cash is allocated to
  // provider_earnings and the catch-up insert counts it a second time.
  const pendingCatchUpNet =
    sumPendingBookingLevelCatchUpNet({
      tipAmount: baseTip,
      travelFee,
      platformFee: serviceFeeAmount,
      taxAmount,
      existingTypes: commissionContext.existingBookingLevelTypes,
    }) + incrementalTip;
  const postedLegsForResidual =
    commissionContext.postedLegsSum +
    (commissionContext.bookingLevelItemsAlreadyPosted ? pendingCatchUpNet : 0);
  const commissionBase = resolveCommissionBaseForBookingPayment({
    paymentAmount: totalCollectedForCommission,
    bookingTotal,
    platformFee: serviceFeeAmount,
    tip: tipAmount,
    tax: taxAmount,
    travel: travelFee,
    postedLegsSum: postedLegsForResidual,
    cumulativePaid: commissionContext.cumulativePaid,
    bookingLevelItemsAlreadyPosted: commissionContext.bookingLevelItemsAlreadyPosted,
  });

  const commissionMode = input.commissionMode ?? "platform_settings";
  const commissionRate =
    commissionMode === "provider_collected"
      ? 0
      : await resolveCommissionPercentageForBooking(supabase, {
          bookingId: input.bookingId,
          tenantId: financeTenantId,
          providerId: bookingData.provider_id ?? null,
        });
  const platformCommission =
    commissionRate > 0 ? percentOf(commissionBase, commissionRate, bookingCurrency) : 0;
  const providerEarnings =
    commissionMode === "provider_collected"
      ? commissionBase
      : subtractMoney(commissionBase, platformCommission, bookingCurrency);
  const paymentNet =
    commissionMode === "provider_collected" ? 0 : platformCommission;

  const webhookNow = new Date().toISOString();
  const bookingNumber = bookingData.booking_number ?? input.bookingId;
  const sourcePaymentId = input.sourcePaymentId ?? null;
  const auditLegStyle = input.auditLegStyle ?? "shared";
  const paymentDescription =
    input.descriptions?.payment ?? `Payment for booking ${bookingNumber}`;
  const earningsDescription =
    input.descriptions?.providerEarnings ?? `Provider earnings for booking ${bookingNumber}`;
  const secondPaymentDescription =
    input.descriptions?.payment ?? `Payment (charge 2) for booking ${bookingNumber}`;
  const secondEarningsDescription =
    input.descriptions?.providerEarnings ??
    `Provider earnings (charge 2) for booking ${bookingNumber}`;

  if (!existingPaymentTxForRef) {
    const paymentTxRow: Record<string, unknown> = {
      booking_id: input.bookingId,
      reference: input.reference,
      amount: amountInCurrency,
      fees: feesInCurrency,
      net_amount: netAmount,
      status: "success",
      provider: input.provider,
      metadata: {
        ...(input.metadata ?? {}),
        fee_source: input.feeSource ?? `${input.provider}_webhook`,
        customer_email: input.customerEmail ?? null,
      },
      created_at: webhookNow,
      currency: bookingCurrency,
    };
    if (input.paymentTransactionType) {
      paymentTxRow.transaction_type = input.paymentTransactionType;
    }
    const { error: paymentTxInsertError } = await supabase
      .from("payment_transactions")
      .insert(paymentTxRow);

    if (paymentTxInsertError) {
      if (paymentTxInsertError.code === "23505") {
        return { ok: true, skipped: true, isSecondCharge };
      }
      return { ok: false, reason: "insert_failed", error: paymentTxInsertError };
    }
  }

  if (!isSecondCharge) {
    const paymentSources = await loadPaymentSourceRows(supabase, input.bookingId);
    if (
      paymentSources == null ||
      isRetryChargeAlreadyPosted(paymentSources, sourcePaymentId)
    ) {
      return { ok: true, skipped: true, isSecondCharge: false };
    }

    const { error: paymentInsertError } = await supabase.from("finance_transactions").insert(
      withSourcePaymentId(
        {
          booking_id: input.bookingId,
          provider_id: bookingData.provider_id ?? null,
          tenant_id: financeTenantId,
          transaction_type: "payment",
          amount: commissionBase,
          fees: feesInCurrency,
          commission: platformCommission,
          net: paymentNet,
          description: paymentDescription,
          metadata: paymentLedgerMetadata(input, feesInCurrency),
          created_at: webhookNow,
        },
        sourcePaymentId,
        bookingCurrency,
      ),
    );
    if (paymentInsertError) {
      if (paymentInsertError.code === "23505") {
        return { ok: true, skipped: true, isSecondCharge: false };
      }
      return { ok: false, reason: "insert_failed", error: paymentInsertError };
    }

    const { error: earningsInsertError } = await supabase.from("finance_transactions").insert(
      withSourcePaymentId(
        {
          booking_id: input.bookingId,
          provider_id: bookingData.provider_id ?? null,
          tenant_id: financeTenantId,
          transaction_type: "provider_earnings",
          amount: providerEarnings,
          fees: 0,
          commission: 0,
          net: providerEarnings,
          description: earningsDescription,
          created_at: webhookNow,
        },
        sourcePaymentId,
        bookingCurrency,
      ),
    );
    if (earningsInsertError) {
      return { ok: false, reason: "insert_failed", error: earningsInsertError };
    }

    if (postBookingLevelFees && serviceFeeAmount > 0) {
      await supabase.from("finance_transactions").insert(
        withSourcePaymentId(
          {
            booking_id: input.bookingId,
            provider_id: bookingData.provider_id ?? null,
            tenant_id: financeTenantId,
            transaction_type: "platform_fee",
            amount: serviceFeeAmount,
            fees: 0,
            commission: 0,
            net: serviceFeeAmount,
            description: `Platform fee for booking ${bookingNumber}`,
            created_at: webhookNow,
          },
          sourcePaymentId,
          bookingCurrency,
        ),
      );
    }

    if (postBookingLevelFees) {
      await supabase.from("finance_transactions").insert(
        [
          ...(tipAmount > 0
            ? [
                withSourcePaymentId(
                  {
                    booking_id: input.bookingId,
                    provider_id: bookingData.provider_id ?? null,
                    tenant_id: financeTenantId,
                    transaction_type: "tip",
                    amount: tipAmount,
                    fees: 0,
                    commission: 0,
                    net: tipAmount,
                    description: `Tip for booking ${bookingNumber}`,
                    created_at: webhookNow,
                  },
                  sourcePaymentId,
                  bookingCurrency,
                ),
              ]
            : []),
          ...(taxAmount > 0
            ? [
                withSourcePaymentId(
                  {
                    booking_id: input.bookingId,
                    provider_id: bookingData.provider_id ?? null,
                    tenant_id: financeTenantId,
                    transaction_type: "tax",
                    amount: taxAmount,
                    fees: 0,
                    commission: 0,
                    net: 0,
                    description: `Tax for booking ${bookingNumber}`,
                    metadata: taxLegMetadata(),
                    created_at: webhookNow,
                  },
                  sourcePaymentId,
                  bookingCurrency,
                ),
              ]
            : []),
          ...(travelFee > 0
            ? [
                withSourcePaymentId(
                  {
                    booking_id: input.bookingId,
                    provider_id: bookingData.provider_id ?? null,
                    tenant_id: financeTenantId,
                    transaction_type: "travel_fee",
                    amount: travelFee,
                    fees: 0,
                    commission: 0,
                    net: travelFee,
                    description: `Travel fee for booking ${bookingNumber}`,
                    created_at: webhookNow,
                  },
                  sourcePaymentId,
                  bookingCurrency,
                ),
              ]
            : []),
        ],
      );
    } else if (incrementalTip > 0 && !input.isDeposit) {
      await supabase.from("finance_transactions").insert(
        withSourcePaymentId(
          {
            booking_id: input.bookingId,
            provider_id: bookingData.provider_id ?? null,
            tenant_id: financeTenantId,
            transaction_type: "tip",
            amount: incrementalTip,
            fees: 0,
            commission: 0,
            net: incrementalTip,
            description: `Tip for booking ${bookingNumber}`,
            created_at: webhookNow,
          },
          sourcePaymentId,
          bookingCurrency,
        ),
      );
    }
  } else {
    const paymentSources = await loadPaymentSourceRows(supabase, input.bookingId);
    if (
      paymentSources == null ||
      isThisSourcePaymentAlreadyPosted(paymentSources, sourcePaymentId)
    ) {
      return { ok: true, skipped: true, isSecondCharge: true };
    }

    const { error: secondChargeInsertError } = await supabase.from("finance_transactions").insert([
      withSourcePaymentId(
        {
          booking_id: input.bookingId,
          provider_id: bookingData.provider_id ?? null,
          tenant_id: financeTenantId,
          transaction_type: "payment",
          amount: commissionBase,
          fees: feesInCurrency,
          commission: platformCommission,
          net: paymentNet,
          description: secondPaymentDescription,
          metadata: paymentLedgerMetadata(input, feesInCurrency),
          created_at: webhookNow,
        },
        sourcePaymentId,
        bookingCurrency,
      ),
      withSourcePaymentId(
        {
          booking_id: input.bookingId,
          provider_id: bookingData.provider_id ?? null,
          tenant_id: financeTenantId,
          transaction_type: "provider_earnings",
          amount: providerEarnings,
          fees: 0,
          commission: 0,
          net: providerEarnings,
          description: secondEarningsDescription,
          created_at: webhookNow,
        },
        sourcePaymentId,
        bookingCurrency,
      ),
    ]);
    if (secondChargeInsertError) {
      if (secondChargeInsertError.code === "23505") {
        return { ok: true, skipped: true, isSecondCharge: true };
      }
      return { ok: false, reason: "insert_failed", error: secondChargeInsertError };
    }

    const { data: existingBookingLevelRows } = await supabase
      .from("finance_transactions")
      .select("transaction_type")
      .eq("booking_id", input.bookingId)
      .in("transaction_type", ["tip", "tax", "travel_fee", "platform_fee", "service_fee"]);
    const existingTypes = new Set(
      ((existingBookingLevelRows ?? []) as Array<{ transaction_type?: string }>).map((r) =>
        String(r.transaction_type ?? ""),
      ),
    );
    const deferred: Array<Record<string, unknown>> = [];
    if (serviceFeeAmount > 0 && !platformFeeAlreadyPosted(existingTypes)) {
      deferred.push(
        withSourcePaymentId(
          {
            booking_id: input.bookingId,
            provider_id: bookingData.provider_id ?? null,
            tenant_id: financeTenantId,
            transaction_type: "platform_fee",
            amount: serviceFeeAmount,
            fees: 0,
            commission: 0,
            net: serviceFeeAmount,
            description: `Platform fee for booking ${bookingNumber}`,
            created_at: webhookNow,
          },
          sourcePaymentId,
          bookingCurrency,
        ),
      );
    }
    const tipToPost = addMoney(existingTypes.has("tip") ? 0 : baseTip, incrementalTip, bookingCurrency);
    if (tipToPost > 0) {
      deferred.push(
        withSourcePaymentId(
          {
            booking_id: input.bookingId,
            provider_id: bookingData.provider_id ?? null,
            tenant_id: financeTenantId,
            transaction_type: "tip",
            amount: tipToPost,
            fees: 0,
            commission: 0,
            net: tipToPost,
            description: `Tip for booking ${bookingNumber}`,
            created_at: webhookNow,
          },
          sourcePaymentId,
          bookingCurrency,
        ),
      );
    }
    if (taxAmount > 0 && !existingTypes.has("tax")) {
      deferred.push(
        withSourcePaymentId(
          {
            booking_id: input.bookingId,
            provider_id: bookingData.provider_id ?? null,
            tenant_id: financeTenantId,
            transaction_type: "tax",
            amount: taxAmount,
            fees: 0,
            commission: 0,
            net: 0,
            description: `Tax for booking ${bookingNumber}`,
            metadata: taxLegMetadata(),
            created_at: webhookNow,
          },
          sourcePaymentId,
          bookingCurrency,
        ),
      );
    }
    if (travelFee > 0 && !existingTypes.has("travel_fee")) {
      deferred.push(
        withSourcePaymentId(
          {
            booking_id: input.bookingId,
            provider_id: bookingData.provider_id ?? null,
            tenant_id: financeTenantId,
            transaction_type: "travel_fee",
            amount: travelFee,
            fees: 0,
            commission: 0,
            net: travelFee,
            description: `Travel fee for booking ${bookingNumber}`,
            created_at: webhookNow,
          },
          sourcePaymentId,
          bookingCurrency,
        ),
      );
    }
    if (deferred.length > 0) {
      await supabase.from("finance_transactions").insert(deferred);
    }
  }

  const attachSourceForAudit = auditLegStyle === "shared";
  const dedupeScope =
    auditLegStyle === "paystack_pay_remaining" ? "booking_and_reference" : "booking";

  await postBookingAuditLedgerLegsIfMissing(supabase, {
    bookingId: input.bookingId,
    providerId: bookingData.provider_id ?? null,
    tenantId: financeTenantId,
    bookingNumber,
    sourcePaymentId,
    walletAmount: walletAmountFromMeta,
    giftCardAmount: giftCardAmountFromMeta,
    promotionDiscount: Number(bookingData.promotion_discount_amount ?? 0),
    membershipDiscount: Number(bookingData.membership_discount_amount ?? 0),
    loyaltyDiscount: Number(bookingData.loyalty_discount_amount ?? 0),
    currency: bookingCurrency,
    createdAt: webhookNow,
    descriptionStyle: auditLegStyle,
    attachSourcePaymentId: attachSourceForAudit,
    dedupeScope,
    reference: input.reference,
  });

  if (tipAmount > 0) {
    void import("@/lib/notifications/notify-staff-event")
      .then(({ notifyStaffTipReceivedForBooking }) =>
        notifyStaffTipReceivedForBooking(supabase, input.bookingId, {
          currency: bookingCurrency,
        }),
      )
      .catch(() => undefined);
  }

  return { ok: true, skipped: false, isSecondCharge };
}
