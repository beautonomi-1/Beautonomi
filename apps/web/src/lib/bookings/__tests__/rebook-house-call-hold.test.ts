import { describe, expect, it } from "vitest";
import { rebookHouseCallHoldFields } from "../rebook-offer-service";

const quote = {
  travelFee: 80,
  distanceKm: 12.4,
  bufferMinutes: 25,
  travelTimeMinutes: 22,
  zoneId: "zone-1",
  address: {
    line1: "12 Oak Street",
    city: "Johannesburg",
    state: "Gauteng",
    country: "South Africa",
    postal_code: "2000",
    latitude: -26.2041,
    longitude: 28.0473,
  },
};

describe("rebook house-call hold", () => {
  it("stores the server quote and address on the hold", () => {
    const fields = rebookHouseCallHoldFields(quote, {
      kind: "rebook_offer",
      source_booking_id: "booking-1",
    });
    expect(fields.address_snapshot).toEqual(quote.address);
    expect(fields.metadata.travel_fee).toBe(80);
    expect(fields.metadata.travel_buffer_minutes).toBe(25);
    expect(fields.metadata.travel_zone_id).toBe("zone-1");
    expect(fields.metadata.kind).toBe("rebook_offer");
    expect(fields.metadata.source_booking_id).toBe("booking-1");
  });

  it("keeps a salon hold free of a travel quote", () => {
    const fields = rebookHouseCallHoldFields(null, { kind: "rebook_offer" });
    expect(fields.address_snapshot).toBeNull();
    expect(fields.metadata).toEqual({ kind: "rebook_offer" });
  });
});
