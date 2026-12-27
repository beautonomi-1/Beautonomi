import { describe, expect, it } from "vitest";
import { depositSettlementProviderData } from "./deposit-payment-marker";

const depositBooking = {
  payment_option: "deposit",
  deposit_required: true,
  deposit_amount: 300,
  total_amount: 1000,
  total_paid: 0,
  total_refunded: 0,
  wallet_amount: 0,
  gift_card_amount: 0,
  currency: "ZAR",
  payment_status: "pending",
};

describe("depositSettlementProviderData", () => {
  it("marks a deposit collection so the ledger can defer booking-level fees", () => {
    expect(depositSettlementProviderData(depositBooking, 300)).toEqual({
      requires_deposit: true,
      payment_option: "deposit",
      deposit_amount: 300,
    });
  });

  it("does not mark a full remaining-balance collection as a deposit", () => {
    expect(depositSettlementProviderData(depositBooking, 1000)).toBeNull();
  });

  it("returns null when deposit flags are missing, which is why mark-paid must load them", () => {
    expect(
      depositSettlementProviderData(
        {
          ...depositBooking,
          payment_option: undefined,
          deposit_required: undefined,
        },
        300,
      ),
    ).toBeNull();
  });
});
