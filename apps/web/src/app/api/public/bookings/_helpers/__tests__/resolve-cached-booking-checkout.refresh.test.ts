import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";

const mockVerify = vi.fn();
const mockInitialize = vi.fn();
const mockPreviousCheckout = vi.fn();
vi.mock("@/lib/payments/resolve-online-verify", () => ({
  verifyAndSettleOnlinePayment: (...args: unknown[]) => mockVerify(...args),
}));
vi.mock("@/lib/payments/online-payment", () => ({
  initializeOnlinePayment: (...args: unknown[]) => mockInitialize(...args),
}));
vi.mock("@/lib/payments/online-payment-checkouts", () => ({
  getOnlinePaymentCheckoutByReference: (...args: unknown[]) => mockPreviousCheckout(...args),
}));
vi.mock("@/lib/env/app-url", () => ({ getAppBaseUrl: () => "https://app.test" }));

import { resolveCachedBookingCheckout } from "../resolve-cached-booking-checkout";

let pendingPayment: { id: string } | null;
let issuedAmount: number;
let writes: Array<{ table: string; op: "insert" | "update"; values: Record<string, unknown> }>;

const admin = {
  from(table: string) {
    const eqs: Record<string, unknown> = {};
    const done = () => Promise.resolve({ data: null, error: null });
    const chain: Record<string, unknown> = {
      select: () => chain,
      filter: () => chain,
      order: () => chain,
      limit: () => chain,
      eq: (column: string, value: unknown) => {
        eqs[column] = value;
        return chain;
      },
      insert: (values: Record<string, unknown>) => {
        writes.push({ table, op: "insert", values });
        return done();
      },
      update: (values: Record<string, unknown>) => {
        writes.push({ table, op: "update", values });
        return chain;
      },
      then: (resolve: (v: unknown) => unknown) => done().then(resolve),
      maybeSingle: async () => {
        if (table === "users") return { data: { email: "me@test.dev" }, error: null };
        if (table === "booking_holds") return { data: { id: "h1", metadata: {} }, error: null };
        if (table === "payments") {
          return eqs.status === "pending"
            ? { data: pendingPayment, error: null }
            : { data: { amount: issuedAmount }, error: null };
        }
        return {
          data: {
            id: "b1",
            status: "pending_payment",
            payment_status: "pending",
            payment_reference: "ref_old",
            tenant_id: "t1",
            provider_id: "p1",
            booking_number: "B-1",
            currency: "ZAR",
            total_amount: 900,
            payment_option: "full",
          },
          error: null,
        };
      },
    };
    return chain;
  },
} as unknown as SupabaseClient;

const resume = () => resolveCachedBookingCheckout(admin, "b1", "u1", "https://pay.test/old");

describe("resolveCachedBookingCheckout refresh", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    writes = [];
    pendingPayment = { id: "pay1" };
    issuedAmount = 300;
    mockVerify.mockResolvedValue({ paid: false, provider: "paystack", paystackVerifyJson: { data: { status: "failed" } } });
    mockInitialize.mockResolvedValue({ provider: "paystack", authorizationUrl: "https://pay.test/new" });
    mockPreviousCheckout.mockResolvedValue({
      metadata: {
        cancel_action: "https://app.test/checkout/cancelled?booking_id=b1&hold_id=h1&context=app",
      },
    });
  });

  it("charges the organiser's issued share, not the group total", async () => {
    const r = await resume();
    expect(r).toMatchObject({ kind: "payable", paymentUrl: "https://pay.test/new" });
    expect(mockInitialize.mock.calls[0][0]).toMatchObject({
      amountInSmallestUnit: 30_000,
      metadata: { amount_to_collect: 300 },
    });
    expect(writes).toContainEqual(
      expect.objectContaining({ table: "payments", op: "update", values: expect.objectContaining({ amount: 300 }) }),
    );
  });

  it("inserts the pending payment when the row is missing", async () => {
    pendingPayment = null;
    await resume();
    const insert = writes.find((w) => w.table === "payments" && w.op === "insert");
    expect(insert?.values).toMatchObject({ booking_id: "b1", user_id: "u1", status: "pending", amount: 300 });
  });

  it("keeps returning to the app when the first checkout came from it", async () => {
    await resume();
    const args = mockInitialize.mock.calls[0][0] as { callbackUrl: string; metadata: { cancel_action: string } };
    expect(args.callbackUrl).toContain("context=app");
    expect(args.metadata.cancel_action).toContain("context=app");
  });

  it("keeps the same hosted page while the gateway can still take payment", async () => {
    mockVerify.mockResolvedValue({ paid: false, provider: "paystack", paystackVerifyJson: { data: { status: "abandoned" } } });
    expect(await resume()).toMatchObject({ paymentUrl: "https://pay.test/old", paymentReference: "ref_old" });
    expect(mockInitialize).not.toHaveBeenCalled();
  });
});
