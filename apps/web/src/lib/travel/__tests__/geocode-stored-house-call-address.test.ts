import { beforeEach, describe, expect, it, vi } from "vitest";

const mockGeocode = vi.fn();
const mockGetMapboxService = vi.fn();

vi.mock("@/lib/mapbox/mapbox", () => ({
  getMapboxService: (...args: unknown[]) => mockGetMapboxService(...args),
}));

import {
  geocodeStoredHouseCallAddress,
  storedHouseCallAddressText,
} from "../geocode-stored-house-call-address";

const address = {
  address_line1: "12 Oak Street",
  address_city: "Johannesburg",
  address_postal_code: "2000",
  address_country: "South Africa",
};

describe("geocodeStoredHouseCallAddress", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetMapboxService.mockResolvedValue({ geocode: mockGeocode });
  });

  it("joins the saved address parts", () => {
    expect(storedHouseCallAddressText(address)).toBe("12 Oak Street, Johannesburg, 2000, South Africa");
  });

  it("returns the top match as latitude and longitude", async () => {
    mockGeocode.mockResolvedValue([{ center: [28.0473, -26.2041] }]);
    await expect(geocodeStoredHouseCallAddress(address)).resolves.toEqual({
      ok: true,
      latitude: -26.2041,
      longitude: 28.0473,
    });
    expect(mockGeocode).toHaveBeenCalledWith(
      "12 Oak Street, Johannesburg, 2000, South Africa",
      expect.objectContaining({ limit: 1 }),
    );
  });

  it("refuses an address without a street", async () => {
    const result = await geocodeStoredHouseCallAddress({ address_city: "Johannesburg" });
    expect(result).toMatchObject({ ok: false, errorCode: "VALIDATION_ERROR", status: 400 });
    expect(mockGeocode).not.toHaveBeenCalled();
  });

  it("reports an address Mapbox cannot find", async () => {
    mockGeocode.mockResolvedValue([]);
    await expect(geocodeStoredHouseCallAddress(address)).resolves.toMatchObject({
      ok: false,
      errorCode: "ADDRESS_NOT_FOUND",
      status: 400,
    });
  });

  it("returns 503 when Mapbox is unavailable", async () => {
    mockGetMapboxService.mockRejectedValue(new Error("MAPBOX_ACCESS_TOKEN not configured"));
    await expect(geocodeStoredHouseCallAddress(address)).resolves.toMatchObject({
      ok: false,
      errorCode: "SERVICE_UNAVAILABLE",
      status: 503,
    });
  });
});
