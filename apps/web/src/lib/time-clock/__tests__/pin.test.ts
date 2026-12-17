import { beforeEach, describe, expect, it } from "vitest";
import {
  computeTimeClockPinFingerprint,
  hashTimeClockPin,
  isValidKioskPin,
  pinStorageFieldsForUpdate,
  staffPinMatches,
  verifyTimeClockPinHash,
} from "../pin";

describe("time-clock pin", () => {
  beforeEach(() => {
    process.env.TIME_CLOCK_PIN_PEPPER = "test-pepper";
  });

  it("validates kiosk PIN format", () => {
    expect(isValidKioskPin("1234")).toBe(true);
    expect(isValidKioskPin("12")).toBe(false);
    expect(isValidKioskPin("abcd")).toBe(false);
  });

  it("fingerprint is stable per provider and pin", () => {
    const a = computeTimeClockPinFingerprint("prov-1", "4321");
    const b = computeTimeClockPinFingerprint("prov-1", "4321");
    const c = computeTimeClockPinFingerprint("prov-2", "4321");
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it("hash round-trip verifies", () => {
    const hash = hashTimeClockPin("prov-1", "9999");
    expect(verifyTimeClockPinHash("prov-1", "9999", hash)).toBe(true);
    expect(verifyTimeClockPinHash("prov-1", "0000", hash)).toBe(false);
  });

  it("staffPinMatches prefers fingerprint over legacy plaintext", () => {
    const fp = computeTimeClockPinFingerprint("prov-1", "1111");
    const staff = {
      id: "s1",
      time_clock_pin_fingerprint: fp,
      time_clock_pin: null,
    };
    expect(staffPinMatches(staff, "prov-1", "1111")).toBe(true);
    expect(staffPinMatches(staff, "prov-1", "2222")).toBe(false);
  });

  it("pinStorageFieldsForUpdate clears plaintext", () => {
    const fields = pinStorageFieldsForUpdate("prov-1", "5555");
    expect(fields.time_clock_pin).toBeNull();
    expect(fields.time_clock_pin_fingerprint).toBeTruthy();
    expect(fields.time_clock_pin_hash.startsWith("scrypt$")).toBe(true);
  });
});