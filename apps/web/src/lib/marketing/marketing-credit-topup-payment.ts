/**
 * Marketing credit topup payment — single idempotent finance recorder.
 *
 * Mirrors `recordAdsBudgetOrderPayment`: posts the platform-finance side of a
 * provider marketing credit purchase (Paystack) so the cash received is
 * attributed in `payment_transactions` + `finance_transactions` and the
 * double-entry shadow ledger (DR Cash 1000 / CR Marketing revenue 3400).
 *
 * The provider-facing prepaid balance is updated separately by
 * `applyMarketingTopupFromPaystackSuccess` (credits.ts). This function only
 * owns the *platform finance attribution*. Both are idempotent on the Paystack
 * reference so duplicate webhooks / verify-after-webhook are no-ops.
 *
 * Phase 11 accrual: posts deferred revenue (`net = 0` on the cash leg).
 * Recognition rows are inserted when credits are consumed.
 * (refund/chargeback) posts `provider_marketing_credit_refund`.
 */
import { subtractMoney } from "@beautonomi/utils";

import type { SupabaseClient } from "@supabase/supabase-js";
import { resolveTenantIdForFinanceLedger } from "@/lib/finance/resolve-tenant-id-for-ledger";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";

export type RecordMarketingCreditTopupResult = {
  recorded: boolean;
  alreadyRecorded: boolean;
};

/**
 * Record platform finance for a successful marketing credit topup.
 * Idempotent on the Paystack reference (checked against payment_transactions).
 */
export async function recordMarketingCreditTopupPayment(params: {
  supabase: SupabaseClient;
  providerId: string;
  reference: string;
  /** Gross paid amount in major units (ZAR), already converted from kobo/cents. */
  amountMajor: number;
  /** Paystack fees in major units, already converted. */
  feesMajor?: number;
  currency?: string | null;
  metadata?: Record<string, unknown>;
  paymentProvider?: "paystack" | "stripe" | "flutterwave";
}): Promise<RecordMarketingCreditTopupResult> {
  const { supabase, providerId, reference, paymentProvider = "paystack" } = params;
  const amountMajor = Number(params.amountMajor) || 0;
  const feesMajor = Number(params.feesMajor ?? 0) || 0;

  if (!providerId || !reference || amountMajor <= 0) {
    return { recorded: false, alreadyRecorded: false };
  }

  const financeTenantId = await resolveTenantIdForFinanceLedger(supabase, {
    tenant_id: typeof params.metadata?.tenant_id === "string" ? (params.metadata.tenant_id as string) : null,
    provider_id: providerId,
  });

  const resolvedCurrency =
    params.currency ||
    (await (async () => {
      if (!financeTenantId) return LAST_RESORT_CURRENCY;
      const { data: tenantRow } = await supabase
        .from("tenants")
        .select("default_currency")
        .eq("id", financeTenantId)
        .maybeSingle();
      return (tenantRow as { default_currency?: string | null } | null)?.default_currency ?? LAST_RESORT_CURRENCY;
    })());

  const nowIso = new Date().toISOString();
  const netAmount = subtractMoney(amountMajor, feesMajor, resolvedCurrency);

  const { data: existingPaymentTx, error: paymentLookupError } = await supabase
    .from("payment_transactions")
    .select("id, status")
    .eq("provider", paymentProvider)
    .eq("reference", reference)
    .maybeSingle();
  if (paymentLookupError) {
    console.error("[marketing_topup] payment lookup failed:", paymentLookupError);
    throw paymentLookupError;
  }
  const existingPaymentStatus = String(
    (existingPaymentTx as { status?: string } | null)?.status ?? "",
  ).toLowerCase();
  if (existingPaymentTx && existingPaymentStatus === "failed") {
    await supabase
      .from("payment_transactions")
      .delete()
      .eq("id", (existingPaymentTx as { id: string }).id);
  }
  if (!existingPaymentTx || existingPaymentStatus === "failed") {
    const { error: paymentError } = await supabase.from("payment_transactions").insert({
      booking_id: null,
      reference,
      amount: amountMajor,
      fees: feesMajor,
      net_amount: netAmount,
      currency: resolvedCurrency,
      status: "success",
      provider: paymentProvider,
      transaction_type: "charge",
      metadata: {
        kind: "marketing_credit_topup",
        provider_id: providerId,
        currency: params.currency ?? null,
      },
      created_at: nowIso,
    });
    if (paymentError && (paymentError as { code?: string }).code !== "23505") {
      console.error("[marketing_topup] payment_transactions insert failed:", paymentError);
      throw new Error("marketing credit payment was not recorded");
    }
  }

  const { data: existingFinance, error: financeLookupError } = await supabase
    .from("finance_transactions")
    .select("id")
    .eq("provider_id", providerId)
    .eq("transaction_type", "provider_marketing_credit_topup")
    .contains("metadata", { paystack_reference: reference })
    .maybeSingle();
  if (financeLookupError) {
    console.error("[marketing_topup] finance lookup failed:", financeLookupError);
    throw financeLookupError;
  }
  if (existingFinance) {
    return { recorded: false, alreadyRecorded: true };
  }

  const { error: financeErr } = await supabase.from("finance_transactions").insert({
    booking_id: null,
    provider_id: providerId,
    tenant_id: financeTenantId,
    transaction_type: "provider_marketing_credit_topup",
    amount: amountMajor,
    fees: feesMajor,
    commission: 0,
    net: 0,
    currency: resolvedCurrency,
    description: "Marketing credit top-up (pre-pay)",
    metadata: {
      kind: "marketing_credit_topup",
      paystack_reference: reference,
      recognition_basis: "consumption",
    },
    created_at: nowIso,
  });

  if (financeErr) {
    const code = String((financeErr as { code?: string }).code || "");
    if (code === "23505") {
      return { recorded: false, alreadyRecorded: true };
    }
    throw financeErr;
  }

  return { recorded: true, alreadyRecorded: false };
}

/**
 * Reverse a marketing credit purchase (refund / chargeback). Does TWO things,
 * each independently idempotent:
 *
 *   1. Operational: claws back unspent purchased credits (clamped at zero, so
 *      already-spent credits don't go negative) via the marketing ledger.
 *   2. Finance: posts a negative provider_marketing_credit_refund row; the
 *      shadow trigger debits Marketing revenue and credits Cash.
 *
 * Safe to replay (duplicate refund webhook + dispute for the same charge).
 */
export async function reverseMarketingCreditTopupPayment(params: {
  supabase: SupabaseClient;
  providerId: string;
  reference: string;
  amountMajor: number;
  reason: string;
}): Promise<{ reversed: boolean; alreadyReversed: boolean; clawedZar: number }> {
  const { supabase, providerId, reference, reason } = params;
  const amountMajor = Number(params.amountMajor) || 0;
  if (!providerId || !reference || amountMajor <= 0) {
    return { reversed: false, alreadyReversed: false, clawedZar: 0 };
  }

  // 1) Operational clawback of unspent purchased credits (idempotent, clamped).
  let clawedZar = 0;
  try {
    const { clawbackPurchasedMarketingBalance } = await import("@/lib/marketing/credits");
    const claw = await clawbackPurchasedMarketingBalance({
      providerId,
      amountZar: amountMajor,
      idempotencyKey: `marketing_topup_refund:${reference}`,
      reason: "refund",
      metadata: {
        kind: "marketing_credit_topup_refund",
        paystack_reference: reference,
        refund_reason: reason,
      },
      supabase,
    });
    if (claw.ok) clawedZar = claw.clawed_zar;
  } catch (clawError) {
    console.error("[marketing_topup_refund] balance clawback failed:", clawError);
  }

  // 2) Finance contra (idempotent on provider + reference).
  const { data: existingReversal } = await supabase
    .from("finance_transactions")
    .select("id")
    .eq("provider_id", providerId)
    .eq("transaction_type", "provider_marketing_credit_refund")
    .contains("metadata", { paystack_reference: reference })
    .maybeSingle();
  if (existingReversal) {
    return { reversed: false, alreadyReversed: true, clawedZar };
  }

  const nowIso = new Date().toISOString();
  const financeTenantId = await resolveTenantIdForFinanceLedger(supabase, {
    tenant_id: null,
    provider_id: providerId,
  });
  const { data: originalTopup } = await supabase
    .from("finance_transactions")
    .select("currency")
    .eq("provider_id", providerId)
    .eq("transaction_type", "provider_marketing_credit_topup")
    .contains("metadata", { paystack_reference: reference })
    .maybeSingle();
  const originalCurrency = String(
    (originalTopup as { currency?: string | null } | null)?.currency ?? "",
  ).trim();

  await supabase.from("finance_transactions").insert({
    booking_id: null,
    provider_id: providerId,
    tenant_id: financeTenantId,
    transaction_type: "provider_marketing_credit_refund",
    amount: -amountMajor,
    fees: 0,
    commission: 0,
    net: -amountMajor,
    currency: originalCurrency || LAST_RESORT_CURRENCY,
    description: `Marketing credit top-up reversed (${reason})`,
    metadata: {
      kind: "marketing_credit_topup_refund",
      paystack_reference: reference,
      reason,
    },
    created_at: nowIso,
  });

  return { reversed: true, alreadyReversed: false, clawedZar };
}
