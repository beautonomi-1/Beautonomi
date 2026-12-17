import { shouldInterpret } from "@beautonomi/utils";

describe("shouldInterpret", () => {
  it("returns false for short keyword-only queries", () => {
    expect(shouldInterpret("nails")).toBe(false);
  });

  it("returns true for multi-signal natural language", () => {
    expect(shouldInterpret("nails in Pinelands under R150")).toBe(true);
  });
});