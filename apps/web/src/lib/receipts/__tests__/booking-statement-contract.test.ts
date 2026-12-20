import { describe, expect, it } from "vitest";
import { buildBookingStatement } from "../build-booking-statement";
import { btnPartialRefundFixture } from "./fixtures/btn-20261219-partial-refund.fixture";

function statementFromFixture() {
  const f = btnPartialRefundFixture;
  return buildBookingStatement({
    row: f.row as Record<string, unknown>,
    linesSubtotal: f.linesSubtotal,
    booking_payments: f.booking_payments as never[],
    additional_charges: f.additional_charges as never[],
    booking_refunds: f.booking_refunds as never[],
    currency: "ZAR",
  });
}

describe("booking statement contract", () => {
  it("returns identical totals for the BTN-20261219-05145 shape", () => {
    const a = statementFromFixture();
    const b = statementFromFixture();
    expect(a.totals).toEqual(b.totals);
    expect(a.totals.booking_total).toBe(193.2);
    expect(a.totals.refunded).toBe(20);
    expect(a.totals.balance_due).toBeLessThanOrEqual(0.01);
    expect(a.payment_state_label).toBe("Partially refunded");
  });
});
