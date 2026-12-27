import { describe, expect, it } from "vitest";
import { parseCoordinateParams } from "./parse-coordinate-params";

describe("parseCoordinateParams", () => {
  it("rejects missing, blank, invalid, and 0,0", () => {
    expect(parseCoordinateParams(null, null)).toBeNull();
    expect(parseCoordinateParams("", "18.4")).toBeNull();
    expect(parseCoordinateParams("bad", "18.4")).toBeNull();
    expect(parseCoordinateParams("0", "0")).toBeNull();
    expect(parseCoordinateParams("91", "0")).toBeNull();
    expect(parseCoordinateParams("0", "181")).toBeNull();
  });

  it("accepts valid coordinates", () => {
    expect(parseCoordinateParams("-26.2", "28.0")).toEqual({ latitude: -26.2, longitude: 28 });
  });
});