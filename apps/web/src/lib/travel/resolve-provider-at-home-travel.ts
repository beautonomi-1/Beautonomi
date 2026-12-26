import type { SupabaseClient } from "@supabase/supabase-js";
import { quoteAtHomeTravel, type AtHomeTravelQuoteResult } from "@/lib/travel/quote-at-home-travel";

export type ProviderAtHomeAddressInput = {
  line1?: string;
  city?: string;
  state?: string;
  country?: string;
  postal_code?: string;
  latitude?: number | null;
  longitude?: number | null;
};

const OVERRIDABLE_RANGE_CODES = new Set(["OUTSIDE_SERVICE_AREA", "DISTANCE_LIMIT"]);

export async function resolveProviderAtHomeTravel(
  supabase: SupabaseClient,
  providerId: string,
  address: ProviderAtHomeAddressInput,
  options?: { serviceAreaOverride?: boolean; overrideReason?: string | null },
): Promise<
  | { ok: true; quote: AtHomeTravelQuoteResult; overrideApplied: boolean }
  | { ok: false; errorCode: string; reason: string }
> {
  const lat = address.latitude;
  const lng = address.longitude;
  if (lat == null || lng == null || !Number.isFinite(lat) || !Number.isFinite(lng)) {
    return { ok: false, errorCode: "VALIDATION_ERROR", reason: "Address coordinates are required." };
  }

  const serviceAddress = {
    line1: address.line1 ?? "",
    city: address.city ?? "",
    state: address.state ?? "",
    country: address.country ?? "",
    postalCode: address.postal_code ?? "",
    coordinates: { latitude: lat, longitude: lng },
  };

  const normal = await quoteAtHomeTravel(supabase, { providerId, serviceAddress });
  if (normal.serviceable) {
    return { ok: true, quote: normal, overrideApplied: false };
  }

  const errorCode = normal.errorCode ?? "OUTSIDE_SERVICE_AREA";
  const failed = {
    ok: false as const,
    errorCode,
    reason: normal.reason ?? "Address is outside service area",
  };
  if (!options?.serviceAreaOverride || !OVERRIDABLE_RANGE_CODES.has(errorCode)) {
    return failed;
  }

  const overrideQuote = await quoteAtHomeTravel(supabase, {
    providerId,
    serviceAddress,
    serviceAreaOverride: true,
  });
  if (!overrideQuote.serviceable) {
    return {
      ok: false,
      errorCode: overrideQuote.errorCode ?? errorCode,
      reason: overrideQuote.reason ?? failed.reason,
    };
  }

  return { ok: true, quote: overrideQuote, overrideApplied: true };
}