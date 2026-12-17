import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  ensureProviderLocationCoords,
  anyLocationHasUsableCoords,
  providerHasHouseCallSetupLocation,
} from "../ensure-provider-location-coords";

vi.mock("@/lib/mapbox/geocodeProviderLocation", () => ({
  geocodeProviderLocation: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: vi.fn(() => ({})),
}));

import { geocodeProviderLocation } from "@/lib/mapbox/geocodeProviderLocation";

describe("ensureProviderLocationCoords", () => {
  beforeEach(() => {
    vi.mocked(geocodeProviderLocation).mockReset();
  });

  it("returns rows unchanged when coordinates already exist", async () => {
    const rows = [
      {
        id: "loc-1",
        latitude: -26.2,
        longitude: 28.0,
        address_line1: "1 Test",
        city: "Joburg",
        country: "ZA",
      },
    ];
    const out = await ensureProviderLocationCoords(rows);
    expect(geocodeProviderLocation).not.toHaveBeenCalled();
    expect(out[0].latitude).toBe(-26.2);
  });

  it("geocodes and fills coordinates when missing", async () => {
    vi.mocked(geocodeProviderLocation).mockResolvedValue({
      ok: true,
      latitude: -26.1,
      longitude: 28.1,
    });
    const rows = [
      {
        id: "loc-2",
        latitude: null,
        longitude: null,
        address_line1: "2 Test",
        city: "Joburg",
        country: "ZA",
      },
    ];
    const out = await ensureProviderLocationCoords(rows);
    expect(geocodeProviderLocation).toHaveBeenCalledWith(expect.anything(), "loc-2");
    expect(out[0].latitude).toBe(-26.1);
    expect(out[0].longitude).toBe(28.1);
  });

  it("never throws when geocode fails", async () => {
    vi.mocked(geocodeProviderLocation).mockRejectedValue(new Error("mapbox down"));
    const rows = [
      {
        id: "loc-3",
        address_line1: "3 Test",
        city: "Joburg",
        country: "ZA",
      },
    ];
    await expect(ensureProviderLocationCoords(rows)).resolves.toEqual(rows);
  });
});

describe("providerHasHouseCallSetupLocation", () => {
  it("accepts geocodable address without coords", () => {
    expect(
      providerHasHouseCallSetupLocation([
        { id: "a", address_line1: "x", city: "c", country: "ZA", is_active: true },
      ]),
    ).toBe(true);
    expect(anyLocationHasUsableCoords([{ id: "a", latitude: 1, longitude: 2 }])).toBe(true);
  });
});