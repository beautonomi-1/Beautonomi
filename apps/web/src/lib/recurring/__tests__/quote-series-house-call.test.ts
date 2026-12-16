import { describe, expect, it } from "vitest";
import { pricingWithServerTravelFee } from "../quote-series-house-call";

describe("pricingWithServerTravelFee", () => {
  it("adds the quoted fee when the saved total did not include one", () => {
    expect(pricingWithServerTravelFee({ total_amount: 300, travel_fee: 0 }, 80)).toEqual({
      total_amount: 380,
      travel_fee: 80,
    });
  });

  it("replaces a client fee that was already inside the total", () => {
    expect(pricingWithServerTravelFee({ total_amount: 420, travel_fee: 120 }, 80)).toEqual({
      total_amount: 380,
      travel_fee: 80,
    });
  });

  it("stores the quote when no total was sent", () => {
    expect(pricingWithServerTravelFee(undefined, 45)).toEqual({ travel_fee: 45 });
  });
});
