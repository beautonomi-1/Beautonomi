import { beforeEach, describe, expect, it, vi } from "vitest";

const mockCancelPendingBookingRequest = vi.fn();
const mockVerifyAndSettleOnlinePayment = vi.fn();
const mockNotifyDepositConfirmed = vi.fn();
const mockNotifyDepositReminder = vi.fn();

vi.mock("@/lib/bookings/cancel-pending-booking-request", () => ({
  cancelPendingBookingRequest: (...args: unknown[]) => mockCancelPendingBookingRequest(...args),
}));

vi.mock("@/lib/notifications/deposit-hold-notifications", () => ({
  notifyDepositConfirmed: (...args: unknown[]) => mockNotifyDepositConfirmed(...args),
  notifyDepositReminder: (...args: unknown[]) => mockNotifyDepositReminder(...args),
}));

vi.mock("@/lib/payments/resolve-online-verify", () => ({
  verifyAndSettleOnlinePayment: (...args: unknown[]) => mockVerifyAndSettleOnlinePayment(...args),
}));

type QueryResult = { data: unknown; error: null };

function thenableQuery(result: QueryResult) {
  const query: Record<string, unknown> = {};
  const self = () => query;
  query.select = vi.fn(self);
  query.eq = vi.fn(self);
  query.not = vi.fn(self);
  query.is = vi.fn(self);
  query.lte = vi.fn(self);
  query.gt = vi.fn(self);
  query.order = vi.fn(self);
  query.limit = vi.fn(async () => result);
  query.update = vi.fn(self);
  query.then = (resolve: (value: QueryResult) => unknown, reject?: (reason: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return query;
}

describe("runExpireDepositHolds", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCancelPendingBookingRequest.mockResolvedValue({ ok: true });
    mockNotifyDepositConfirmed.mockResolvedValue(false);
    mockNotifyDepositReminder.mockResolvedValue(false);
  });

  it("does not release a hold while a pending pay-remaining payment is still processing", async () => {
    const dueHold = {
      id: "booking-hold-1",
      customer_id: "customer-1",
      deposit_due_at: "2026-12-24T08:00:00.000Z",
      created_at: "2026-12-23T08:00:00.000Z",
      payment_reference: null,
      payment_provider: "paystack",
      tenant_id: "tenant-1",
      payment_option: "deposit",
      deposit_required: true,
      deposit_amount: 200,
      total_amount: 1000,
      total_paid: 0,
      total_refunded: 0,
      currency: "ZAR",
      status: "pending",
      deposit_confirmed_at: null,
    };

    let bookingsCall = 0;
    const admin = {
      from: vi.fn((table: string) => {
        if (table === "payments") {
          return thenableQuery({
            data: [{ payment_provider_transaction_id: "pay_remaining_inflight" }],
            error: null,
          });
        }
        bookingsCall += 1;
        if (bookingsCall === 1) return thenableQuery({ data: [], error: null });
        if (bookingsCall === 2) return thenableQuery({ data: [], error: null });
        return thenableQuery({ data: [dueHold], error: null });
      }),
    };

    mockVerifyAndSettleOnlinePayment.mockResolvedValue({
      paid: false,
      provider: "paystack",
      paystackVerifyJson: { data: { status: "ongoing" } },
    });

    const { runExpireDepositHolds } = await import("./run-expire-deposit-holds");
    const result = await runExpireDepositHolds(admin as never, new Date("2026-12-24T10:00:00.000Z"));

    expect(mockVerifyAndSettleOnlinePayment).toHaveBeenCalledWith(
      { reference: "pay_remaining_inflight", tenantId: "tenant-1" },
      admin,
    );
    expect(mockCancelPendingBookingRequest).not.toHaveBeenCalled();
    expect(result.waiting_gateway).toBe(1);
    expect(result.expired).toBe(0);
  });

  it("releases a due hold when no payment is in progress", async () => {
    const dueHold = {
      id: "booking-hold-2",
      customer_id: "customer-1",
      deposit_due_at: "2026-12-24T08:00:00.000Z",
      created_at: "2026-12-23T08:00:00.000Z",
      payment_reference: null,
      payment_provider: null,
      tenant_id: "tenant-1",
      payment_option: "deposit",
      deposit_required: true,
      deposit_amount: 200,
      total_amount: 1000,
      total_paid: 0,
      total_refunded: 0,
      currency: "ZAR",
      status: "pending",
      deposit_confirmed_at: null,
    };

    let bookingsCall = 0;
    const admin = {
      from: vi.fn((table: string) => {
        if (table === "payments") {
          return thenableQuery({ data: [], error: null });
        }
        bookingsCall += 1;
        if (bookingsCall <= 2) return thenableQuery({ data: [], error: null });
        return thenableQuery({ data: [dueHold], error: null });
      }),
    };

    const { runExpireDepositHolds } = await import("./run-expire-deposit-holds");
    const result = await runExpireDepositHolds(admin as never, new Date("2026-12-24T10:00:00.000Z"));

    expect(mockVerifyAndSettleOnlinePayment).not.toHaveBeenCalled();
    expect(mockCancelPendingBookingRequest).toHaveBeenCalledWith(admin, "booking-hold-2", {
      reason: "deposit_unpaid",
      paymentStatus: "pending",
    });
    expect(result.expired).toBe(1);
  });
});
