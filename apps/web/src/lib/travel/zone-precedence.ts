import { NATIONAL_ZA_ZONE_ID } from "@/lib/travel/matchPlatformZoneForHouseCall";

export function isNationalZaSeedZone(zoneId: string | null | undefined): boolean {
  return zoneId === NATIONAL_ZA_ZONE_ID;
}

/** Specific zones before the national ZA seed (deterministic tie-break: zone id ascending). */
export function comparePlatformZonePrecedence(
  aId: string,
  bId: string,
  aCountry?: string | null,
  aZoneType?: string | null,
  bCountry?: string | null,
  bZoneType?: string | null,
): number {
  const aIsNational =
    aId === NATIONAL_ZA_ZONE_ID || (aCountry === "ZA" && aZoneType === "radius");
  const bIsNational =
    bId === NATIONAL_ZA_ZONE_ID || (bCountry === "ZA" && bZoneType === "radius");
  if (aIsNational && !bIsNational) return 1;
  if (!aIsNational && bIsNational) return -1;
  return aId.localeCompare(bId);
}