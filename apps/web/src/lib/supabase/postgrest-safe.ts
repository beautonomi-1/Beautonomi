const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value.trim());
}

export function assertUuid(value: string, label = "id"): void {
  if (!isUuid(value)) {
    const err = new Error(`Invalid ${label}: must be a UUID`);
    (err as { status?: number; code?: string }).status = 400;
    (err as { status?: number; code?: string }).code = "VALIDATION_ERROR";
    throw err;
  }
}

/** Strip PostgREST filter metacharacters from user search text. */
export function escapeOrSearchTerm(raw: string | null | undefined, maxLen = 100): string {
  const trimmed = (raw ?? "").trim().slice(0, maxLen);
  return trimmed.replace(/[,()%*\\]/g, "");
}

export const PAYOUT_TRANSFER_STATUS_VALUES = ["otp", "pending", "success", "failed", "reversed"] as const;

export type PayoutTransferStatus = (typeof PAYOUT_TRANSFER_STATUS_VALUES)[number];

export function parsePayoutTransferStatus(raw: string | null | undefined): PayoutTransferStatus | null {
  const v = (raw ?? "").trim().toLowerCase();
  if (!v) return null;
  return (PAYOUT_TRANSFER_STATUS_VALUES as readonly string[]).includes(v)
    ? (v as PayoutTransferStatus)
    : null;
}