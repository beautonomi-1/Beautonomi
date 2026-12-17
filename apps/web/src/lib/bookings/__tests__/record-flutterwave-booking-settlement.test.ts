import { beforeEach, describe, expect, it, vi } from "vitest";

const ledger = vi.fn(async () => ({ ok: true as const, skipped: false, isSecondCharge: false }));

vi.mock("../record-booking-flutterwave-payment", () => ({
  recordBookingFlutterwavePayment: vi.fn(async () => ({
    ok: true,
    bookingPaymentId: "bp-1",
  })),
}));

vi.mock("../record-booking-online-charge-ledger", () => ({
  recordBookingOnlineChargeLedger: (...args: unknown[]) => ledger(...args),
}));

import { recordFlutterwaveBookingSettlement } from "../record-flutterwave-booking-settlement";
import { recordBookingFlutterwavePayment } from "../record-booking-flutterwave-payment";

function supabase(bookingCurrency: string) {
  return {
    from() {
      return {
        select() {
          return this;
        },
        eq() {
          return this;
        },
        maybeSingle: async () => ({ data: { currency: bookingCurrency }, error: null }),
      };
    },
  };
}

describe("recordFlutterwaveBookingSettlement fee currency", () => {
  beforeEach(() => {
    ledger.mockClear();
    vi.mocked(recordBookingFlutterwavePayment).mockClear();
  });

  it("keeps a zero-decimal Flutterwave fee in the booking currency", async () => {
    const result = await recordFlutterwaveBookingSettlement(supabase("XOF") as never, {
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

  it("stamps the booking currency on a new Flutterwave payment", async () => {
    await recordFlutterwaveBookingSettlement(supabase("USD") as never, {
      bookingId: "b1",
      reference: "ref",
      amountMajor: 20,
      feesSmallestOrMajor: 345,
      recordPayment: { source: "flutterwave" },
    });

    expect(recordBookingFlutterwavePayment).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ currency: "USD" }),
    );
    expect(ledger).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ feesMajor: 3.45 }));
  });
});
