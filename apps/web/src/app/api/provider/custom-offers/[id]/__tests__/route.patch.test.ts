import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockRequirePermission = vi.fn();
const mockGetSupabaseServer = vi.fn();
const mockGetProviderIdForUser = vi.fn();
const mockGetSupabaseAdmin = vi.fn();
const mockPatchCustomOfferMessageAttachments = vi.fn();
const mockGetNotificationTemplate = vi.fn();
const mockGeocodeStored = vi.fn();
const mockResolveTravel = vi.fn();
const mockOfferUpdate = vi.fn();

vi.mock("@/lib/travel/geocode-stored-house-call-address", () => ({
  geocodeStoredHouseCallAddress: (...args: unknown[]) => mockGeocodeStored(...args),
}));

vi.mock("@/lib/travel/resolve-provider-at-home-travel", () => ({
  resolveProviderAtHomeTravel: (...args: unknown[]) => mockResolveTravel(...args),
}));

vi.mock("@/lib/supabase/server", () => ({
  getSupabaseServer: (...args: unknown[]) => mockGetSupabaseServer(...args),
}));

vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: (...args: unknown[]) => mockGetSupabaseAdmin(...args),
}));

vi.mock("@/lib/custom-offers/sync-offer-message-attachments", () => ({
  patchCustomOfferMessageAttachments: (...args: unknown[]) => mockPatchCustomOfferMessageAttachments(...args),
}));

vi.mock("@/lib/notifications/onesignal", () => ({
  getNotificationTemplate: (...args: unknown[]) => mockGetNotificationTemplate(...args),
  sendTemplateNotification: vi.fn(),
  sendToUser: vi.fn(),
}));

vi.mock("@/lib/auth/requirePermission", () => ({
  requirePermission: (...args: unknown[]) => mockRequirePermission(...args),
}));

vi.mock("@/lib/supabase/api-helpers", () => ({
  getProviderIdForUser: (...args: unknown[]) => mockGetProviderIdForUser(...args),
  successResponse: (data: unknown, status = 200) =>
    Response.json({ data, error: null }, { status }),
  handleApiError: (error: unknown, fallback: string) =>
    Response.json(
      { data: null, error: { message: error instanceof Error ? error.message : fallback } },
      { status: 500 },
    ),
  notFoundResponse: (msg: string) =>
    Response.json({ data: null, error: { message: msg, code: "NOT_FOUND" } }, { status: 404 }),
  errorResponse: (msg: string, code: string, status: number, extra?: unknown) =>
    Response.json({ data: null, error: { message: msg, code, ...(extra as object) } }, { status }),
}));

const houseCallRequest = {
  location_type: "at_home",
  address_line1: "12 Oak Street",
  address_line2: null,
  address_city: "Johannesburg",
  address_state: "Gauteng",
  address_country: "South Africa",
  address_postal_code: "2000",
};

function setupOffer(
  status: string,
  options: { parentRequest?: Record<string, unknown> | null; travelFee?: number } = {},
) {
  mockRequirePermission.mockResolvedValue({ authorized: true, user: { id: "user-1" } });
  mockGetProviderIdForUser.mockResolvedValue("provider-1");
  mockGetNotificationTemplate.mockResolvedValue(null);
  mockPatchCustomOfferMessageAttachments.mockResolvedValue(undefined);
  mockGetSupabaseServer.mockReturnValue({
    from: (table: string) => {
      if (table === "custom_offers") {
        return {
          select: () => ({
            eq: () => ({
              single: vi.fn().mockResolvedValue({
                data: {
                  id: "offer-1",
                  provider_id: "provider-1",
                  status,
                  request_id: "req-1",
                  currency: "ZAR",
                  travel_fee: options.travelFee ?? 0,
                },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === "custom_requests") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: vi.fn().mockResolvedValue({ data: options.parentRequest ?? null, error: null }),
            }),
          }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    },
  });
  mockGetSupabaseAdmin.mockReturnValue({
    from: (table: string) => {
      if (table === "custom_offers") {
        return {
          update: (values: unknown) => {
            mockOfferUpdate(values);
            return { eq: () => Promise.resolve({ error: null }) };
          },
        };
      }
      if (table === "custom_requests") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: vi.fn().mockResolvedValue({ data: { customer_id: "cust-1" }, error: null }),
            }),
          }),
          update: () => ({
            eq: () => ({
              in: () => Promise.resolve({ error: null }),
            }),
          }),
        };
      }
      if (table === "providers") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: vi.fn().mockResolvedValue({ data: { business_name: "Salon" }, error: null }),
            }),
          }),
        };
      }
      throw new Error(`Unexpected admin table ${table}`);
    },
  });
}

describe("PATCH /api/provider/custom-offers/[id]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
  });

  it("edits a changes_requested offer back to pending", async () => {
    setupOffer("changes_requested");
    const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const { PATCH } = await import("../route");
    const res = await PATCH(
      new NextRequest("https://app.example.com/api/provider/custom-offers/offer-1", {
        method: "PATCH",
        body: JSON.stringify({
          price: 450,
          duration_minutes: 90,
          expiration_at: future,
          notes: "Revised quote",
        }),
      }),
      { params: Promise.resolve({ id: "offer-1" }) },
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.data.updated).toBe(true);
    expect(mockPatchCustomOfferMessageAttachments).toHaveBeenCalledWith(
      expect.anything(),
      "offer-1",
      expect.objectContaining({ status: "pending" }),
    );
  });

  it("blocks payment_pending edits", async () => {
    setupOffer("payment_pending");
    const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const { PATCH } = await import("../route");
    const res = await PATCH(
      new NextRequest("https://app.example.com/api/provider/custom-offers/offer-1", {
        method: "PATCH",
        body: JSON.stringify({
          price: 450,
          duration_minutes: 90,
          expiration_at: future,
        }),
      }),
      { params: Promise.resolve({ id: "offer-1" }) },
    );
    expect(res.status).toBe(409);
  });

  it("keeps the saved travel fee when a house-call edit leaves the fee alone", async () => {
    setupOffer("changes_requested", { parentRequest: houseCallRequest, travelFee: 60 });
    const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const { PATCH } = await import("../route");
    const res = await PATCH(
      new NextRequest("https://app.example.com/api/provider/custom-offers/offer-1", {
        method: "PATCH",
        body: JSON.stringify({ price: 450, duration_minutes: 90, expiration_at: future, location_id: "11111111-1111-4111-8111-111111111111" }),
      }),
      { params: Promise.resolve({ id: "offer-1" }) },
    );
    expect(res.status).toBe(200);
    expect(mockGeocodeStored).not.toHaveBeenCalled();
    expect(mockResolveTravel).not.toHaveBeenCalled();
    expect(mockOfferUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ travel_fee: 60, location_id: null }),
    );
  });

  it("re-quotes a house-call fee change from the saved request address", async () => {
    setupOffer("changes_requested", { parentRequest: houseCallRequest, travelFee: 60 });
    mockGeocodeStored.mockResolvedValue({ ok: true, latitude: -26.2, longitude: 28.04 });
    mockResolveTravel.mockResolvedValue({ ok: true, quote: { travelFee: 0 }, overrideApplied: false });
    const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const { PATCH } = await import("../route");
    const res = await PATCH(
      new NextRequest("https://app.example.com/api/provider/custom-offers/offer-1", {
        method: "PATCH",
        body: JSON.stringify({ price: 450, duration_minutes: 90, expiration_at: future, travel_fee: 999 }),
      }),
      { params: Promise.resolve({ id: "offer-1" }) },
    );
    expect(res.status).toBe(200);
    expect(mockGeocodeStored).toHaveBeenCalledWith(expect.objectContaining({ address_line1: "12 Oak Street" }));
    expect(mockResolveTravel).toHaveBeenCalledWith(
      expect.anything(),
      "provider-1",
      expect.objectContaining({ line1: "12 Oak Street", latitude: -26.2, longitude: 28.04 }),
      expect.objectContaining({ serviceAreaOverride: false }),
    );
    expect(mockOfferUpdate).toHaveBeenCalledWith(expect.objectContaining({ travel_fee: 0 }));
  });

  it("refuses a house-call fee change when the saved address cannot be located", async () => {
    setupOffer("changes_requested", { parentRequest: houseCallRequest, travelFee: 60 });
    mockGeocodeStored.mockResolvedValue({
      ok: false,
      errorCode: "ADDRESS_NOT_FOUND",
      reason: "We could not find this address.",
      status: 400,
    });
    const future = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
    const { PATCH } = await import("../route");
    const res = await PATCH(
      new NextRequest("https://app.example.com/api/provider/custom-offers/offer-1", {
        method: "PATCH",
        body: JSON.stringify({ price: 450, duration_minutes: 90, expiration_at: future, travel_fee: 10 }),
      }),
      { params: Promise.resolve({ id: "offer-1" }) },
    );
    expect(res.status).toBe(400);
    expect(mockResolveTravel).not.toHaveBeenCalled();
    expect(mockOfferUpdate).not.toHaveBeenCalled();
  });
});
