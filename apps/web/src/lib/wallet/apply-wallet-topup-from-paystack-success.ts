/**
 * Shared wallet top-up completion after a successful Paystack charge (webhook + /api/paystack/verify).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { convertFromSmallestUnit } from "@/lib/payments/paystack";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import { resolveTenantIdForFinanceLedger } from "@/lib/finance/resolve-tenant-id-for-ledger";

async function lastResortCurrencyFromTenantId(tenantId: string | null | undefined): Promise<string> {
  if (tenantId) {
    const tr = await getTenantRegionConfig(tenantId);
    return tr?.defaultCurrency ?? LAST_RESORT_CURRENCY;
  }
  return LAST_RESORT_CURRENCY;
}

function walletLedgerCurrency(value: string | null | undefined): string {
  const code = String(value ?? "").trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : LAST_RESORT_CURRENCY;
}

export type WalletTopupPaystackPayload = {
  reference: string;
  metadata: { wallet_topup_id?: string; tenant_id?: string; [k: string]: unknown };
  amount: number;
  /** Gateway fee for this charge (Paystack `data.fees`, smallest-unit integer). */
  fees?: number;
  paymentProvider?: "paystack" | "stripe" | "flutterwave";
};

async function recordWalletTopupLedger(
  supabase: SupabaseClient,
  input: {
    topupId: string;
    reference: string;
    amountInCurrency: number;
    feesInCurrency: number;
    paymentProvider: "paystack" | "stripe" | "flutterwave";
    metadata: WalletTopupPaystackPayload["metadata"];
    tenantId: string | null;
    currency: string;
  },
): Promise<void> {
  const { data: existingReceipt, error: receiptLookupError } = await supabase
    .from("payment_transactions")
    .select("id")
    .eq("reference", input.reference)
    .eq("transaction_type", "wallet_topup")
    .limit(1)
    .maybeSingle();
  if (receiptLookupError) {
    console.error("[wallet_topup] payment lookup failed:", receiptLookupError);
    throw receiptLookupError;
  }
  if (!existingReceipt) {
    const { error: paymentError } = await supabase.from("payment_transactions").insert({
      booking_id: null,
      reference: input.reference,
      amount: input.amountInCurrency,
      fees: input.feesInCurrency,
      net_amount: input.amountInCurrency,
      currency: input.currency,
      status: "success",
      provider: input.paymentProvider,
      transaction_type: "wallet_topup",
      metadata: { ...input.metadata, fee_source: input.paymentProvider },
      created_at: new Date().toISOString(),
    });
    if (paymentError && (paymentError as { code?: string }).code !== "23505") {
      console.error("[wallet_topup] payment_transactions insert failed:", paymentError);
      throw new Error("wallet topup payment was not recorded");
    }
  }

  const description = `Wallet topup: ${input.topupId}`;
  const { data: existingFinance, error: financeLookupError } = await supabase
    .from("finance_transactions")
    .select("id")
    .eq("transaction_type", "wallet_topup")
    .eq("description", description)
    .limit(1)
    .maybeSingle();
  if (financeLookupError) {
    console.error("[wallet_topup] finance lookup failed:", financeLookupError);
    throw financeLookupError;
  }
  if (existingFinance) return;

  const { error: finErr } = await supabase.from("finance_transactions").insert({
    booking_id: null,
    provider_id: null,
    tenant_id: input.tenantId,
    transaction_type: "wallet_topup",
    amount: input.amountInCurrency,
    fees: input.feesInCurrency,
    commission: 0,
    net: input.amountInCurrency,
    currency: input.currency,
    description,
    metadata: {
      ...input.metadata,
      reference: input.reference,
      wallet_topup_id: input.topupId,
    },
    created_at: new Date().toISOString(),
  });
  if (finErr) {
    const msg = String((finErr as { message?: string }).message || finErr || "");
    const code = String((finErr as { code?: string }).code || "");
    if (code === "23505" || msg.toLowerCase().includes("duplicate") || msg.toLowerCase().includes("unique")) {
      return;
    }
    console.error("[wallet_topup] finance_transactions insert failed:", finErr);
    throw finErr;
  }
}

/**
 * Idempotent: marks wallet_topups paid and credits user wallet (same as Paystack webhook path).
 * A wallet credit that was already saved still posts the payment and the finance row when they are missing.
 */
export async function applyWalletTopupFromSuccessfulPaystackCharge(
  payload: WalletTopupPaystackPayload,
  supabase: SupabaseClient,
): Promise<void> {
  const topupId = payload.metadata.wallet_topup_id as string | undefined;
  if (!topupId) return;
  const paymentProvider = payload.paymentProvider ?? "paystack";

  const { data: topup } = await supabase.from("wallet_topups").select("*").eq("id", topupId).single();
  if (!topup) return;

  type TopupRow = { status?: string; currency?: string; user_id?: string; tenant_id?: string | null };
  const topupRow = topup as TopupRow;
  const enteredPaid = topupRow.status === "paid";

  let resolvedTenantId = topupRow.tenant_id ?? null;
  const metaTenant = payload.metadata?.tenant_id as string | undefined;
  if (!resolvedTenantId && metaTenant) resolvedTenantId = metaTenant;
  if (!resolvedTenantId && topupRow.user_id) {
    const { data: urow } = await supabase
      .from("users")
      .select("preferred_home_tenant_id")
      .eq("id", topupRow.user_id)
      .maybeSingle();
    resolvedTenantId = (urow as { preferred_home_tenant_id?: string | null } | null)?.preferred_home_tenant_id ?? null;
  }

  const currency = topupRow.currency ?? (await lastResortCurrencyFromTenantId(resolvedTenantId));
  const amountInCurrency = convertFromSmallestUnit(payload.amount || 0, currency);
  const feesInCurrency = convertFromSmallestUnit(payload.fees || 0, currency);

  const topupWalletTenantId = await resolveTenantIdForFinanceLedger(supabase, {
    tenant_id: resolvedTenantId,
    provider_id: null,
  });

  const recordLedger = () =>
    recordWalletTopupLedger(supabase, {
      topupId,
      reference: payload.reference,
      amountInCurrency,
      feesInCurrency,
      paymentProvider,
      metadata: payload.metadata,
      tenantId: topupWalletTenantId,
      currency: walletLedgerCurrency(currency),
    });

  // The wallet credit is applied once. A later delivery still posts the payment
  // and the finance row when those were missing.
  const { data: existingCredit } = await supabase
    .from("wallet_transactions")
    .select("id")
    .eq("reference_id", topupId)
    .eq("reference_type", "wallet_topup")
    .limit(1)
    .maybeSingle();
  if (existingCredit) {
    await recordLedger();
    return;
  }

  // Atomically claim pending|failed -> paid. Cancel-page failure marks the
  // top-up failed; a later capture on the same reference must still credit.
  const { data: claimed } = await supabase
    .from("wallet_topups")
    .update({
      status: "paid",
      paid_at: new Date().toISOString(),
      paystack_reference: payload.reference,
      updated_at: new Date().toISOString(),
      tenant_id: topupWalletTenantId,
    })
    .eq("id", topupId)
    .in("status", ["pending", "failed"])
    .select("id")
    .maybeSingle();

  if (!claimed) {
    // We lost the atomic claim. If the top-up was still pending/failed on entry,
    // a concurrent caller won the race and will credit — so we must NOT credit
    // again. Only heal a genuinely stranded top-up that was already marked paid
    // on entry but never got a wallet credit.
    if (!enteredPaid) return;
    await supabase
      .from("wallet_topups")
      .update({ paystack_reference: payload.reference, updated_at: new Date().toISOString() })
      .eq("id", topupId);
    console.warn(`[wallet_topup] Healing stranded paid top-up without credit: ${topupId}`);
  }

  const { error: creditError } = await supabase.rpc("wallet_credit_admin", {
    p_user_id: topupRow.user_id,
    p_amount: amountInCurrency,
    p_currency: currency,
    p_description: `Wallet top up (${currency} ${amountInCurrency})`,
    p_reference_id: topupId,
    p_reference_type: "wallet_topup",
    p_tenant_id: topupWalletTenantId,
    // DB-level idempotency: even if the stranded-paid heal path runs concurrently
    // with another caller, the credit is applied at most once for this top-up.
    p_idempotency_key: `wallet_topup:${topupId}`,
  });
  // Do NOT swallow a failed credit. The top-up is already marked paid above, so
  // a silent failure here is the "I paid but my balance never moved" bug. Throw
  // so the verify endpoint / webhook reports failure and retries — the ledger
  // idempotency guard + stranded-paid healing above re-credit safely on retry.
  if (creditError) {
    console.error(
      `[wallet_topup] wallet_credit_admin failed for top-up ${topupId}:`,
      creditError.message,
    );
    throw new Error(`Wallet credit failed for top-up ${topupId}: ${creditError.message}`);
  }

  await recordLedger();
}
