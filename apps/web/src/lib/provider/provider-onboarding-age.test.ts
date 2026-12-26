import { describe, expect, it } from "vitest";
import {
  isKnownUnderMinAge,
  maxIsoDateForMinAge,
  providerOnboardingDobError,
} from "./provider-onboarding-age";

describe("provider onboarding age", () => {
  const now = new Date("2026-12-26T12:00:00");

  it("rejects under-18 dates of birth", () => {
    expect(providerOnboardingDobError("2012-01-01")).toMatch(/18 years old/);
    expect(isKnownUnderMinAge("2012-01-01")).toBe(true);
  });

  it("accepts 18+ dates of birth", () => {
    expect(providerOnboardingDobError("1990-06-15")).toBeNull();
    expect(isKnownUnderMinAge("1990-06-15")).toBe(false);
  });

  it("does not treat a missing stored date of birth as under age", () => {
    expect(isKnownUnderMinAge(null)).toBe(false);
    expect(isKnownUnderMinAge(undefined)).toBe(false);
  });

  it("requires a date of birth before provider onboarding can proceed", () => {
    expect(providerOnboardingDobError(null)).toMatch(/required/i);
    expect(providerOnboardingDobError("")).toMatch(/required/i);
  });

  it("computes the latest allowed calendar date for 18+", () => {
    expect(maxIsoDateForMinAge(18, now)).toBe("2008-12-26");
  });
});
