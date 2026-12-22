import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockGetUser = vi.fn();
const mockSettleOrRelease = vi.fn();
let holdRow: Record<string, unknown> | null = null;
let bookingRow: Record<string, unknown> | null = null;
const bookingFilters: Array<[string, unknown]> = [];

vi.mock("@/lib/http/no-store", () => ({
  withNoStore: (handler: unknown) => handler,
}));
vi.mock("@/lib/supabase/server", () => ({
  getSupabaseServer: vi.fn(async () => ({ auth: { getUser: mockGetUser } })),
}));
vi.mock("@/app/api/public/bookings/_helpers/release-own-open-checkouts", () => ({
  settleOrReleasePendingCheckout: (...args: unknown[]) => mockSettleOrRelease(...args),
}));
vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => ({
    from: (table: string) => {
      const chain = {
        select: () => chain,
        eq: (col: string, val: unknown) => {
          if (table === "bookings") bookingFilters.push([col, val]);
          return chain;
        },
        maybeSingle: async () => ({ data: table === "booking_holds" ? holdRow : bookingRow, error: null }),
      };
      return chain;
    },
  }),
}));

import { POST } from "../route";

const HOLD_ID = "11111111-1111-4111-8111-111111111111";
const BOOKING_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "33333333-3333-4333-8333-333333333333";

async function call() {
  const req = new NextRequest(`http://localhost/api/public/booking-holds/${HOLD_ID}/abandon-checkout`, {
    method: "POST",
  });
  const res = await (POST as (r: NextRequest, c: { params: Promise<{ id: string }> }) => Promise<Response>)(req, {
    params: Promise.resolve({ id: HOLD_ID }),
  });
  return { status: res.status, body: await res.json() };
}

describe("POST /api/public/booking-holds/[id]/abandon-checkout", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bookingFilters.length = 0;
    mockGetUser.mockResolvedValue({ data: { user: { id: USER_ID } } });
    holdRow = { id: HOLD_ID, hold_status: "consumed", metadata: { booking_id: BOOKING_ID } };
    bookingRow = {
      id: BOOKING_ID,
      status: "pending_payment",
      payment_status: "pending",
      customer_id: USER_ID,
      payment_reference: "ref_123",
      payment_provider: "paystack",
    };
    mockSettleOrRelease.mockResolvedValue({ bookingId: BOOKING_ID, action: "released" });
  });

  it("requires a signed-in customer", async () => {
    mockGetUser.mockResolvedValue({ data: { user: null } });
    const { status } = await call();
    expect(status).toBe(401);
    expect(mockSettleOrRelease).not.toHaveBeenCalled();
  });

  it("asks the gateway before releasing and scopes the booking to the caller", async () => {
    const { status, body } = await call();
    expect(status).toBe(200);
    expect(body.data).toEqual({ action: "released", booking_id: BOOKING_ID });
    expect(mockSettleOrRelease).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: BOOKING_ID }), USER_ID);
    expect(bookingFilters).toContainEqual(["customer_id", USER_ID]);
  });

  it("passes through a payment that is still processing", async () => {
    mockSettleOrRelease.mockResolvedValue({ bookingId: BOOKING_ID, action: "in_progress" });
    const { body } = await call();
    expect(body.data.action).toBe("in_progress");
  });

  it("reports an already paid booking as settled without touching it", async () => {
    bookingRow = { ...bookingRow!, payment_status: "paid", status: "confirmed" };
    const { body } = await call();
    expect(body.data).toEqual({ action: "settled", booking_id: BOOKING_ID });
    expect(mockSettleOrRelease).not.toHaveBeenCalled();
  });

  it("never releases a pay-at-venue booking (no gateway reference)", async () => {
    bookingRow = { ...bookingRow!, status: "confirmed", payment_reference: null };
    const { status } = await call();
    expect(status).toBe(404);
    expect(mockSettleOrRelease).not.toHaveBeenCalled();
  });

  it("refuses holds that were not consumed into a booking", async () => {
    holdRow = { id: HOLD_ID, hold_status: "active", metadata: {} };
    const { status } = await call();
    expect(status).toBe(404);
    expect(mockSettleOrRelease).not.toHaveBeenCalled();
  });

  it("refuses another customer's booking", async () => {
    bookingRow = null;
    const { status } = await call();
    expect(status).toBe(404);
    expect(mockSettleOrRelease).not.toHaveBeenCalled();
  });
});
