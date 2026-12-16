import { minorUnitFactor, roundCurrency } from "@beautonomi/utils";
/**
 * PayCloud Cloud Mode amounts are major currency units (one ZAR = one rand),
 * formatted with two decimal places as strings — e.g. "34.50" per official docs.
 * Same-terminal Intent uses cents separately; do not mix the two contracts.
 * @see https://developers.paycloud.africa/docs/addpay/CloudAPI/create-order/
 */

/** Round to currency precision before sending to PayCloud or storing expected amounts. */
export function normalizePaycloudMajorAmount(amountMajor: number, currency?: string | null): number {
  if (!Number.isFinite(amountMajor)) return 0;
  return roundCurrency(amountMajor, currency ?? undefined);
}

export function formatPaycloudCloudOrderAmount(currency: string, amountMajor: number): string {
  const code = currency.trim().toUpperCase();
  const normalized = normalizePaycloudMajorAmount(amountMajor, code);
  const factor = minorUnitFactor(code);
  if (factor <= 1) return String(Math.trunc(normalized));
  return normalized.toFixed(factor <= 100 ? 2 : 3);
}

/** Normalize gateway paid_amount / order_amount (already major units). */
export function parsePaycloudCloudCapturedAmount(
  _currency: string,
  rawAmount: string | number | null | undefined,
): number {
  const numeric = Number(rawAmount);
  return Number.isFinite(numeric) ? normalizePaycloudMajorAmount(numeric, _currency) : 0;
}

export function mergePaycloudCapturedMetadata(
  existing: Record<string, unknown> | null | undefined,
  captured: number,
  currency?: string | null,
): Record<string, unknown> {
  return {
    ...(existing ?? {}),
    captured_amount: normalizePaycloudMajorAmount(captured, currency),
  };
}

/** Gateway captured total when available; falls back to initiated charge amount. */
export function resolvePaycloudCapturedAmount(payment: {
  amount?: number | null;
  currency?: string | null;
  metadata?: Record<string, unknown> | null;
}): number {
  const meta = payment.metadata as { captured_amount?: number | string } | null | undefined;
  const fromMeta = Number(meta?.captured_amount);
  if (Number.isFinite(fromMeta) && fromMeta > 0) {
    return normalizePaycloudMajorAmount(fromMeta, payment.currency);
  }
  return normalizePaycloudMajorAmount(Number(payment.amount ?? 0), payment.currency);
}
