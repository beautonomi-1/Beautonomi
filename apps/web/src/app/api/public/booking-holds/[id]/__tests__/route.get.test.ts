import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockGetUser = vi.fn();
let holdRow: Record<string, unknown> | null = null;
let bookingRow: Record<string, unknown> | null = null;
let listRows: Record<string, unknown[]> = {};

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
const mockLoadUnpaidCheckout = vi.fn();
vi.mock("@/lib/bookings/load-unpaid-checkout", () => ({
  loadUnpaidCheckout: (...args: unknown[]) => mockLoadUnpaidCheckout(...args),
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
      chain.then = (resolve: (v: unknown) => unknown) =>
        Promise.resolve({ data: listRows[table] ?? [], error: null }).then(resolve);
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
    listRows = {};
    mockLoadUnpaidCheckout.mockResolvedValue({
      booking_id: BOOKING_ID,
      booking_number: "B-1",
      currency: "ZAR",
      services: [],
      addons: [],
      products: [],
      group: null,
      special_requests: null,
      house_call_instructions: null,
      payment_option: "full",
      totals: {
        travel_fee: 0,
        service_fee: 0,
        tax: 0,
        tax_inclusive: true,
        tip: 0,
        discount: 0,
        total: 100,
        wallet_applied: 0,
        gift_card_applied: 0,
        reschedule_credit_applied: 0,
        amount_due_now: 100,
        remaining_later: 0,
      },
    });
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
    expect(body.data?.resume?.booking_id).toBe(BOOKING_ID);
    expect(mockLoadUnpaidCheckout).toHaveBeenCalled();
  });

  it("does not include resume for another customer's consumed hold", async () => {
    mockGetUser.mockResolvedValue({ data: { user: { id: OTHER_ID } } });
    bookingRow = null;
    const { status, body } = await callGet();
    expect(status).toBe(410);
    expect(body.data?.resume).toBeUndefined();
    expect(mockLoadUnpaidCheckout).not.toHaveBeenCalled();
  });

  it("returns a paid booking without anything left to pay", async () => {
    bookingRow = { ...bookingRow, status: "confirmed", payment_status: "paid" };
    mockGetUser.mockResolvedValue({ data: { user: { id: OWNER_ID } } });
    const { status, body } = await callGet();
    expect(status).toBe(200);
    expect(body.data?.checkout_resumable).toBe(false);
    expect(body.data?.resume).toBeUndefined();
    expect(mockLoadUnpaidCheckout).not.toHaveBeenCalled();
  });

  it("restores add-ons and priced product variants on an active hold, without a resume payload", async () => {
    holdRow = {
      ...holdRow,
      hold_status: "active",
      expires_at: new Date(Date.now() + 600_000).toISOString(),
      metadata: {
        addon_ids: ["a1"],
        product_lines: [
          { product_id: "p1", product_variant_id: "v1", quantity: 2 },
          { product_id: "p1", product_variant_id: "v-free", quantity: 1 },
          { product_id: "p1", product_variant_id: "v-other", quantity: 1 },
          { product_id: "p-inactive", quantity: 1 },
        ],
      },
    };
    listRows = {
      offerings: [{ id: "a1", title: "Wash", price: 80, duration_minutes: 15, currency: "ZAR" }],
      products: [{ id: "p1", name: "Oil", retail_price: 100, currency: "ZAR" }],
      product_variants: [
        { id: "v1", product_id: "p1", retail_price: 140 },
        { id: "v-free", product_id: "p1", retail_price: 0 },
        { id: "v-other", product_id: "p2", retail_price: 5 },
      ],
    };
    const { status, body } = await callGet();
    expect(status).toBe(200);
    expect(body.data?.resume).toBeUndefined();
    expect(mockLoadUnpaidCheckout).not.toHaveBeenCalled();
    expect(body.data?.cart_extras.addons).toEqual([
      { id: "a1", title: "Wash", price: 80, duration_minutes: 15, currency: "ZAR" },
    ]);
    expect(
      body.data?.cart_extras.products.map((p: Record<string, unknown>) => [p.product_variant_id, p.unit_price, p.quantity]),
    ).toEqual([
      ["v1", 140, 2],
      ["v-free", 100, 1],
    ]);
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