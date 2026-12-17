/**
 * ExchangeRate-API open access (no key). Fallback only when Frankfurter misses a pair.
 * @see https://www.exchangerate-api.com/docs/free
 */

export type ExtendedUsdRates = {
  rateDate: string;
  source: "open_er_api";
  rates: Record<string, number>;
  timeEolUnix: number;
};

const EXTENDED_BASE =
  process.env.FX_EXTENDED_API_BASE?.trim() || "https://open.er-api.com";

const FETCH_TIMEOUT_MS = 10_000;

export async function fetchExtendedUsdLatest(): Promise<ExtendedUsdRates | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(`${EXTENDED_BASE}/v6/latest/USD`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const body = (await res.json()) as Record<string, unknown>;
    if (body.result !== "success") return null;
    if (body.base_code !== "USD") return null;
    const rawRates = body.rates;
    if (!rawRates || typeof rawRates !== "object") return null;

    const rates: Record<string, number> = {};
    for (const [code, value] of Object.entries(rawRates as Record<string, unknown>)) {
      const n = Number(value);
      if (Number.isFinite(n) && n > 0) rates[code.toUpperCase()] = n;
    }

    const unix =
      typeof body.time_last_update_unix === "number"
        ? body.time_last_update_unix
        : Math.floor(Date.now() / 1000);
    const rateDate = new Date(unix * 1000).toISOString().slice(0, 10);
    const timeEolUnix = typeof body.time_eol_unix === "number" ? body.time_eol_unix : 0;

    return { rateDate, source: "open_er_api", rates, timeEolUnix };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Derive {ccy}→ZAR from USD pivot: ZAR_per_USD / ccy_per_USD */
export function extendedRateToZar(
  rates: Record<string, number>,
  baseCurrency: string,
): { rate: number } | null {
  const base = baseCurrency.trim().toUpperCase();
  const zarPerUsd = rates.ZAR;
  const basePerUsd = rates[base];
  if (!zarPerUsd || !basePerUsd || basePerUsd <= 0) return null;
  if (base === "ZAR") return { rate: 1 };
  return { rate: zarPerUsd / basePerUsd };
}

/**
 * Units of `quote` per 1 `base`, from an open.er-api table quoted as currency-per-USD.
 * USD itself is 1 when the table omits it.
 */
export function extendedCrossRate(
  rates: Record<string, number>,
  baseCurrency: string,
  quoteCurrency: string,
): number | null {
  const base = baseCurrency.trim().toUpperCase();
  const quote = quoteCurrency.trim().toUpperCase();
  if (base === quote) return 1;
  const table: Record<string, number> = { ...rates, USD: rates.USD ?? 1 };
  const basePerUsd = table[base];
  const quotePerUsd = table[quote];
  if (!basePerUsd || !quotePerUsd || basePerUsd <= 0) return null;
  return quotePerUsd / basePerUsd;
}

const LIVE_TTL_MS = 30 * 60 * 1000;
const LIVE_MISS_TTL_MS = 60 * 1000;
let liveUsdCache: { at: number; value: ExtendedUsdRates | null } | null = null;

/** Short-lived cache so a page of prices does not stampede the public FX host. */
export async function fetchExtendedUsdLatestCached(): Promise<ExtendedUsdRates | null> {
  const now = Date.now();
  if (liveUsdCache) {
    const ttl = liveUsdCache.value ? LIVE_TTL_MS : LIVE_MISS_TTL_MS;
    if (now - liveUsdCache.at < ttl) return liveUsdCache.value;
  }
  const value = await fetchExtendedUsdLatest();
  liveUsdCache = { at: now, value };
  return value;
}

export function clearExtendedUsdCache(): void {
  liveUsdCache = null;
}
