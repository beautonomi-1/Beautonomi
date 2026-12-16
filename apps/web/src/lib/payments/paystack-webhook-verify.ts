import crypto from "crypto";

/** Paystack `Paystack-Signature` replay window (official docs: ±300s). */
const PAYSTACK_WEBHOOK_TOLERANCE_SEC = 300;

function timingSafeHexEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a.trim(), "hex");
  const bBuf = Buffer.from(b.trim(), "hex");
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

/**
 * Verify Paystack's `Paystack-Signature` header (HMAC-SHA512 over `t + '.' + raw body`).
 * Signing secret is the dashboard `whsec_…` value, not the API secret key.
 */
export function verifyPaystackSigningSecretWebhook(
  body: string,
  paystackSignatureHeader: string,
  signingSecret: string,
): boolean {
  const secret = signingSecret.trim();
  if (!secret) return false;
  let t: string | null = null;
  const v1Sigs: string[] = [];
  for (const part of paystackSignatureHeader.split(",")) {
    const trimmed = part.trim();
    if (trimmed.startsWith("t=")) t = trimmed.slice(2);
    else if (trimmed.startsWith("v1:")) v1Sigs.push(trimmed.slice(3));
    else if (trimmed.startsWith("v1=")) v1Sigs.push(trimmed.slice(3));
  }
  if (!t || v1Sigs.length === 0) return false;
  const ts = Number(t);
  if (!Number.isFinite(ts)) return false;
  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - ts) > PAYSTACK_WEBHOOK_TOLERANCE_SEC) return false;
  const expected = crypto.createHmac("sha512", secret).update(`${t}.${body}`).digest("hex");
  return v1Sigs.some((sig) => timingSafeHexEqual(sig, expected));
}

/** Legacy Paystack webhooks: HMAC-SHA512 of raw body with the API secret key. */
export function verifyPaystackLegacyApiSecretWebhook(
  body: string,
  xPaystackSignature: string,
  apiSecret: string,
): boolean {
  const hashBuf = Buffer.from(
    crypto.createHmac("sha512", apiSecret).update(body).digest("hex"),
    "hex",
  );
  const sigBuf = Buffer.from(xPaystackSignature.trim(), "hex");
  return sigBuf.length === hashBuf.length && crypto.timingSafeEqual(sigBuf, hashBuf);
}