import { describe, expect, it } from "vitest";
import { recordBookingFlutterwavePayment } from "../record-booking-flutterwave-payment";
import { recordBookingStripePayment } from "../record-booking-stripe-payment";

function supabase() {
  let inserted: Record<string, unknown> | null = null;
  return {
    inserted: () => inserted,
    client: {
      from() {
        return {
          select() {
            return this;
          },
          eq() {
            return this;
          },
          maybeSingle: async () => ({ data: null, error: null }),
          insert(row: Record<string, unknown>) {
            inserted = row;
            return {
              select() {
                return { maybeSingle: async () => ({ data: { id: "bp-new" }, error: null }) };
              },
            };
          },
        };
      },
    },
  };
}

describe("gateway payment currency", () => {
  it("stores a Stripe payment in the charge currency and rounds to that unit", async () => {
    const db = supabase();
    const result = await recordBookingStripePayment(db.client as never, {
      bookingId: "b1",
      paymentIntentId: "pi_1",
      amountMajor: 150.4,
      currency: " xof ",
      source: "stripe",
    });
    expect(result.ok).toBe(true);
    expect(db.inserted()).toMatchObject({ currency: "XOF", amount: 150 });
  });

  it("stores a Flutterwave payment in the charge currency and rounds to that unit", async () => {
    const db = supabase();
    const result = await recordBookingFlutterwavePayment(db.client as never, {
      bookingId: "b1",
      transactionId: "tx_1",
      amountMajor: 150.4,
      currency: "xof",
      source: "flutterwave",
    });
    expect(result.ok).toBe(true);
    expect(db.inserted()).toMatchObject({ currency: "XOF", amount: 150 });
  });
});
