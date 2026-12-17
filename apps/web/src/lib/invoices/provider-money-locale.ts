import type { SupabaseClient } from "@supabase/supabase-js";
import { LAST_RESORT_CURRENCY } from "@beautonomi/utils";
import { dateRangeBoundsUtc, formatDateYmd, resolveTz } from "@/lib/dates/provider-tz";
import { DEFAULT_BOOKING_DISPLAY_TIMEZONE } from "@/lib/bookings/display-invariants";
import { normalizeProviderTimezone } from "@/lib/availability/time-utils";

export type ProviderMoneyLocale = {
  timezone: string;
  currency: string;
};

function currencyCode(value: string | null | undefined): string | null {
  const code = (value ?? "").trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : null;
}

/** Provider clock and currency, then the tenant country, then the platform last resort. */
export function providerMoneyLocaleFromParts(
  provider: { timezone?: string | null; currency?: string | null } | null,
  tenant: { default_timezone?: string | null; default_currency?: string | null } | null,
): ProviderMoneyLocale {
  const timezone =
    normalizeProviderTimezone(provider?.timezone) ||
    normalizeProviderTimezone(tenant?.default_timezone) ||
    DEFAULT_BOOKING_DISPLAY_TIMEZONE;
  const currency =
    currencyCode(provider?.currency) ||
    currencyCode(tenant?.default_currency) ||
    LAST_RESORT_CURRENCY;
  return { timezone, currency };
}

export async function resolveProviderMoneyLocale(
  supabase: SupabaseClient,
  providerId: string | null,
): Promise<ProviderMoneyLocale> {
  if (!providerId) return providerMoneyLocaleFromParts(null, null);
  const { data: provider } = await supabase
    .from("providers")
    .select("timezone, currency, tenant_id")
    .eq("id", providerId)
    .maybeSingle();
  const row = provider as {
    timezone?: string | null;
    currency?: string | null;
    tenant_id?: string | null;
  } | null;
  const needsTenant =
    Boolean(row?.tenant_id) &&
    (!normalizeProviderTimezone(row?.timezone) || !currencyCode(row?.currency));
  let tenant: { default_timezone?: string | null; default_currency?: string | null } | null = null;
  if (needsTenant && row?.tenant_id) {
    const { data } = await supabase
      .from("tenants")
      .select("default_timezone, default_currency")
      .eq("id", row.tenant_id)
      .maybeSingle();
    tenant = data as { default_timezone?: string | null; default_currency?: string | null } | null;
  }
  return providerMoneyLocaleFromParts(row, tenant);
}

/** Calendar day used to decide whether a provider invoice is overdue. */
export async function providerInvoiceTodayYmd(
  supabase: SupabaseClient,
  providerId: string | null,
): Promise<string> {
  const locale = await resolveProviderMoneyLocale(supabase, providerId);
  return formatDateYmd(new Date(), resolveTz(locale.timezone));
}

/** Inclusive ledger window for a billing period in the salon or tenant timezone. */
export function invoiceLedgerWindow(periodStart: string, periodEnd: string, timezone: string) {
  return dateRangeBoundsUtc(periodStart, periodEnd, resolveTz(timezone));
}
