/**
 * Synthetic fixture mirroring BTN-20261219-05145 (partial refund after extra charge).
 * Derived from production screenshots + plan math; use for contract tests.
 */
export const BTN_PARTIAL_REFUND_BOOKING_ID = "6db82bfa-0000-4000-8000-000000000001";
export const BTN_PARTIAL_REFUND_CHARGE_ID = "charge-pantene-0000-4000-8000-000000000001";

export const btnPartialRefundFixture = {
  row: {
    id: BTN_PARTIAL_REFUND_BOOKING_ID,
    booking_number: "BTN-20261219-051450-6DB82BFA",
    subtotal: 60,
    membership_discount_amount: 9,
    travel_fee: 120,
    platform_fee_amount: 5.1,
    platform_fee_percentage: 10,
    tip_amount: 17.1,
    total_amount: 193.2,
    total_paid: 213.2,
    total_refunded: 20,
    wallet_amount: 213.2,
    gift_card_amount: 0,
    payment_status: "partially_refunded",
    currency: "ZAR",
    tax_amount: 0,
    discount_amount: 0,
    promotion_discount_amount: 0,
    loyalty_discount_amount: 0,
    cancellation_fee: 0,
  },
  linesSubtotal: 60,
  booking_payments: [
    {
      id: "pay-1",
      amount: 193.2,
      status: "completed",
      payment_method: "wallet",
      payment_provider: "wallet",
      created_at: "2026-12-19T05:14:50.000Z",
    },
    {
      id: "pay-2",
      amount: 20,
      status: "completed",
      payment_method: "wallet",
      payment_provider: "wallet",
      created_at: "2026-12-19T06:00:00.000Z",
      payment_provider_data: { additional_charge_id: BTN_PARTIAL_REFUND_CHARGE_ID },
    },
  ],
  additional_charges: [
    {
      id: BTN_PARTIAL_REFUND_CHARGE_ID,
      description: "I used Pantene cream on your hair",
      amount: 20,
      currency: "ZAR",
      status: "refunded",
      refunded_amount: 20,
      requested_at: "2026-12-19T05:30:00.000Z",
      paid_at: "2026-12-19T06:00:00.000Z",
    },
  ],
  booking_refunds: [
    {
      id: "ref-1",
      amount: 20,
      status: "completed",
      refund_method: "store_credit",
      reason: "Additional charge refund: customer dispute",
      additional_charge_id: BTN_PARTIAL_REFUND_CHARGE_ID,
      created_at: "2026-12-19T06:30:00.000Z",
    },
  ],
  services: [{ name: "Amagoda", quantity: 1, total: 60 }],
};