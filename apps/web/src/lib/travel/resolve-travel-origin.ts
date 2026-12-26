export type TravelDistanceService = {
  calculateDistance: (
    a: { latitude: number; longitude: number },
    b: { latitude: number; longitude: number },
  ) => number;
  calculateRoute: (
    waypoints: Array<{ latitude: number; longitude: number }>,
    options?: { profile?: "driving" | "walking" | "cycling"; steps?: boolean },
  ) => Promise<{ distance: number; duration: number }>;
};

export type TravelOriginKind = "base" | "salon";

export type ResolvedTravelOrigin = {
  locationId: string;
  latitude: number;
  longitude: number;
  originKind: TravelOriginKind;
  drivingDistanceKm: number;
  drivingDurationMinutes: number;
  usedHaversineFallback: boolean;
};

type LocRow = {
  id: string;
  latitude?: number | null;
  longitude?: number | null;
  location_type?: string | null;
  is_primary?: boolean | null;
};

function coordFromLoc(loc: LocRow): { latitude: number; longitude: number } | null {
  const lat = loc.latitude ?? (loc as { address_lat?: number }).address_lat;
  const lng = loc.longitude ?? (loc as { address_lng?: number }).address_lng;
  if (lat == null || lng == null || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    return null;
  }
  return { latitude: lat, longitude: lng };
}

/**
 * Prefer active base locations; salons apply only when no base exists.
 * Among candidates, the shortest Mapbox driving route wins (Haversine degraded).
 */
export async function resolveTravelOrigin(
  mapbox: TravelDistanceService,
  providerLocations: LocRow[],
  clientCoordinates: { latitude: number; longitude: number },
): Promise<ResolvedTravelOrigin | null> {
  const withCoords = providerLocations
    .map((loc) => {
      const c = coordFromLoc(loc);
      if (!c) return null;
      const kind: TravelOriginKind = loc.location_type === "base" ? "base" : "salon";
      return { loc, coords: c, kind };
    })
    .filter(Boolean) as { loc: LocRow; coords: { latitude: number; longitude: number }; kind: TravelOriginKind }[];

  if (!withCoords.length) return null;

  const bases = withCoords.filter((x) => x.kind === "base");
  const candidates = bases.length ? bases : withCoords;

  candidates.sort((a, b) => {
    const ap = a.loc.is_primary ? 1 : 0;
    const bp = b.loc.is_primary ? 1 : 0;
    if (bp !== ap) return bp - ap;
    return String(a.loc.id).localeCompare(String(b.loc.id));
  });

  let best: ResolvedTravelOrigin | null = null;

  for (const { loc, coords, kind } of candidates) {
    let drivingDistanceKm: number;
    let drivingDurationMinutes: number;
    let usedHaversineFallback = false;

    try {
      const route = await mapbox.calculateRoute(
        [
          { latitude: coords.latitude, longitude: coords.longitude },
          { latitude: clientCoordinates.latitude, longitude: clientCoordinates.longitude },
        ],
        { profile: "driving", steps: false },
      );
      drivingDistanceKm = route.distance / 1000;
      drivingDurationMinutes = route.duration / 60;
    } catch {
      drivingDistanceKm = mapbox.calculateDistance(coords, clientCoordinates);
      drivingDurationMinutes =
        (drivingDistanceKm / 1) * 2; // coarse fallback aligned with DEFAULT_MINUTES_PER_KM order-of-magnitude
      usedHaversineFallback = true;
    }

    const candidate: ResolvedTravelOrigin = {
      locationId: String(loc.id),
      latitude: coords.latitude,
      longitude: coords.longitude,
      originKind: kind,
      drivingDistanceKm,
      drivingDurationMinutes,
      usedHaversineFallback,
    };

    if (!best || candidate.drivingDistanceKm < best.drivingDistanceKm) {
      best = candidate;
    }
  }

  return best;
}