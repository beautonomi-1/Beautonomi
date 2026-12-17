import type { NextRequest } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";

/** Three-letter ISO currency, or null when the value cannot be stored on a wallet. */
export function normalizeSignupCurrency(value: unknown): string | null {
  const code = String(value ?? "").trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : null;
}

/**
 * Currency stamped into auth user metadata. The live signup trigger
 * (`handle_new_user`) reads `raw_user_meta_data.currency` and otherwise stores ZAR.
 */
export async function signupWalletCurrencyFromRequest(request: NextRequest | Request): Promise<string> {
  try {
    const { resolveTenantIdWithZaFallback } = await import("@/lib/tenant/resolve-tenant-from-db");
    const { getTenantRegionConfig } = await import("@/lib/regions/config");
    const tenantId = await resolveTenantIdWithZaFallback(request as NextRequest);
    const region = tenantId ? await getTenantRegionConfig(tenantId) : null;
    return normalizeSignupCurrency(region?.defaultCurrency) ?? LAST_RESORT_CURRENCY;
  } catch {
    return LAST_RESORT_CURRENCY;
  }
}

/**
 * A brand-new wallet with no balance takes the salon or market currency.
 * A wallet that already holds money is left unchanged.
 */
export async function alignEmptyWalletCurrency(
  supabaseAdmin: SupabaseClient,
  userId: string,
  currency: string,
): Promise<void> {
  const code = normalizeSignupCurrency(currency);
  if (!code || !userId) return;
  const { data: wallet } = await supabaseAdmin
    .from("user_wallets")
    .select("id, balance, currency")
    .eq("user_id", userId)
    .maybeSingle();
  if (!wallet) {
    const { error } = await supabaseAdmin.from("user_wallets").insert({ user_id: userId, currency: code });
    if (!error || (error as { code?: string }).code !== "23505") return;
  }
  const { data: current } = wallet
    ? { data: wallet }
    : await supabaseAdmin
        .from("user_wallets")
        .select("id, balance, currency")
        .eq("user_id", userId)
        .maybeSingle();
  if (!current) return;
  const stored = normalizeSignupCurrency((current as { currency?: string | null }).currency);
  const balance = Number((current as { balance?: number | string | null }).balance ?? 0);
  if (stored === code || balance > 0) return;
  await supabaseAdmin
    .from("user_wallets")
    .update({ currency: code })
    .eq("id", (current as { id: string }).id);
}

const FRESH_ACCOUNT_MS = 2 * 60 * 1000;

/** OAuth and other signups that never sent a currency still get the host market on the first minutes. */
export async function alignFreshSignupWallet(
  request: NextRequest | Request | undefined,
  user: { id?: string | null; created_at?: string | null },
): Promise<void> {
  try {
    if (!request || !user.id || !user.created_at) return;
    const created = Date.parse(user.created_at);
    if (!Number.isFinite(created) || Date.now() - created > FRESH_ACCOUNT_MS) return;
    const { getSupabaseAdmin } = await import("@/lib/supabase/admin");
    const currency = await signupWalletCurrencyFromRequest(request);
    await alignEmptyWalletCurrency(getSupabaseAdmin(), user.id, currency);
  } catch (err) {
    console.warn("[auth] fresh wallet currency align failed", err);
  }
}
