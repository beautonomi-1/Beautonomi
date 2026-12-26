import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const HOLD_ID = "11111111-1111-4111-8111-111111111111";
const BOOKING_ID = "22222222-2222-4222-8222-222222222222";
const USER_ID = "33333333-3333-4333-8333-333333333333";

const mockGetUser = vi.fn();
const mockResolve = vi.fn();
const selects: string[] = [];
let holdRow: Record<string, unknown> | null = null;

vi.mock("@/lib/http/no-store", () => ({ withNoStore: (handler: unknown) => handler }));
vi.mock("@/lib/supabase/server", () => ({
  getSupabaseServer: vi.fn(async () => ({ auth: { getUser: mockGetUser } })),
}));
// The real resumeConsumedHold runs; only the gateway-facing resolver is replaced.
vi.mock("@/app/api/public/bookings/_helpers/resolve-cached-booking-checkout", () => ({
  resolveCachedBookingCheckout: (...args: unknown[]) => mockResolve(...args),
}));
vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => ({
    from: () => {
      const chain = {
        select: (columns: string) => {
          selects.push(columns);
          return chain;
        },
        eq: () => chain,
        maybeSingle: async () => ({ data: holdRow, error: null }),
      };
      return chain;
    },
  }),
}));

import { POST } from "../route";

async function call() {
  const res = await (POST as unknown as (r: NextRequest, c: { params: Promise<{ id: string }> }) => Promise<Response>)(
    new NextRequest(`http://localhost/api/public/booking-holds/${HOLD_ID}/resume-checkout`, { method: "POST" }),
    { params: Promise.resolve({ id: HOLD_ID }) },
  );
  return { status: res.status, body: await res.json() };
}

describe("POST /api/public/booking-holds/[id]/resume-checkout", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    selects.length = 0;
    mockGetUser.mockResolvedValue({ data: { user: { id: USER_ID } } });
    holdRow = {
      id: HOLD_ID,
      hold_status: "consumed",
      metadata: { booking_id: BOOKING_ID, payment_url: "https://pay.test/old" },
    };
  });

  it("asks a signed-out caller to sign in", async () => {
    mockGetUser.mockResolvedValue({ data: { user: null } });
    const { status, body } = await call();
    expect(status).toBe(401);
    expect(body.error?.code).toBe("AUTH_REQUIRED");
    expect(mockResolve).not.toHaveBeenCalled();
  });

  it("returns 404 for a hold that has no booking yet", async () => {
    holdRow = { id: HOLD_ID, hold_status: "active", metadata: {} };
    const { status, body } = await call();
    expect(status).toBe(404);
    expect(body.error?.code).toBe("CHECKOUT_NOT_OPEN");
  });

  it("returns 409 when the booking can no longer be paid", async () => {
    mockResolve.mockResolvedValue({ kind: "dead", bookingId: BOOKING_ID });
    const { status, body } = await call();
    expect(status).toBe(409);
    expect(body.error?.code).toBe("CHECKOUT_NO_LONGER_PAYABLE");
  });

  it("reports a payment that went through despite the cancel", async () => {
    mockResolve.mockResolvedValue({
      kind: "already_paid",
      bookingId: BOOKING_ID,
      paymentUrl: null,
      paymentReference: "ref_1",
    });
    const { status, body } = await call();
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ booking_id: BOOKING_ID, already_paid: true, payment_url: null });
  });

  it.each(["https://pay.test/new", null])("returns the payable checkout (url: %s)", async (paymentUrl) => {
    mockResolve.mockResolvedValue({
      kind: "payable",
      bookingId: BOOKING_ID,
      paymentUrl,
      paymentReference: "ref_1",
    });
    const { status, body } = await call();
    expect(status).toBe(200);
    expect(body.data).toMatchObject({ booking_id: BOOKING_ID, payment_url: paymentUrl });
    expect(body.data.already_paid).toBeUndefined();
    expect(mockResolve).toHaveBeenCalledWith(expect.anything(), BOOKING_ID, USER_ID, "https://pay.test/old");
  });

  it("only selects columns booking_holds has", async () => {
    mockResolve.mockResolvedValue({ kind: "dead" });
    await call();
    expect(selects).toEqual(["id, hold_status, metadata"]);
  });
});
