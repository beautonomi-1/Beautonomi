import { describe, expect, it, vi } from "vitest";
import { applyAdditionalChargeRefundState } from "../apply-additional-charge-refund";

describe("applyAdditionalChargeRefundState RPC path", () => {
  it("uses the transactional RPC when it returns a status", async () => {
    const rpc = vi.fn(async () => ({
      data: { status: "refunded", refunded_amount: 20 },
      error: null,
    }));
    const result = await applyAdditionalChargeRefundState(
      { rpc, from: vi.fn() } as never,
      { chargeId: "charge-1", bookingId: "booking-1", refundId: "refund-1", refundAmount: 20 },
    );
    expect(rpc).toHaveBeenCalledWith(
      "apply_additional_charge_refund_state",
      expect.objectContaining({ p_charge_id: "charge-1", p_refund_amount: 20 }),
    );
    expect(result).toEqual({ status: "refunded", refunded_amount: 20 });
  });
});
