/**
 * Parse latitude/longitude query params without treating missing values as 0,0.
 */
export function parseCoordinateParams(
  latRaw: string | null,
  lngRaw: string | null,
): { latitude: number; longitude: number } | null {
  if (!latRaw?.trim() || !lngRaw?.trim()) return null;
  const latitude = Number(latRaw);
  const longitude = Number(lngRaw);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null;
  if (latitude === 0 && longitude === 0) return null;
  return { latitude, longitude };
}