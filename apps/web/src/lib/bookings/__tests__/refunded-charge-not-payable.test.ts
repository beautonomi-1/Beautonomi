import { describe, expect, it } from "vitest";
import { isChargeOutstanding } from "../charge-outstanding";

describe("refunded extra charges", () => {
  it("never treats refunded or partially refunded charges as outstanding", () => {
    expect(isChargeOutstanding("refunded")).toBe(false);
    expect(isChargeOutstanding("partially_refunded")).toBe(false);
    expect(isChargeOutstanding("paid")).toBe(false);
    expect(isChargeOutstanding("pending")).toBe(true);
    expect(isChargeOutstanding("approved")).toBe(true);
  });
});
