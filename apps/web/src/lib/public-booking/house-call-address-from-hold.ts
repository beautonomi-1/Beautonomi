export type HouseCallBookingAddress = {
  fullAddress: string;
  zoneId?: string;
  travelFee: number;
  distanceKm?: number;
  travelTimeMinutes?: number;
  coordinates: { lat: number; lng: number };
  structuredAddress: { line1: string; city: string; country: string; postalCode?: string };
};

type HoldForAddress = {
  location_type?: string | null;
  address_snapshot?: unknown;
  travel_fee?: number | null;
  travel_distance_km?: number | null;
  metadata?: unknown;
};

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function finite(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** A house-call address is ready for slots and checkout once it has coordinates, a street, and a quoted fee. */
export function houseCallAddressReady(
  address: { coordinates?: { lat: number; lng: number }; structuredAddress?: { line1?: string }; travelFee?: number } | null | undefined,
): boolean {
  return Boolean(
    address &&
      address.coordinates != null &&
      text(address.structuredAddress?.line1) &&
      typeof address.travelFee === "number",
  );
}

/** The quoted address on a house-call hold, in booking-state form. Null when the hold has no usable quote. */
export function houseCallAddressFromHold(hold: HoldForAddress | null | undefined): HouseCallBookingAddress | null {
  if (!hold || hold.location_type !== "at_home") return null;
  const snap = hold.address_snapshot;
  if (!snap || typeof snap !== "object" || Array.isArray(snap)) return null;
  const a = snap as Record<string, unknown>;
  const lat = finite(a.latitude ?? a.lat);
  const lng = finite(a.longitude ?? a.lng);
  const line1 = text(a.line1 ?? a.address_line1);
  const fee = finite(hold.travel_fee);
  if (lat == null || lng == null || !line1 || fee == null || fee < 0) return null;

  const meta =
    hold.metadata && typeof hold.metadata === "object" && !Array.isArray(hold.metadata)
      ? (hold.metadata as Record<string, unknown>)
      : {};
  const city = text(a.city ?? a.address_city);
  const country = text(a.country ?? a.address_country);
  const postalCode = text(a.postal_code ?? a.postalCode) || undefined;
  const distanceKm = finite(hold.travel_distance_km ?? meta.travel_distance_km);
  const travelTimeMinutes = finite(meta.travel_time_minutes);
  const zoneId = text(meta.travel_zone_id) || undefined;

  return {
    fullAddress: [line1, city, postalCode, country].filter(Boolean).join(", "),
    ...(zoneId ? { zoneId } : {}),
    travelFee: fee,
    ...(distanceKm != null ? { distanceKm } : {}),
    ...(travelTimeMinutes != null ? { travelTimeMinutes } : {}),
    coordinates: { lat, lng },
    structuredAddress: { line1, city, country, ...(postalCode ? { postalCode } : {}) },
  };
}
