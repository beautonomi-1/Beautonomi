import { createHash, createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 32;

export function requireTimeClockPinPepper(): string {
  const pepper = process.env.TIME_CLOCK_PIN_PEPPER?.trim();
  if (!pepper) {
    if (process.env.NODE_ENV === "production" || process.env.VERCEL_ENV === "production") {
      throw new Error("TIME_CLOCK_PIN_PEPPER is required for time clock PIN handling");
    }
    return "dev-time-clock-pin-pepper";
  }
  return pepper;
}

/** Lookup key: HMAC(pepper, providerId:pin) — unique per provider when time clock is enabled. */
export function computeTimeClockPinFingerprint(providerId: string, pin: string): string {
  const pepper = requireTimeClockPinPepper();
  return createHmac("sha256", pepper)
    .update(`${providerId}:${pin}`)
    .digest("base64url");
}

/** Slow hash stored for optional verification; not used for lookups. */
export function hashTimeClockPin(providerId: string, pin: string): string {
  const pepper = requireTimeClockPinPepper();
  const salt = createHash("sha256").update(`${pepper}:${providerId}`).digest();
  const derived = scryptSync(pin, salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  return `scrypt$${derived.toString("base64url")}`;
}

export function verifyTimeClockPinHash(providerId: string, pin: string, stored: string | null | undefined): boolean {
  if (!stored?.startsWith("scrypt$")) return false;
  const pepper = requireTimeClockPinPepper();
  const salt = createHash("sha256").update(`${pepper}:${providerId}`).digest();
  const expected = scryptSync(pin, salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
  const actualBuf = Buffer.from(stored.slice("scrypt$".length), "base64url");
  return actualBuf.length === expected.length && timingSafeEqual(actualBuf, expected);
}

export function isValidKioskPin(pin: string | undefined | null): pin is string {
  return typeof pin === "string" && /^\d{4}$/.test(pin);
}

export type StaffPinRow = {
  id: string;
  provider_id?: string;
  time_clock_enabled?: boolean | null;
  time_clock_pin?: string | null;
  time_clock_pin_fingerprint?: string | null;
  time_clock_pin_hash?: string | null;
};

export function staffPinMatches(
  staff: StaffPinRow,
  providerId: string,
  pin: string,
): boolean {
  const fp = computeTimeClockPinFingerprint(providerId, pin);
  if (staff.time_clock_pin_fingerprint && staff.time_clock_pin_fingerprint === fp) {
    return true;
  }
  if (staff.time_clock_pin_hash && verifyTimeClockPinHash(providerId, pin, staff.time_clock_pin_hash)) {
    return true;
  }
  if (staff.time_clock_pin && staff.time_clock_pin === pin) {
    return true;
  }
  return false;
}

export function pinStorageFieldsForUpdate(
  providerId: string,
  pin: string,
): {
  time_clock_pin_fingerprint: string;
  time_clock_pin_hash: string;
  time_clock_pin: null;
} {
  return {
    time_clock_pin_fingerprint: computeTimeClockPinFingerprint(providerId, pin),
    time_clock_pin_hash: hashTimeClockPin(providerId, pin),
    time_clock_pin: null,
  };
}

/** Export for tests only — ensure pepper is set in test env. */
export function generateTestPinPepper(): string {
  return randomBytes(16).toString("hex");
}