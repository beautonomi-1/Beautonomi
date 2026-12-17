import { geocodeProviderLocation } from "@/lib/mapbox/geocodeProviderLocation";
import { getSupabaseAdmin } from "@/lib/supabase/admin";

const FAILURE_CACHE_MS = 10 * 60 * 1000;
const geocodeFailureUntil = new Map<string, number>();

export type ProviderLocationCoordRow = {
  id: string;
  latitude?: number | null;
  longitude?: number | null;
  address_line1?: string | null;
  city?: string | null;
  country?: string | null;
  address_lat?: number | null;
  address_lng?: number | null;
};

function hasCoords(row: ProviderLocationCoordRow): boolean {
  const lat = row.latitude ?? row.address_lat;
  const lng = row.longitude ?? row.address_lng;
  return lat != null && lng != null && Number.isFinite(lat) && Number.isFinite(lng);
}

function canGeocode(row: ProviderLocationCoordRow): boolean {
  const line1 = row.address_line1?.trim();
  const city = row.city?.trim();
  const country = row.country?.trim();
  return Boolean(line1 && city && country);
}

function failureCached(locationId: string): boolean {
  const until = geocodeFailureUntil.get(locationId);
  if (until == null) return false;
  if (Date.now() >= until) {
    geocodeFailureUntil.delete(locationId);
    return false;
  }
  return true;
}

function rememberFailure(locationId: string): void {
  geocodeFailureUntil.set(locationId, Date.now() + FAILURE_CACHE_MS);
}

/**
 * Best-effort: geocode provider locations missing coordinates and persist via
 * geocodeProviderLocation. Never throws; returns rows with coords updated in-place.
 */
export async function ensureProviderLocationCoords<T extends ProviderLocationCoordRow>(
  rows: T[],
): Promise<T[]> {
  if (!rows.length) return rows;

  const result = rows.map((r) => ({ ...r }));
  if (result.some(hasCoords)) {
    return result;
  }

  let supabase;
  try {
    supabase = getSupabaseAdmin();
  } catch {
    return result;
  }

  for (const row of result) {
    if (hasCoords(row) || !canGeocode(row) || failureCached(row.id)) continue;
    try {
      const geo = await geocodeProviderLocation(supabase, row.id);
      if (geo.ok && geo.latitude != null && geo.longitude != null) {
        row.latitude = geo.latitude;
        row.longitude = geo.longitude;
      } else {
        rememberFailure(row.id);
      }
    } catch {
      rememberFailure(row.id);
    }
  }

  return result;
}

export function locationRowHasUsableCoords(row: ProviderLocationCoordRow): boolean {
  return hasCoords(row);
}

export function anyLocationHasUsableCoords(rows: ProviderLocationCoordRow[]): boolean {
  return rows.some(hasCoords);
}

/** Active location with map point or enough address text to geocode for travel origin. */
export function providerHasHouseCallSetupLocation(
  rows: Array<ProviderLocationCoordRow & { is_active?: boolean | null }>,
): boolean {
  return rows
    .filter((r) => r.is_active !== false)
    .some((r) => hasCoords(r) || canGeocode(r));
}