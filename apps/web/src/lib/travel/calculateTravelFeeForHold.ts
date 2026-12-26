/**
 * Compute travel fee and distance for a hold (at-home booking).
 * Delegates to quoteAtHomeTravel (authoritative server quote).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { roundCurrency } from "@beautonomi/utils";
import { HOUSE_CALL_CONFIG } from "@/lib/config/house-call-config";
import { quoteAtHomeTravel } from "@/lib/travel/quote-at-home-travel";

/** House-call fee in the salon currency. A missing code stays on the two-decimal default. */
export function roundQuotedTravelFee(amount: number, currency?: string | null): number {
  const code = String(currency ?? "").trim().toUpperCase();
  return roundCurrency(Math.max(0, Number(amount) || 0), /^[A-Z]{3}$/.test(code) ? code : undefined);
}

export interface HoldAddressInput {
  latitude: number;
  longitude: number;
  line1?: string;
  city?: string;
  country?: string;
  postal_code?: string;
}

export interface TravelFeeForHoldResult {
  travelFee: number;
  distanceKm: number;
  withinServiceArea: boolean;
  bufferMinutes?: number;
  travelTimeMinutes?: number;
  zoneId?: string | null;
  errorCode?: string;
}

export async function calculateTravelFeeForHold(
  supabase: SupabaseClient,
  providerId: string,
  address: HoldAddressInput,
  options?: { serviceAreaOverride?: boolean },
): Promise<TravelFeeForHoldResult> {
  const quote = await quoteAtHomeTravel(supabase, {
    providerId,
    serviceAddress: {
      line1: address.line1 || "",
      city: address.city || "",
      state: "",
      country: address.country || HOUSE_CALL_CONFIG.DEFAULT_COUNTRY_NAME,
      postalCode: address.postal_code || "",
      coordinates: { latitude: address.latitude, longitude: address.longitude },
    },
    serviceAreaOverride: options?.serviceAreaOverride === true,
  });

  return {
    travelFee: quote.travelFee,
    distanceKm: quote.distanceKm,
    withinServiceArea: quote.serviceable,
    bufferMinutes: quote.bufferMinutes,
    travelTimeMinutes: quote.travelTimeMinutes,
    zoneId: quote.zoneId,
    errorCode: quote.errorCode,
  };
}