import { describe, expect, it } from "vitest";
import { comparePlatformZonePrecedence, isNationalZaSeedZone } from "@/lib/travel/zone-precedence";
import { NATIONAL_ZA_ZONE_ID } from "@/lib/travel/matchPlatformZoneForHouseCall";

describe("zone precedence", () => {
  it("treats national seed id as national", () => {
    expect(isNationalZaSeedZone(NATIONAL_ZA_ZONE_ID)).toBe(true);
    expect(isNationalZaSeedZone("00000000-0000-4000-8000-000000000099")).toBe(false);
  });

  it("orders specific zones before national seed", () => {
    const specific = "11111111-1111-4111-8111-111111111111";
    expect(
      comparePlatformZonePrecedence(specific, NATIONAL_ZA_ZONE_ID, "ZA", "city", "ZA", "radius"),
    ).toBeLessThan(0);
    expect(
      comparePlatformZonePrecedence(NATIONAL_ZA_ZONE_ID, specific, "ZA", "radius", "ZA", "city"),
    ).toBeGreaterThan(0);
  });

  it("breaks ties by zone id", () => {
    const a = "aaaa0000-0000-4000-8000-000000000001";
    const b = "bbbb0000-0000-4000-8000-000000000001";
    expect(comparePlatformZonePrecedence(a, b)).toBeLessThan(0);
  });
});