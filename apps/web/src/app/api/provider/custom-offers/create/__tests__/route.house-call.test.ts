import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockGeocodeStored = vi.fn();
const mockResolveTravel = vi.fn();
const mockRequestInsert = vi.fn();

vi.mock("@/lib/auth/requirePermission", () => ({
  requirePermission: vi.fn().mockResolvedValue({ authorized: true, user: { id: "user-1" } }),
}));
vi.mock("@/lib/auth/permissions", () => ({ hasPermission: vi.fn().mockResolvedValue(false) }));
vi.mock("@/lib/server/feature-flags", () => ({ isFeatureEnabledServer: vi.fn().mockResolvedValue(true) }));
vi.mock("@/lib/subscriptions/feature-access", () => ({
  checkNewGateFeatureAccess: vi.fn().mockResolvedValue(true),
  SUBSCRIPTION_FEATURE_KEYS: { customRequests: "custom_requests" },
}));
vi.mock("@/lib/regions/config", () => ({ getTenantRegionConfig: vi.fn().mockResolvedValue(null) }));
vi.mock("@/lib/tenant/resolve-tenant-from-db", () => ({
  resolveTenantIdWithZaFallback: vi.fn().mockResolvedValue("tenant-1"),
}));
vi.mock("@/lib/chat/resolve-conversation", () => ({
  resolveCustomerProviderConversation: vi.fn(),
  updateConversationAfterMessage: vi.fn(),
}));
vi.mock("@/lib/notifications/insert-notification", () => ({ insertNotifications: vi.fn() }));
vi.mock("@/lib/travel/geocode-stored-house-call-address", () => ({
  geocodeStoredHouseCallAddress: (...args: unknown[]) => mockGeocodeStored(...args),
}));
vi.mock("@/lib/travel/resolve-provider-at-home-travel", () => ({
  resolveProviderAtHomeTravel: (...args: unknown[]) => mockResolveTravel(...args),
}));
vi.mock("@/lib/supabase/api-helpers", () => ({
  getProviderIdForUser: vi.fn().mockResolvedValue("provider-1"),
  successResponse: (data: unknown, status = 200) => Response.json({ data, error: null }, { status }),
  handleApiError: (error: unknown, fallback: string, status = 500) =>
    Response.json({ data: null, error: { message: error instanceof Error ? error.message : fallback } }, { status }),
  notFoundResponse: (msg: string) => Response.json({ data: null, error: { message: msg } }, { status: 404 }),
  errorResponse: (msg: string, code: string, status: number) =>
    Response.json({ data: null, error: { message: msg, code } }, { status }),
}));
vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          single: vi.fn().mockResolvedValue({ data: { id: "cust-1", full_name: "Client", email: null }, error: null }),
        }),
      }),
    }),
  }),
}));
vi.mock("@/lib/supabase/server", () => ({
  getSupabaseServer: vi.fn().mockResolvedValue({
    from: (table: string) => {
      if (table === "providers") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: vi.fn().mockResolvedValue({
                data: { tenant_id: "tenant-1", timezone: "Africa/Johannesburg" },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === "custom_requests") {
        return {
          insert: (values: unknown) => {
            mockRequestInsert(values);
            return {
              select: () => ({
                single: vi.fn().mockRejectedValue(new Error("stop after request insert")),
              }),
            };
          },
        };
      }
      throw new Error(`Unexpected table ${table}`);
    },
  }),
}));

function houseCallBody(extra: Record<string, unknown> = {}) {
  return {
    customer_id: "11111111-1111-4111-8111-111111111111",
    location_type: "at_home",
    description: "Bridal hair at home",
    price: 900,
    currency: "ZAR",
    duration_minutes: 120,
    expiration_at: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(),
    address_line1: "12 Oak Street",
    address_city: "Johannesburg",
    address_country: "South Africa",
    travel_fee: 999,
    ...extra,
  };
}

async function post(body: Record<string, unknown>) {
  const { POST } = await import("../route");
  return POST(
    new NextRequest("https://app.example.com/api/provider/custom-offers/create", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );
}

describe("POST /api/provider/custom-offers/create house calls", () => {
  beforeEach(() => {
    mockGeocodeStored.mockReset();
    mockResolveTravel.mockReset();
    mockRequestInsert.mockReset();
  });

  it("refuses an out-of-area address before saving the request", async () => {
    mockGeocodeStored.mockResolvedValue({ ok: true, latitude: -26.2, longitude: 28.04 });
    mockResolveTravel.mockResolvedValue({
      ok: false,
      errorCode: "OUTSIDE_SERVICE_AREA",
      reason: "This address is outside the service area.",
    });
    const res = await post(houseCallBody());
    expect(res.status).toBe(400);
    expect(mockRequestInsert).not.toHaveBeenCalled();
  });

  it("locates an address typed without coordinates and quotes from it", async () => {
    mockGeocodeStored.mockResolvedValue({ ok: true, latitude: -26.2, longitude: 28.04 });
    mockResolveTravel.mockResolvedValue({ ok: true, quote: { travelFee: 45 }, overrideApplied: false });
    await post(houseCallBody());
    expect(mockGeocodeStored).toHaveBeenCalledWith(expect.objectContaining({ address_line1: "12 Oak Street" }));
    expect(mockResolveTravel).toHaveBeenCalledWith(
      expect.anything(),
      "provider-1",
      expect.objectContaining({ latitude: -26.2, longitude: 28.04 }),
      expect.anything(),
    );
    expect(mockRequestInsert).toHaveBeenCalledTimes(1);
  });

  it("uses coordinates the screen already sent", async () => {
    mockResolveTravel.mockResolvedValue({ ok: true, quote: { travelFee: 0 }, overrideApplied: false });
    await post(houseCallBody({ address_latitude: -26.1, address_longitude: 28.0 }));
    expect(mockGeocodeStored).not.toHaveBeenCalled();
    expect(mockResolveTravel).toHaveBeenCalledWith(
      expect.anything(),
      "provider-1",
      expect.objectContaining({ latitude: -26.1, longitude: 28.0 }),
      expect.anything(),
    );
  });

  it("refuses an address that cannot be located without saving the request", async () => {
    mockGeocodeStored.mockResolvedValue({
      ok: false,
      errorCode: "ADDRESS_NOT_FOUND",
      reason: "Could not find this address.",
      status: 400,
    });
    const res = await post(houseCallBody());
    expect(res.status).toBe(400);
    expect(mockResolveTravel).not.toHaveBeenCalled();
    expect(mockRequestInsert).not.toHaveBeenCalled();
  });
});
