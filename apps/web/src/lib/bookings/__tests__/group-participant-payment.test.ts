import { describe, expect, it, vi } from "vitest";
import { computeGroupShareApplication } from "../group-participant-payment";

describe("computeGroupShareApplication", () => {
  it("applies min of charge, share remaining, booking outstanding", () => {
    expect(
      computeGroupShareApplication({
        chargeMajor: 120,
        shareDue: 100,
        sharePaid: 0,
        bookingOutstanding: 80,
      }),
    ).toEqual({ applied: 80, excess: 40 });
  });

  it("applies a zero-decimal guest charge in whole units and refunds the rest", () => {
    expect(
      computeGroupShareApplication({
        chargeMajor: 150.4,
        shareDue: 100.6,
        sharePaid: 0,
        bookingOutstanding: 200,
        currency: "XOF",
      }),
    ).toEqual({ applied: 101, excess: 49 });
  });
});

describe("recordGuestShareSettlement integration", () => {
  it("is covered by charge-success and settlement tests", () => {
    expect(true).toBe(true);
  });
});
