import { describe, it, expect, vi, beforeEach } from "vitest";

const mockEnsure = vi.fn();
const mockResolveOrigin = vi.fn();
const mockGetMapboxService = vi.hoisted(() => vi.fn(async () => ({})));

vi.mock("../ensure-provider-location-coords", () => ({
  ensureProviderLocationCoords: (...args: unknown[]) => mockEnsure(...args),
  anyLocationHasUsableCoords: (rows: Array<{ latitude?: number | null }>) =>
    rows.some((r) => r.latitude != null && Number.isFinite(r.latitude)),
}));

vi.mock("@/lib/mapbox/mapbox", () => ({
  getMapboxService: (...args: unknown[]) => mockGetMapboxService(...args),
}));

vi.mock("@/lib/travel/resolve-travel-origin", () => ({
  resolveTravelOrigin: (...args: unknown[]) => mockResolveOrigin(...args),
}));

const providerRow = {
  id: "p1",
  offers_mobile_services: true,
  is_distance_filter_enabled: false,
  status: "active",
  deleted_at: null,
};

const travelDb = {
  from(table: string) {
    if (table === "providers") {
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: providerRow }),
          }),
        }),
      };
    }
    if (table === "provider_locations") {
      return {
        select: () => ({
          eq: () => ({
            eq: async () => ({
              data: [
                {
                  id: "loc-1",
                  latitude: null,
                  longitude: null,
                  location_type: "base",
                  address_line1: "1 Test",
                  city: "Joburg",
                  country: "ZA",
                },
              ],
            }),
          }),
        }),
      };
    }
    throw new Error(`Unexpected table ${table}`);
  },
};

vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: vi.fn(() => travelDb),
}));

const serviceAddress = {
  line1: "2 Client St",
  city: "Joburg",
  state: "",
  country: "ZA",
  postalCode: "2000",
  coordinates: { latitude: -26.21, longitude: 28.05 },
};

describe("quoteAtHomeTravel coordinate heal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetMapboxService.mockResolvedValue({});
    mockEnsure.mockImplementation(async (rows: unknown) => rows);
    mockResolveOrigin.mockResolvedValue(null);
  });

  it("calls ensureProviderLocationCoords when locations lack coordinates", async () => {
    const { quoteAtHomeTravel } = await import("../quote-at-home-travel");
    await quoteAtHomeTravel(travelDb as never, {
      providerId: "p1",
      serviceAddress,
    });
    expect(mockEnsure).toHaveBeenCalled();
  });

  it("returns PROVIDER_LOCATION_NOT_FOUND when origin cannot be resolved", async () => {
    const { quoteAtHomeTravel } = await import("../quote-at-home-travel");
    const result = await quoteAtHomeTravel(travelDb as never, {
      providerId: "p1",
      serviceAddress,
    });
    expect(result.errorCode).toBe("PROVIDER_LOCATION_NOT_FOUND");
    expect(result.reason).toBe("House calls aren't set up for this provider yet.");
  });

  it("still resolves an origin when Mapbox cannot start", async () => {
    mockGetMapboxService.mockRejectedValueOnce(new Error("MAPBOX_ACCESS_TOKEN not configured"));
    mockResolveOrigin.mockResolvedValue(null);
    const { quoteAtHomeTravel } = await import("../quote-at-home-travel");
    const result = await quoteAtHomeTravel(travelDb as never, {
      providerId: "p1",
      serviceAddress,
    });
    expect(mockResolveOrigin).toHaveBeenCalled();
    expect(result.errorCode).toBe("PROVIDER_LOCATION_NOT_FOUND");
  });
});
