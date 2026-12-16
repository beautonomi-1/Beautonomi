import { describe, expect, it } from "vitest";
import { settleCardMachinePayment } from "../settle-card-machine-payment";

describe("settleCardMachinePayment currency", () => {
  it("stores the booking currency on a card-machine payment and rounds to that unit", async () => {
    const inserted: Record<string, unknown>[] = [];
    const booking = {
      id: "booking-1",
      booking_number: "B-1",
      booking_source: "online",
      payment_status: "pending",
      payment_reference: null,
      tenant_id: "tenant-1",
      currency: "XOF",
      status: "confirmed",
      total_amount: 150.4,
      total_paid: 0,
      total_refunded: 0,
      wallet_amount: 0,
      gift_card_amount: 0,
      platform_fee_amount: 0,
      service_fee_amount: 0,
      platform_fee_percentage: 0,
      service_fee_percentage: 0,
      platform_fee_paid_by: null,
      service_fee_paid_by: null,
      deposit_amount: 0,
      additional_charges: [],
    };
    const supabase = {
      from(table: string) {
        return {
          select() {
            return this;
          },
          eq() {
            return this;
          },
          in() {
            return this;
          },
          maybeSingle: async () =>
            table === "bookings"
              ? { data: booking, error: null }
              : { data: null, error: null },
          insert(row: Record<string, unknown>) {
            inserted.push(row);
            return Promise.resolve({ error: null });
          },
          then(resolve: (value: { data: unknown[]; error: null }) => void) {
            resolve({ data: [], error: null });
          },
        };
      },
    };

    const result = await settleCardMachinePayment(supabase as never, {
      paymentProvider: "yoco",
      paymentId: "pay-1",
      providerId: "provider-1",
      entityType: "booking",
      entityId: "booking-1",
      amount: 150.4,
      providerPaymentId: "yoco-1",
    });

    expect(result).toEqual({ settled: true, bookingId: "booking-1" });
    expect(inserted).toEqual([
      expect.objectContaining({ currency: "XOF", amount: 150, booking_id: "booking-1" }),
    ]);
  });
});
