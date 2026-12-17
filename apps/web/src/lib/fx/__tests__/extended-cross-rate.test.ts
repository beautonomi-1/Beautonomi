import { describe, expect, it } from "vitest";
import { extendedCrossRate } from "../extended-reference-rate";
import { passesIngestSanity } from "../fx-rate-sanity";

describe("extendedCrossRate", () => {
  const rates = { ZAR: 17.697223, EUR: 0.935267, GBP: 0.79 };

  it("converts ZAR to USD and back through the USD table", () => {
    const zarToUsd = extendedCrossRate(rates, "ZAR", "USD");
    const usdToZar = extendedCrossRate(rates, "USD", "ZAR");
    expect(zarToUsd).toBeCloseTo(1 / 17.697223, 8);
    expect(usdToZar).toBeCloseTo(17.697223, 6);
    expect(passesIngestSanity("ZAR", "USD", zarToUsd!)).toBe(true);
    expect(passesIngestSanity("USD", "ZAR", usdToZar!)).toBe(true);
  });

  it("converts ZAR to EUR without treating the display currency as a charge", () => {
    const rate = extendedCrossRate(rates, "ZAR", "EUR");
    expect(rate).toBeCloseTo(0.935267 / 17.697223, 8);
    expect(passesIngestSanity("ZAR", "EUR", rate!)).toBe(true);
  });

  it("returns null when a currency is missing", () => {
    expect(extendedCrossRate(rates, "ZAR", "JPY")).toBeNull();
  });
});
