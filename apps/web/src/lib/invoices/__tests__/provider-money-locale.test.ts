import { describe, expect, it } from "vitest";
import {
  invoiceLedgerWindow,
  providerMoneyLocaleFromParts,
} from "@/lib/invoices/provider-money-locale";

describe("provider money locale", () => {
  it("uses the tenant country when the salon has no timezone or currency", () => {
    expect(
      providerMoneyLocaleFromParts(
        { timezone: null, currency: null },
        { default_timezone: "America/Los_Angeles", default_currency: "usd" },
      ),
    ).toEqual({ timezone: "America/Los_Angeles", currency: "USD" });
  });

  it("keeps the salon timezone and currency when they are set", () => {
    expect(
      providerMoneyLocaleFromParts(
        { timezone: "Africa/Johannesburg", currency: "ZAR" },
        { default_timezone: "Europe/London", default_currency: "GBP" },
      ),
    ).toEqual({ timezone: "Africa/Johannesburg", currency: "ZAR" });
  });

  it("opens a Johannesburg billing period at local midnight, not UTC midnight", () => {
    const window = invoiceLedgerWindow("2026-08-01", "2026-08-31", "Africa/Johannesburg");
    expect(window.fromIso).toBe("2026-07-31T22:00:00.000Z");
    expect(window.toIso).toBe("2026-08-31T21:59:59.999Z");
  });
});
