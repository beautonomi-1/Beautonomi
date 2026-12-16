import { describe, expect, it, beforeEach, afterEach } from "vitest";
import {
  mintAtHomeTravelQuoteToken,
  verifyAtHomeTravelQuoteToken,
  addressMatchesQuoteToken,
} from "@/lib/travel/at-home-travel-quote-token";

describe("at-home travel quote token", () => {
  const prior = process.env.TRAVEL_QUOTE_TOKEN_SECRET;

  beforeEach(() => {
    process.env.TRAVEL_QUOTE_TOKEN_SECRET = "test-travel-quote-secret";
  });

  afterEach(() => {
    if (prior === undefined) delete process.env.TRAVEL_QUOTE_TOKEN_SECRET;
    else process.env.TRAVEL_QUOTE_TOKEN_SECRET = prior;
  });

  const address = {
    line1: "12 Main Rd",
    city: "Cape Town",
    state: "",
    country: "South Africa",
    postalCode: "8001",
    coordinates: { latitude: -33.9, longitude: 18.4 },
  };

  it("mints and verifies a token", () => {
    const { token, payload } = mintAtHomeTravelQuoteToken("prov-1", address, {
      travelFee: 55,
      distanceKm: 12.3,
      bufferMinutes: 30,
      zoneId: "zone-1",
      origin: { locationId: "loc-1", latitude: -33.8, longitude: 18.5, originKind: "base" },
    });
    const verified = verifyAtHomeTravelQuoteToken(token);
    expect(verified.valid).toBe(true);
    if (verified.valid) {
      expect(verified.payload.providerId).toBe("prov-1");
      expect(verified.payload.travelFee).toBe(55);
      expect(verified.payload.bufferMinutes).toBe(30);
      expect(addressMatchesQuoteToken(address, verified.payload)).toBe(true);
      expect(addressMatchesQuoteToken({ ...address, line1: "Other" }, verified.payload)).toBe(
        false,
      );
    }
    expect(payload.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });
});