import { describe, expect, it } from "vitest";
import { buildCustomerPricingBreakdownHtml } from "../notification-service";

describe("receipt_sent pricing breakdown", () => {
  it("shows refunded and net paid after a partial refund", () => {
    const html = buildCustomerPricingBreakdownHtml(
      {
        subtotal: 60,
        travel_fee: 120,
        tax_amount: 0,
        tip_amount: 17.1,
        platform_fee_amount: 5.1,
        total_paid: 213.2,
        total_refunded: 20,
      },
      "ZAR",
    );
    expect(html).toContain("Refunded:");
    expect(html).toContain("Net paid:");
    expect(html).toContain("Booking protection:");
    expect(html).not.toContain("Platform fee:");
  });
});
