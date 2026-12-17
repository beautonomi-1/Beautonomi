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

  const quote = await quoteAtHomeTravel(supabase, {
    providerId,
    serviceAddress: {
      line1: address.line1 ?? "",
      city: address.city ?? "",
      state: address.state ?? "",
      country: address.country ?? "",
      postalCode: address.postal_code ?? "",
      coordinates: { latitude: lat, longitude: lng },
    },
    serviceAreaOverride: options?.serviceAreaOverride === true,
  });

  if (!quote.serviceable && !options?.serviceAreaOverride) {
    return {
      ok: false,
      errorCode: quote.errorCode ?? "OUTSIDE_SERVICE_AREA",
      reason: quote.reason ?? "Address is outside service area",
    };
  }

  return {
    ok: true,
    quote,
    overrideApplied: Boolean(options?.serviceAreaOverride && !quote.serviceable),
  };
}