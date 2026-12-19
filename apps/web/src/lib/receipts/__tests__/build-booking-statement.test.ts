import { describe, expect, it } from "vitest";
import { buildBookingStatement } from "../build-booking-statement";
import { btnPartialRefundFixture } from "./fixtures/btn-20261219-partial-refund.fixture";

describe("buildBookingStatement", () => {
  it("labels partially_refunded and excludes refunded charge from balance", () => {
    const f = btnPartialRefundFixture;
    const statement = buildBookingStatement({
      row: f.row as Record<string, unknown>,
      linesSubtotal: f.linesSubtotal,
      booking_payments: f.booking_payments as never[],
      additional_charges: f.additional_charges as never[],
      booking_refunds: f.booking_refunds as never[],
      currency: "ZAR",
    });

    expect(statement.payment_state_label.toLowerCase()).toContain("partial");
    expect(statement.totals.balance_due).toBeLessThanOrEqual(0.01);
    expect(statement.charges.some((c) => c.description.includes("Pantene"))).toBe(true);
    expect(statement.refunds.length).toBeGreaterThan(0);
    expect(statement.cache_fingerprint.length).toBeGreaterThan(10);
    expect(statement.totals.booking_total).toBe(193.2);
    expect(statement.totals.refunded).toBe(20);
    expect(statement.totals.net_paid).toBeCloseTo(193.2, 2);
    expect(statement.payments.length).toBe(2);
  });

  it("still lists a payment after it is marked refunded", () => {
    const f = btnPartialRefundFixture;
    const statement = buildBookingStatement({
      row: f.row as Record<string, unknown>,
      linesSubtotal: f.linesSubtotal,
      booking_payments: [
        ...f.booking_payments.slice(0, 1),
        { ...f.booking_payments[1], status: "refunded" },
      ] as never[],
      additional_charges: f.additional_charges as never[],
      booking_refunds: f.booking_refunds as never[],
      currency: "ZAR",
    });
    expect(statement.payments.some((p) => p.amount === 20)).toBe(true);
    expect(statement.totals.balance_due).toBeLessThanOrEqual(0.01);
  });
});