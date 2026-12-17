import { beforeEach, describe, expect, it, vi } from "vitest";

const ledger = vi.fn(async () => ({ ok: true as const, skipped: false, isSecondCharge: false }));

vi.mock("../record-booking-stripe-payment", () => ({
  recordBookingStripePayment: vi.fn(),
}));

vi.mock("../record-booking-online-charge-ledger", () => ({
  recordBookingOnlineChargeLedger: (...args: unknown[]) => ledger(...args),
}));

import { recordStripeBookingSettlement } from "../record-stripe-booking-settlement";

function supabase(bookingCurrency: string | null) {
  return {
    from(table: string) {
      const row = table === "bookings" && bookingCurrency ? { currency: bookingCurrency } : null;
      return {
        select() {
          return this;
        },
        eq() {
          return this;
        },
        maybeSingle: async () => ({ data: row, error: null }),
      };
    },
  };
}

describe("recordStripeBookingSettlement fee currency", () => {
  beforeEach(() => {
    ledger.mockClear();
  });

  it("keeps a zero-decimal Stripe fee in the booking currency", async () => {
    const result = await recordStripeBookingSettlement(supabase("XOF") as never, {
      bookingId: "b1",
      reference: "ref",
      amountMajor: 5000,
      feesSmallestOrMajor: 150,
      bookingPaymentId: "pay-1",
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.feesMajor).toBe(150);
    expect(ledger).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ feesMajor: 150 }));
  });

  it("converts a dollar Stripe fee from cents", async () => {
    const result = await recordStripeBookingSettlement(supabase("USD") as never, {
      bookingId: "b1",
      reference: "ref",
      amountMajor: 20,
      feesSmallestOrMajor: 345,
      bookingPaymentId: "pay-1",
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.feesMajor).toBe(3.45);
  });

  it("uses the stated charge currency before the booking row", async () => {
    const result = await recordStripeBookingSettlement(supabase("ZAR") as never, {
      bookingId: "b1",
      reference: "ref",
      amountMajor: 5000,
      feesSmallestOrMajor: 150,
      bookingPaymentId: "pay-1",
      recordPayment: { source: "stripe", currency: "XOF" },
    });

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.feesMajor).toBe(150);
  });
});
