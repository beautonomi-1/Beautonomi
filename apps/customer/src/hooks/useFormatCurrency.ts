import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatMoney, multiplyMoney } from "@beautonomi/utils";
import { useCustomerDisplayCurrency } from "@/hooks/useCustomerDisplayCurrency";
import { api } from "@/lib/api-client";

const rateCache = new Map<string, number | null>();
const inflight = new Map<string, Promise<void>>();

function readIndicativeRate(payload: unknown): number | null {
  if (!payload || typeof payload !== "object") return null;
  const body = payload as { rate?: unknown; data?: { rate?: unknown } };
  const raw = typeof body.rate === "number" ? body.rate : body.data?.rate;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0 || raw >= 1_000_000) return null;
  return raw;
}

function loadIndicativeRate(charge: string, display: string): Promise<void> {
  const key = `${charge}:${display}`;
  if (rateCache.has(key)) return Promise.resolve();
  const existing = inflight.get(key);
  if (existing) return existing;
  const task = api
    .get<unknown>(
      `/api/public/fx/indicative?from=${encodeURIComponent(charge)}&to=${encodeURIComponent(display)}`,
    )
    .then((res) => {
      rateCache.set(key, res.error ? null : readIndicativeRate(res.data));
    })
    .catch(() => {
      rateCache.set(key, null);
    })
    .finally(() => {
      inflight.delete(key);
    });
  inflight.set(key, task);
  return task;
}

/**
 * Browse formatter. When the saved currency differs from the charge currency,
 * the amount is converted with the indicative public rate and marked ≈.
 * Until that rate arrives, or if it is missing, the charge amount is shown unchanged.
 * Checkout screens keep their own market-currency formatter.
 */
export function useFormatCurrency() {
  const { displayCurrencyForFormatting, tenantDefaultCurrency, profilePreferredCurrency, loading } =
    useCustomerDisplayCurrency();
  const [rateVersion, setRateVersion] = useState(0);
  const pendingPairs = useRef(new Set<string>());

  const format = useCallback(
    (amount: number, chargeCurrency?: string | null) => {
      const charge = (chargeCurrency?.trim() || tenantDefaultCurrency).trim().toUpperCase();
      const display = (profilePreferredCurrency ?? charge).trim().toUpperCase();
      if (!display || display === charge) return formatMoney(amount, charge);
      const key = `${charge}:${display}`;
      const rate = rateCache.get(key);
      if (rate == null) {
        if (!rateCache.has(key)) pendingPairs.current.add(key);
        return formatMoney(amount, charge);
      }
      return `≈ ${formatMoney(multiplyMoney(amount, rate, display), display)}`;
    },
    [tenantDefaultCurrency, profilePreferredCurrency, rateVersion],
  );

  useEffect(() => {
    const keys = [...pendingPairs.current];
    if (keys.length === 0) return;
    let cancelled = false;
    void Promise.all(
      keys.map(async (key) => {
        const separator = key.indexOf(":");
        if (separator <= 0) return;
        await loadIndicativeRate(key.slice(0, separator), key.slice(separator + 1));
      }),
    ).then(() => {
      if (cancelled) return;
      pendingPairs.current.clear();
      setRateVersion((version) => version + 1);
    });
    return () => {
      cancelled = true;
    };
  });

  return useMemo(
    () => ({
      loading,
      tenantDefaultCurrency,
      profilePreferredCurrency,
      displayCurrency: displayCurrencyForFormatting,
      formatCurrency: format,
    }),
    [loading, tenantDefaultCurrency, profilePreferredCurrency, displayCurrencyForFormatting, format],
  );
}
