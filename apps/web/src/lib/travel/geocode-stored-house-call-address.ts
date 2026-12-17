import { getMapboxService } from "@/lib/mapbox/mapbox";
import { HOUSE_CALL_CONFIG } from "@/lib/config/house-call-config";

export type StoredHouseCallAddress = {
  address_line1?: string | null;
  address_line2?: string | null;
  address_city?: string | null;
  address_state?: string | null;
  address_postal_code?: string | null;
  address_country?: string | null;
};

export type GeocodeStoredAddressResult =
  | { ok: true; latitude: number; longitude: number }
  | { ok: false; errorCode: "VALIDATION_ERROR" | "ADDRESS_NOT_FOUND" | "SERVICE_UNAVAILABLE"; reason: string; status: number };

export function storedHouseCallAddressText(address: StoredHouseCallAddress | null | undefined): string {
  if (!address) return "";
  return [
    address.address_line1,
    address.address_line2,
    address.address_city,
    address.address_state,
    address.address_postal_code,
    address.address_country,
  ]
    .map((part) => (typeof part === "string" ? part.trim() : ""))
    .filter(Boolean)
    .join(", ");
}

/** Coordinates for an address saved without them, using the same lookup as `/api/location/validate`. */
export async function geocodeStoredHouseCallAddress(
  address: StoredHouseCallAddress | null | undefined,
): Promise<GeocodeStoredAddressResult> {
  const text = storedHouseCallAddressText(address);
  if (!address?.address_line1?.trim() || !text) {
    return {
      ok: false,
      errorCode: "VALIDATION_ERROR",
      reason: "This house call has no service address.",
      status: 400,
    };
  }
  try {
    const mapbox = await getMapboxService();
    const results = await mapbox.geocode(text, {
      limit: 1,
      country: HOUSE_CALL_CONFIG.DEFAULT_COUNTRY_CODE,
    });
    const center = results?.[0]?.center;
    const longitude = Number(center?.[0]);
    const latitude = Number(center?.[1]);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      return {
        ok: false,
        errorCode: "ADDRESS_NOT_FOUND",
        reason: "Could not find this address. Ask the client to check the service address.",
        status: 400,
      };
    }
    return { ok: true, latitude, longitude };
  } catch (error) {
    console.error("[geocodeStoredHouseCallAddress] geocode failed:", error);
    return {
      ok: false,
      errorCode: "SERVICE_UNAVAILABLE",
      reason: "Address validation is temporarily unavailable. Please try again.",
      status: 503,
    };
  }
}
