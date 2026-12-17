import { describe, expect, it } from "vitest";
import {
  resolveMaxDistanceWhenFilterOn,
  resolveMaxRadiusKmForFeeEngine,
} from "@/lib/travel/resolve-max-radius-for-fee-engine";
import { HOUSE_CALL_CONFIG } from "@/lib/config/house-call-config";

describe("resolveMaxRadiusKmForFeeEngine", () => {
  it("returns undefined when distance filter is off", () => {
    expect(resolveMaxRadiusKmForFeeEngine({ is_distance_filter_enabled: false })).toBeUndefined();
    expect(
      resolveMaxRadiusKmForFeeEngine({
        is_distance_filter_enabled: false,
        max_service_distance_km: 25,
      }),
    ).toBeUndefined();
  });

  it("returns explicit or default when filter is on", () => {
    expect(
      resolveMaxRadiusKmForFeeEngine({ is_distance_filter_enabled: true, max_service_distance_km: 40 }),
    ).toBe(40);
    expect(resolveMaxRadiusKmForFeeEngine({ is_distance_filter_enabled: true })).toBe(
      HOUSE_CALL_CONFIG.DEFAULT_MAX_SERVICE_DISTANCE_KM,
    );
  });

  it("resolveMaxDistanceWhenFilterOn uses default when unset", () => {
    expect(resolveMaxDistanceWhenFilterOn({})).toBe(
      HOUSE_CALL_CONFIG.DEFAULT_MAX_SERVICE_DISTANCE_KM,
    );
  });
});