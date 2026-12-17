import { describe, expect, it } from "vitest";
import { shouldInterpret } from "../should-interpret";

describe("shouldInterpret", () => {
  it("returns false for single-word queries", () => {
    expect(shouldInterpret("nails")).toBe(false);
    expect(shouldInterpret("Lerato Studio")).toBe(false);
  });

  it("returns true for constrained sentences", () => {
    expect(shouldInterpret("nails in Pinelands under R150")).toBe(true);
    expect(shouldInterpret("braids near me tomorrow morning")).toBe(true);
  });

  it("returns false for two-word service only", () => {
    expect(shouldInterpret("gel nails")).toBe(false);
  });
});