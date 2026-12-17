import { describe, expect, it } from "vitest";
import { recordCheckoutTipPayment } from "../record-checkout-tip-payment";

describe("recordCheckoutTipPayment", () => {
  it("stores the booking currency and rounds the tip to that unit", async () => {
    let inserted: Record<string, unknown> | null = null;
    const supabase = {
      from(table: string) {
        if (table === "booking_payments") {
          return {
            insert(row: Record<string, unknown>) {
              inserted = row;
              return Promise.resolve({ error: null });
            },
          };
        }
        return {
          select() {
            return this;
          },
          eq() {
            return this;
          },
          update() {
            return this;
          },
          maybeSingle: async () => ({ data: { tip_amount: 0, total_amount: 0 }, error: null }),
        };
      },
    };

    await recordCheckoutTipPayment(supabase as never, {
      bookingId: "b1",
      tenantId: "t1",
      tip: 150.4,
      paymentMethod: "cash",
      paymentProvider: "cash",
      providerPaymentId: "checkout-tip:b1",
      currency: "XOF",
    });

    expect(inserted).toMatchObject({ amount: 150, currency: "XOF", booking_id: "b1" });
  });
});
