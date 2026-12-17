import { describe, expect, it } from "vitest";
import {
  convertFromSmallestUnit,
  convertToSmallestUnit,
  paystackUsesXofWireScale,
} from "@/lib/payments/paystack";

describe("Paystack wire amounts", () => {
  it("keeps ZAR on standard cent subunits", () => {
    expect(convertToSmallestUnit(10.5, "ZAR")).toBe(1050);
    expect(convertFromSmallestUnit(1050, "ZAR")).toBe(10.5);
  });

  it("scales XOF major units by 100 on the wire", () => {
    expect(paystackUsesXofWireScale("XOF")).toBe(true);
    expect(convertToSmallestUnit(151, "XOF")).toBe(15100);
    expect(convertFromSmallestUnit(15100, "XOF")).toBe(151);
  });

  it("rounds fractional XOF major before multiplying for Paystack", () => {
    expect(convertToSmallestUnit(150.6, "XOF")).toBe(15100);
    expect(convertFromSmallestUnit(15100, "XOF")).toBe(151);
  });
});