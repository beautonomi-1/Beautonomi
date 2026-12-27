import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockCalculateTravelFeeForHold = vi.fn();
const mockRequirePublicTenant = vi.fn();

vi.mock("@/lib/monitoring/route-metrics", () => ({
  withRouteMetrics: (_req: unknown, _path: string, _method: string, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/http/no-store", () => ({
  withNoStore: (handler: unknown) => handler,
}));
vi.mock("@/lib/supabase/server", () => ({
  getSupabaseServer: vi.fn(async () => ({
    auth: { getUser: async () => ({ data: { user: null } }) },
  })),
}));
const mockGetSupabaseAdmin = vi.fn(() => ({ from: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: (...args: unknown[]) => mockGetSupabaseAdmin(...args),
}));
vi.mock("@/lib/http/idempotency", () => ({
  extractIdempotencyKey: () => null,
  lookupIdempotentResponse: vi.fn(async () => null),
  rememberIdempotentResponse: vi.fn(async () => undefined),
}));
vi.mock("@/lib/security/captcha", () => ({
  verifyPublicBookingCaptcha: vi.fn(async () => ({ ok: true })),
}));
vi.mock("@/lib/travel/calculateTravelFeeForHold", () => ({
  calculateTravelFeeForHold: (...args: unknown[]) => mockCalculateTravelFeeForHold(...args),
}));
vi.mock("@/lib/tenant/require-public-tenant", () => ({
  requirePublicTenant: (...args: unknown[]) => mockRequirePublicTenant(...args),
}));

const mockResolveDefaultSalonLocationId = vi.fn();
vi.mock("@/lib/bookings/resolve-default-salon-location", () => ({
  resolveDefaultSalonLocationId: (...args: unknown[]) =>
    mockResolveDefaultSalonLocationId(...args),
}));

const PROVIDER_ID = "11111111-1111-4111-8111-111111111111";
const OFFERING_ID = "22222222-2222-4222-8222-222222222222";

function holdRequest(address: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return new NextRequest("http://localhost/api/public/booking-holds", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      provider_id: PROVIDER_ID,
      services: [{ offering_id: OFFERING_ID }],
      start_at: "2026-12-20T09:00:00.000Z",
      end_at: "2026-12-20T10:00:00.000Z",
      location_type: "at_home",
      address,
      ...extra,
    }),
  });
}

describe("POST /api/public/booking-holds house-call quote", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveDefaultSalonLocationId.mockResolvedValue(null);
    mockRequirePublicTenant.mockResolvedValue(
      new Response(JSON.stringify({ error: { code: "TENANT_STOP" } }), { status: 418 }),
    );
  });

  it("refuses an address outside the service area before holding a slot", async () => {
    mockCalculateTravelFeeForHold.mockResolvedValue({
      travelFee: 0,
      distanceKm: 0,
      withinServiceArea: false,
      errorCode: "OUTSIDE_SERVICE_AREA",
    });
    const { POST } = await import("../route");
    const res = await POST(
      holdRequest({ line1: "1 Far Road", city: "Far", country: "South Africa", latitude: -33.9, longitude: 18.4 }),
    );
    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error?.code).toBe("OUTSIDE_SERVICE_AREA");
    expect(mockCalculateTravelFeeForHold).toHaveBeenCalledWith(
      expect.anything(),
      PROVIDER_ID,
      expect.objectContaining({ latitude: -33.9, longitude: 18.4 }),
    );
    expect(mockRequirePublicTenant).not.toHaveBeenCalled();
  });

  it("returns 503 when the route quote is unavailable", async () => {
    mockCalculateTravelFeeForHold.mockResolvedValue({
      travelFee: 0,
      distanceKm: 0,
      withinServiceArea: false,
      errorCode: "SERVICE_UNAVAILABLE",
    });
    const { POST } = await import("../route");
    const res = await POST(
      holdRequest({ line1: "1 Oak Street", city: "Johannesburg", country: "South Africa", latitude: -26.2, longitude: 28.04 }),
    );
    expect(res.status).toBe(503);
  });

  it.each([
    { addon_ids: ["not-an-id"] },
    { product_lines: [{ product_id: "not-an-id", quantity: 1 }] },
    { product_lines: [{ product_id: OFFERING_ID, quantity: 0 }] },
  ])("rejects invalid checkout extras: %j", async (extra) => {
    const { POST } = await import("../route");
    const res = await POST(
      holdRequest({ line1: "1 Oak Street", city: "Johannesburg", country: "South Africa", latitude: -26.2, longitude: 28.04 }, extra),
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error?.code).toBe("VALIDATION_ERROR");
    expect(mockCalculateTravelFeeForHold).not.toHaveBeenCalled();
  });

  it("requires address coordinates for a house call", async () => {
    const { POST } = await import("../route");
    const res = await POST(holdRequest({ line1: "1 Oak Street", city: "Johannesburg", country: "South Africa" }));
    expect(res.status).toBe(400);
    expect(mockCalculateTravelFeeForHold).not.toHaveBeenCalled();
  });

  it("continues past the quote for an address inside the service area", async () => {
    mockCalculateTravelFeeForHold.mockResolvedValue({
      travelFee: 0,
      distanceKm: 3,
      withinServiceArea: true,
      bufferMinutes: 12,
    });
    const { POST } = await import("../route");
    const res = await POST(
      holdRequest({ line1: "1 Oak Street", city: "Johannesburg", country: "South Africa", latitude: -26.2, longitude: 28.04 }),
    );
    expect(mockRequirePublicTenant).toHaveBeenCalled();
    expect(res.status).toBe(418);
  });
});
