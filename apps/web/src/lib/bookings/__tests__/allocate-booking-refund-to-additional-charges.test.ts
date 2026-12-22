import { beforeEach, describe, expect, it, vi } from "vitest";

type Charge = {
  id: string;
  amount: number;
  status: string;
  refunded_amount: number;
  paid_at: string | null;
  created_at: string;
};

const state: {
  booking: { id: string; total_paid: number; total_refunded: number; currency: string };
  charges: Charge[];
  refunds: Record<string, { amount: number; status: string; additional_charge_id: string | null }>;
} = {
  booking: { id: "b1", total_paid: 0, total_refunded: 0, currency: "ZAR" },
  charges: [],
  refunds: {},
};

const applyMock = vi.fn(
  async (
    _supabase: unknown,
    input: { chargeId: string; bookingId: string; refundId?: string | null; refundAmount: number },
  ) => {
    const charge = state.charges.find((c) => c.id === input.chargeId)!;
    charge.refunded_amount = Math.min(charge.amount, input.refundAmount);
    charge.status = charge.refunded_amount + 0.01 >= charge.amount ? "refunded" : "partially_refunded";
    if (input.refundId) state.refunds[input.refundId].additional_charge_id = input.chargeId;
    return { status: charge.status, refunded_amount: charge.refunded_amount };
  },
);

vi.mock("@/lib/bookings/apply-additional-charge-refund", () => ({
  applyAdditionalChargeRefundState: (...args: Parameters<typeof applyMock>) => applyMock(...args),
}));

import { allocateBookingRefundToAdditionalCharges } from "../allocate-booking-refund-to-additional-charges";

function mockAdmin() {
  return {
    from(table: string) {
      let id: string | null = null;
      const api = {
        select: () => api,
        eq: (_col: string, value: string) => {
          id = value;
          return api;
        },
        maybeSingle: async () => {
          if (table === "bookings") return { data: { ...state.booking }, error: null };
          if (table === "booking_refunds") return { data: id ? (state.refunds[id] ?? null) : null, error: null };
          return { data: null, error: null };
        },
        then: (resolve: (v: unknown) => unknown) =>
          resolve({
            data: table === "additional_charges" ? state.charges.map((c) => ({ ...c })) : [],
            error: null,
          }),
      };
      return api;
    },
  } as never;
}

describe("allocateBookingRefundToAdditionalCharges", () => {
  beforeEach(() => {
    applyMock.mockClear();
    state.booking = { id: "b1", total_paid: 150, total_refunded: 0, currency: "ZAR" };
    state.charges = [
      {
        id: "newer",
        amount: 30,
        status: "paid",
        refunded_amount: 0,
        paid_at: "2026-12-02T10:00:00Z",
        created_at: "2026-12-02T09:00:00Z",
      },
      {
        id: "older",
        amount: 20,
        status: "paid",
        refunded_amount: 0,
        paid_at: "2026-12-01T10:00:00Z",
        created_at: "2026-12-01T09:00:00Z",
      },
    ];
    state.refunds = {};
  });

  it("allocates nothing when the refund stays within base money", async () => {
    state.booking.total_refunded = 100;
    state.refunds.r1 = { amount: 100, status: "completed", additional_charge_id: null };

    const result = await allocateBookingRefundToAdditionalCharges(mockAdmin(), { bookingId: "b1", refundId: "r1" });

    expect(result).toEqual([]);
    expect(applyMock).not.toHaveBeenCalled();
  });

  it("allocates the amount beyond base to the oldest charge first", async () => {
    state.booking.total_refunded = 115;
    state.refunds.r1 = { amount: 115, status: "completed", additional_charge_id: null };

    const result = await allocateBookingRefundToAdditionalCharges(mockAdmin(), { bookingId: "b1", refundId: "r1" });

    expect(result).toEqual([{ chargeId: "older", amount: 15 }]);
    expect(applyMock).toHaveBeenCalledTimes(1);
    expect(applyMock.mock.calls[0][1]).toEqual({
      chargeId: "older",
      bookingId: "b1",
      refundId: null,
      refundAmount: 15,
    });
    expect(state.charges.find((c) => c.id === "older")?.status).toBe("partially_refunded");
  });

  it("spills into the next charge without linking a refund split across charges", async () => {
    state.booking.total_refunded = 100;
    await allocateBookingRefundToAdditionalCharges(mockAdmin(), { bookingId: "b1", refundId: null });
    state.booking.total_refunded = 130;
    state.refunds.r2 = { amount: 30, status: "completed", additional_charge_id: null };

    const result = await allocateBookingRefundToAdditionalCharges(mockAdmin(), { bookingId: "b1", refundId: "r2" });

    expect(result).toEqual([
      { chargeId: "older", amount: 20 },
      { chargeId: "newer", amount: 10 },
    ]);
    expect(applyMock.mock.calls.every((call) => call[1].refundId == null)).toBe(true);
  });

  it("allocates nothing more when re-run for the same refund", async () => {
    state.booking.total_refunded = 120;
    state.refunds.r1 = { amount: 20, status: "completed", additional_charge_id: null };

    const first = await allocateBookingRefundToAdditionalCharges(mockAdmin(), { bookingId: "b1", refundId: "r1" });
    expect(first).toEqual([{ chargeId: "older", amount: 20 }]);
    expect(applyMock.mock.calls[0][1].refundId).toBe("r1");

    const second = await allocateBookingRefundToAdditionalCharges(mockAdmin(), { bookingId: "b1", refundId: "r1" });
    expect(second).toEqual([]);
    expect(applyMock).toHaveBeenCalledTimes(1);
  });

  it("never throws when the client fails", async () => {
    const broken = {
      from() {
        throw new Error("db down");
      },
    } as never;
    await expect(
      allocateBookingRefundToAdditionalCharges(broken, { bookingId: "b1", refundId: "r1" }),
    ).resolves.toEqual([]);
  });
});
