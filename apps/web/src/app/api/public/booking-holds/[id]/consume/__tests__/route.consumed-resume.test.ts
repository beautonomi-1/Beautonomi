import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockGetUser = vi.fn();
const mockResumeConsumedHold = vi.fn();
const holdSelects: string[] = [];

vi.mock("@/lib/http/no-store", () => ({
  withNoStore: (handler: unknown) => handler,
}));
vi.mock("@/lib/supabase/server", () => ({
  getSupabaseServer: vi.fn(async () => ({ auth: { getUser: mockGetUser } })),
}));
vi.mock("@/lib/tenant/require-public-tenant", () => ({
  requirePublicTenant: vi.fn(async () => ({ tenantId: "tenant-1" })),
}));
vi.mock("@/lib/tenant/market-availability", () => ({
  assertTransactionalMarketAllowedForTenantId: vi.fn(async () => null),
}));
vi.mock("@/lib/verification/verification-policy", () => ({
  resolveVerificationPolicy: vi.fn(async () => ({ requiredForCustomers: false })),
}));
vi.mock("@/lib/subscriptions/entitlements", () => ({
  isGiftCardsEnabledForTenant: vi.fn(async () => true),
}));
vi.mock("@/app/api/public/bookings/_helpers/resume-consumed-hold", () => ({
  resumeConsumedHold: (...args: unknown[]) => mockResumeConsumedHold(...args),
}));
vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => ({
    from: (table: string) => {
      const chain: Record<string, unknown> = {};
      const self = () => chain;
      chain.select = (cols?: string) => {
        if (table === "booking_holds" && typeof cols === "string") {
          holdSelects.push(cols);
        }
        return self();
      };
      chain.eq = self;
      chain.is = self;
      chain.update = self;
      chain.maybeSingle = async () => ({
        data:
          table === "booking_holds"
            ? { id: HOLD_ID, hold_status: "consumed", expires_at: new Date(Date.now() - 60_000).toISOString() }
            : table === "users"
              ? { customer_onboarding_completed_at: new Date().toISOString() }
              : null,
        error: null,
      });
      chain.single = async () => ({ data: null, error: null });
      return chain;
    },
    rpc: async () => ({ data: null, error: null }),
  }),
}));

import { POST } from "../route";

const HOLD_ID = "11111111-1111-4111-8111-111111111111";
const BOOKING_ID = "22222222-2222-4222-8222-222222222222";
const PAY_URL = "https://checkout.paystack.com/test";
const USER_ID = "33333333-3333-4333-8333-333333333333";

function request(body: Record<string, unknown> = {}) {
  return new NextRequest(`http://localhost/api/public/booking-holds/${HOLD_ID}/consume`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/public/booking-holds/[id]/consume consumed resume", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    holdSelects.length = 0;
    mockGetUser.mockResolvedValue({ data: { user: { id: USER_ID } }, error: null });
    mockResumeConsumedHold.mockResolvedValue(
      new Response(
        JSON.stringify({
          data: { booking_id: BOOKING_ID, payment_url: PAY_URL, payment_reference: "ref_1" },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    );
  });

  it("resumes a consumed hold without selecting columns booking_holds does not have", async () => {
    const res = await (POST as (r: NextRequest, c: { params: Promise<{ id: string }> }) => Promise<Response>)(
      request({}),
      { params: Promise.resolve({ id: HOLD_ID }) },
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data).toMatchObject({ booking_id: BOOKING_ID, payment_url: PAY_URL });
    expect(mockResumeConsumedHold).toHaveBeenCalled();
    expect(holdSelects.join(" ")).not.toContain("customer_id");
  });
});