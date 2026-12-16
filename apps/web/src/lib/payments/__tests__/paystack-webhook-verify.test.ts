import { describe, expect, it } from "vitest";
import crypto from "crypto";
import {
  verifyPaystackLegacyApiSecretWebhook,
  verifyPaystackSigningSecretWebhook,
} from "@/lib/payments/paystack-webhook-verify";

describe("verifyPaystackSigningSecretWebhook", () => {
  it("accepts a valid Paystack-Signature header", () => {
    const body = '{"event":"charge.success"}';
    const t = String(Math.floor(Date.now() / 1000));
    const secret = "whsec_test_signing_secret";
    const v1 = crypto.createHmac("sha512", secret).update(`${t}.${body}`).digest("hex");
    const header = `t=${t},v1=${v1}`;
    expect(verifyPaystackSigningSecretWebhook(body, header, secret)).toBe(true);
  });
});

describe("verifyPaystackLegacyApiSecretWebhook", () => {
  it("accepts x-paystack-signature HMAC-SHA512", () => {
    const body = "{}";
    const apiSecret = "sk_test_api";
    const sig = crypto.createHmac("sha512", apiSecret).update(body).digest("hex");
    expect(verifyPaystackLegacyApiSecretWebhook(body, sig, apiSecret)).toBe(true);
  });
});