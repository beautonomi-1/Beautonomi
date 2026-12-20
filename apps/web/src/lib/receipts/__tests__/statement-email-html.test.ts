import { describe, expect, it } from "vitest";
import { buildBookingStatement } from "../build-booking-statement";
import { buildCustomerStatementBreakdownHtml } from "../statement-email-html";
import { btnPartialRefundFixture } from "./fixtures/btn-20261219-partial-refund.fixture";

describe("receipt email statement HTML", () => {
  it("renders charges, refunds, booking protection, and net paid from the statement", () => {
    const f = btnPartialRefundFixture;
    const statement = buildBookingStatement({
      row: f.row as Record<string, unknown>,
      linesSubtotal: f.linesSubtotal,
      booking_payments: f.booking_payments as never[],
      additional_charges: f.additional_charges as never[],
      booking_refunds: f.booking_refunds as never[],
      currency: "ZAR",
    });
    const html = buildCustomerStatementBreakdownHtml(statement);
    expect(html).toContain("Booking protection");
    expect(html).toContain("Pantene");
    expect(html).toContain("Refunded");
    expect(html).toContain("Net paid");
    expect(html).not.toContain("partially_refunded");
    expect(html).not.toContain("Platform fee");
  });
});
