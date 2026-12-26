import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockGetUser = vi.fn();
let holdRow: Record<string, unknown> | null = null;
let bookingRow: Record<string, unknown> | null = null;

vi.mock("@/lib/http/no-store", () => ({
  withNoStore: (handler: unknown) => handler,
}));
vi.mock("@/lib/supabase/server", () => ({
  getSupabaseServer: vi.fn(async () => ({ auth: { getUser: mockGetUser } })),
}));
vi.mock("@/lib/tenant/require-public-tenant", () => ({
  requirePublicTenant: vi.fn(async () => ({ tenantId: "tenant-1" })),
}));
vi.mock("@/lib/on-demand/request-now-availability", () => ({
  getRequestNowAvailability: vi.fn(async () => ({ enabled: false })),
}));
vi.mock("@/lib/subscriptions/entitlements", () => ({
  getPaymentFeatureFlagsForTenant: vi.fn(async () => ({})),
}));
vi.mock("@/lib/bookings/cancellation-policy", () => ({
  getCancellationPolicy: vi.fn(async () => ({
    hours_before_cutoff: 24,
    grace_window_minutes: 0,
    policy_text: null,
    fee_amount: null,
    fee_type: null,
  })),
}));
vi.mock("@/lib/regions/config", () => ({
  getTenantRegionConfig: vi.fn(async () => ({ defaultCurrency: "ZAR" })),
}));
vi.mock("@/lib/payments/provider/registry", () => ({
  getPaymentProviderForTenant: vi.fn(async () => null),
}));
vi.mock("@/lib/payments/platform-payment-types", () => ({
  getPlatformPaymentTypesForTenant: vi.fn(async () => ({})),
}));
vi.mock("@/lib/tax/resolve-provider-vat", () => ({
  resolveProviderVat: vi.fn(async () => ({ ratePercent: 0, inclusive: true })),
}));
vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => ({
    from: (table: string) => {
      const chain: Record<string, unknown> = {};
      const self = () => chain;
      chain.select = self;
      chain.eq = self;
      chain.in = self;
      chain.or = self;
      chain.order = self;
      chain.limit = self;
      chain.update = self;
      chain.single = async () => ({ data: table === "booking_holds" ? holdRow : null, error: null });
      chain.maybeSingle = async () => ({
        data:
          table === "bookings"
            ? bookingRow
            : table === "booking_holds"
              ? holdRow
              : table === "providers"
                ? { tips_enabled: true, tip_presets: [10], currency: "ZAR", timezone: "Africa/Johannesburg" }
                : null,
        error: null,
      });
      return chain;
    },
  }),
}));

import { GET } from "../route";

const HOLD_ID = "11111111-1111-4111-8111-111111111111";
const BOOKING_ID = "22222222-2222-4222-8222-222222222222";
const OWNER_ID = "33333333-3333-4333-8333-333333333333";
const OTHER_ID = "44444444-4444-4444-8444-444444444444";

async function callGet() {
  const req = new NextRequest(`http://localhost/api/public/booking-holds/${HOLD_ID}`, {
    method: "GET",
  });
  const res = await (GET as (r: NextRequest, c: { params: Promise<{ id: string }> }) => Promise<Response>)(
    req,
    { params: Promise.resolve({ id: HOLD_ID }) },
  );
  return { status: res.status, body: await res.json() };
}

describe("GET /api/public/booking-holds/[id] consumed checkout resume", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    holdRow = {
      id: HOLD_ID,
      provider_id: "prov-1",
      hold_status: "consumed",
      expires_at: new Date(Date.now() - 60_000).toISOString(),
      metadata: { booking_id: BOOKING_ID },
      providers: { slug: "salon", tenant_id: "tenant-1" },
      booking_services_snapshot: [],
      start_at: new Date().toISOString(),
      end_at: new Date(Date.now() + 3_600_000).toISOString(),
      location_type: "at_salon",
    };
    bookingRow = {
      id: BOOKING_ID,
      status: "pending_payment",
      payment_status: "pending",
      customer_id: OWNER_ID,
    };
  });

  it("returns 401 when the hold is consumed and there is no session", async () => {
    mockGetUser.mockResolvedValue({ data: { user: null } });
    const { status, body } = await callGet();
    expect(status).toBe(401);
    expect(body.error?.code).toBe("AUTH_REQUIRED");
    expect(body.error?.message).toBe("Please sign in to continue this payment");
  });

  it("returns 410 without leaking booking id when another user reads a consumed hold", async () => {
    mockGetUser.mockResolvedValue({ data: { user: { id: OTHER_ID } } });
    bookingRow = null;
    const { status, body } = await callGet();
    expect(status).toBe(410);
    expect(body.error?.code).toBe("HOLD_INACTIVE");
    expect(body.error?.message).toBe("This slot is no longer available.");
    expect(body.data?.booking_id).toBeUndefined();
  });

  it("lets the booking owner resume an unpaid consumed hold after the hold expiry", async () => {
    mockGetUser.mockResolvedValue({ data: { user: { id: OWNER_ID } } });
    const { status, body } = await callGet();
    expect(status).toBe(200);
    expect(body.data?.booking_id).toBe(BOOKING_ID);
    expect(body.data?.checkout_resumable).toBe(true);
  });

  it("returns the public hold-inactive sentence instead of Hold is no longer active", async () => {
    holdRow = {
      ...holdRow,
      hold_status: "cancelled",
      metadata: {},
    };
    mockGetUser.mockResolvedValue({ data: { user: { id: OWNER_ID } } });
    const { status, body } = await callGet();
    expect(status).toBe(410);
    expect(body.error?.message).toBe("This slot is no longer available.");
    expect(body.error?.message).not.toBe("Hold is no longer active");
  });
});