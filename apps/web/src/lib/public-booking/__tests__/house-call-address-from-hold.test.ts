import { describe, expect, it } from "vitest";
import { houseCallAddressFromHold, houseCallAddressReady } from "../house-call-address-from-hold";

const snapshot = {
  line1: "12 Oak Street",
  city: "Johannesburg",
  country: "South Africa",
  postal_code: "2000",
  latitude: -26.2041,
  longitude: 28.0473,
};

describe("houseCallAddressFromHold", () => {
  it("restores the quoted address and fee from a house-call hold", () => {
    const address = houseCallAddressFromHold({
      location_type: "at_home",
      address_snapshot: snapshot,
      travel_fee: 80,
      travel_distance_km: 12.4,
      metadata: { travel_time_minutes: 22, travel_zone_id: "zone-1" },
    });
    expect(address).toEqual({
      fullAddress: "12 Oak Street, Johannesburg, 2000, South Africa",
      zoneId: "zone-1",
      travelFee: 80,
      distanceKm: 12.4,
      travelTimeMinutes: 22,
      coordinates: { lat: -26.2041, lng: 28.0473 },
      structuredAddress: { line1: "12 Oak Street", city: "Johannesburg", country: "South Africa", postalCode: "2000" },
    });
    expect(houseCallAddressReady(address)).toBe(true);
  });

  it("keeps a confirmed travel fee of 0", () => {
    const address = houseCallAddressFromHold({ location_type: "at_home", address_snapshot: snapshot, travel_fee: 0 });
    expect(address?.travelFee).toBe(0);
    expect(houseCallAddressReady(address)).toBe(true);
  });

  it("returns null without a quoted fee, coordinates, or a street", () => {
    expect(houseCallAddressFromHold({ location_type: "at_home", address_snapshot: snapshot })).toBeNull();
    expect(
      houseCallAddressFromHold({
        location_type: "at_home",
        address_snapshot: { ...snapshot, latitude: null },
        travel_fee: 80,
      }),
    ).toBeNull();
    expect(
      houseCallAddressFromHold({ location_type: "at_home", address_snapshot: { ...snapshot, line1: " " }, travel_fee: 80 }),
    ).toBeNull();
  });

  it("ignores a salon hold", () => {
    expect(houseCallAddressFromHold({ location_type: "at_salon", address_snapshot: snapshot, travel_fee: 0 })).toBeNull();
  });
});

describe("houseCallAddressReady", () => {
  it("needs coordinates, a street, and a quoted fee", () => {
    expect(houseCallAddressReady(null)).toBe(false);
    expect(houseCallAddressReady({ coordinates: { lat: 1, lng: 2 }, structuredAddress: { line1: "A" } })).toBe(false);
    expect(houseCallAddressReady({ structuredAddress: { line1: "A" }, travelFee: 10 })).toBe(false);
  });
});
