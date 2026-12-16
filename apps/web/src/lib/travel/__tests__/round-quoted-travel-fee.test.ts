import { describe, expect, it } from "vitest";
import { roundQuotedTravelFee } from "../calculateTravelFeeForHold";

describe("roundQuotedTravelFee", () => {
  it("keeps a rand fee in cents", () => {
    expect(roundQuotedTravelFee(10.005, "ZAR")).toBe(10.01);
  });

  it("stores a zero-decimal house-call fee as a whole unit", () => {
    expect(roundQuotedTravelFee(150.4, "XOF")).toBe(150);
  });
});
