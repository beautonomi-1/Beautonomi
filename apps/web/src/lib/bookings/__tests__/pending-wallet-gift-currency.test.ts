import { describe, expect, it } from "vitest";
import { sumPendingWalletGiftBookingPayments } from "../ensure-wallet-gift-booking-payments";

function supabaseFor(payments: Array<{ amount: number }>, currency: string) {
  return {
    from(table: string) {
      const chain = {
        select: () => chain,
        eq: () => chain,
        in: () => chain,
        maybeSingle: async () =>
          table === "bookings" ? { data: { currency }, error: null } : { data: null, error: null },
        then: (resolve: (value: unknown) => void) =>
          resolve(
            table === "booking_payments" ? { data: payments, error: null } : { data: [], error: null },
          ),
      };
      return chain;
    },
  };
}

describe("sumPendingWalletGiftBookingPayments", () => {
  it("adds reserved wallet and gift amounts in the booking currency", async () => {
    const total = await sumPendingWalletGiftBookingPayments(
      supabaseFor([{ amount: 150.4 }, { amount: 0.6 }], "XOF") as never,
      "booking-1",
    );
    expect(total).toBe(151);
  });
});
