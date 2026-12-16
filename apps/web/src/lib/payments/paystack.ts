/**
 * Paystack Payment Utilities
 * 
 * Server-side utilities for Paystack payment processing
 * Following official Paystack API documentation: https://paystack.com/docs/api/
 */

import { toMinorUnits, fromMinorUnits, roundCurrency } from "@beautonomi/utils";

/** Paystack API: XOF has no ISO subunit but wire amounts are still ×100 (fractions ignored). */
const PAYSTACK_XOF_WIRE_FACTOR = 100;

function paystackCurrencyCode(currency?: string | null): string {
  const code = String(currency ?? "ZAR")
    .trim()
    .toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : "ZAR";
}

export function paystackUsesXofWireScale(currency?: string | null): boolean {
  return paystackCurrencyCode(currency) === "XOF";
}

/**
 * Verify Paystack configuration
 */
export function verifyPaystackConfig(): {
  configured: boolean;
  missing: string[];
} {
  const missing: string[] = [];
  
  if (!process.env.PAYSTACK_SECRET_KEY) {
    missing.push("PAYSTACK_SECRET_KEY");
  }
  
  return {
    configured: missing.length === 0,
    missing,
  };
}

/**
 * Convert a major-unit amount to Paystack wire subunits (kobo/cents, or XOF ×100).
 */
export function convertToSmallestUnit(amount: number, currency: string = "ZAR"): number {
  const code = paystackCurrencyCode(currency);
  if (paystackUsesXofWireScale(code)) {
    const whole = roundCurrency(amount, code);
    return Math.trunc(whole * PAYSTACK_XOF_WIRE_FACTOR);
  }
  return toMinorUnits(amount, code);
}

/**
 * Convert Paystack wire subunits to major units stored in the database.
 */
export function convertFromSmallestUnit(amount: number, currency: string = "ZAR"): number {
  const code = paystackCurrencyCode(currency);
  if (paystackUsesXofWireScale(code)) {
    return fromMinorUnits(amount / PAYSTACK_XOF_WIRE_FACTOR, code);
  }
  return fromMinorUnits(amount, code);
}

/**
 * Validate Paystack amount
 */
export function validateAmount(amount: number): {
  valid: boolean;
  error?: string;
} {
  if (amount < 0.01) {
    return {
      valid: false,
      error: "Amount must be at least 0.01",
    };
  }
  
  if (amount > 1000000) {
    return {
      valid: false,
      error: "Amount exceeds maximum limit",
    };
  }
  
  return { valid: true };
}

/**
 * Generate unique transaction reference
 */
export function generateTransactionReference(prefix: string, id: string): string {
  const timestamp = Date.now();
  return `${prefix}_${id}_${timestamp}`;
}

/**
 * Paystack API base URL
 */
export const PAYSTACK_API_BASE = "https://api.paystack.co";

/**
 * Paystack API endpoints
 */
export const PAYSTACK_ENDPOINTS = {
  initialize: `${PAYSTACK_API_BASE}/transaction/initialize`,
  verify: `${PAYSTACK_API_BASE}/transaction/verify`,
  refund: `${PAYSTACK_API_BASE}/refund`,
  listTransactions: `${PAYSTACK_API_BASE}/transaction`,
} as const;
