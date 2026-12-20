import { beforeEach, describe, expect, it, vi } from "vitest";

const reverseMock = vi.fn();
const applyRefundMock = vi.fn();

vi.mock("@/lib/payments/settle-paycloud-payment", () => ({
  reversePaycloudSettlement: (...args: unknown[]) => reverseMock(...args),
}));

vi.mock("@/lib/bookings/apply-additional-charge-refund", () => ({
  applyAdditionalChargeRefundState: (...args: unknown[]) => applyRefundMock(...args),
}));

vi.mock("@/lib/notifications/insert-notification", () => ({
  insertNotification: vi.fn(async () => undefined),
}));

import { completePaycloudRefund, isPaycloudRefundRow } from "../paycloud-refund";

function chain(result: { data?: unknown }) {
  const api: Record<string, unknown> = {};
  const self = () => api;
  for (const m of ["select", "eq", "in", "maybeSingle"]) api[m] = vi.fn(self);
  api.maybeSingle = vi.fn(async () => result);
  return api;
}

describe("completePaycloudRefund", () => {
  beforeEach(() => {
    reverseMock.mockReset();
    applyRefundMock.mockReset();
  });

  it("identifies refund rows", () => {
    expect(isPaycloudRefundRow({ trans_type: 3 } as never)).toBe(true);
    expect(isPaycloudRefundRow({ metadata: { refund_of_payment_id: "p1" } } as never)).toBe(true);
    expect(isPaycloudRefundRow({ trans_type: 1 } as never)).toBe(false);
  });

  it("updates the extra charge once after a successful card-machine refund", async () => {
    reverseMock.mockResolvedValue({ reversed: true });
    applyRefundMock.mockResolvedValue({ status: "refunded", refunded_amount: 20 });
    const from = vi.fn((table: string) => {
      if (table === "provider_paycloud_payments") {
        return chain({ data: { id: "orig", paycloud_order_id: "PC-1", merchant_order_no: "BN-1", status: "completed" } });
      }
      if (table === "additional_charges") {
        return chain({ data: { id: "charge-1", booking_id: "booking-1" } });
      }
      if (table === "booking_refunds") {
        return chain({ data: { id: "refund-1" } });
      }
      if (table === "bookings") {
        return chain({ data: { customer_id: "cust-1", booking_number: "BTN-1", ref_number: "BTN-1" } });
      }
      return chain({ data: null });
    });

    const result = await completePaycloudRefund({ from } as never, {
      id: "refund-pay",
      provider_id: "prov-1",
      entity_type: "additional_charge",
      entity_id: "charge-1",
      merchant_order_no: "BN-REF",
      paycloud_order_id: "PC-REF",
      trans_type: 3,
      amount: 20,
      metadata: { refund_of_payment_id: "orig" },
    });

    expect(result.reversed).toBe(true);
    expect(applyRefundMock).toHaveBeenCalledTimes(1);
    expect(applyRefundMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ chargeId: "charge-1", bookingId: "booking-1", refundAmount: 20 }),
    );
  });
});
