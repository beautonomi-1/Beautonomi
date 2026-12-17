import type { SupabaseClient } from "@supabase/supabase-js";
import { calculateTravelFeeForHold } from "@/lib/travel/calculateTravelFeeForHold";

type AddressLike = {
  latitude?: unknown;
  longitude?: unknown;
  line1?: unknown;
  city?: unknown;
  country?: unknown;
  postal_code?: unknown;
};

function finiteNumber(value: unknown): number {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? n : NaN;
}

/** Replace a client travel fee with the server quote and move a stored total by the same difference. */
export function pricingWithServerTravelFee(
  pricing: Record<string, unknown> | null | undefined,
  serverFee: number,
): Record<string, unknown> {
  const next = { ...(pricing ?? {}) };
  const clientFee = Math.max(0, finiteNumber(next.travel_fee) || 0);
  const quoted = Math.max(0, finiteNumber(serverFee) || 0);
  const clientTotal = finiteNumber(next.total_amount);
  next.travel_fee = quoted;
  if (Number.isFinite(clientTotal)) {
    next.total_amount = Math.max(0, clientTotal + (quoted - clientFee));
  }
  return next;
}

export async function quoteHouseCallSeriesMetadata(params: {
  supabase: SupabaseClient;
  providerId: string;
  locationType: string | null | undefined;
  metadata?: Record<string, unknown> | null;
  address?: AddressLike | null;
}): Promise<
  | { ok: true; metadata: Record<string, unknown> }
  | { ok: false; status: number; code: string; message: string }
> {
  const metadata = { ...(params.metadata ?? {}) };
  if (params.locationType !== "at_home") {
    return { ok: true, metadata };
  }

  const address = (params.address ?? (metadata.address as AddressLike | undefined)) ?? null;
  const lat = finiteNumber(address?.latitude);
  const lng = finiteNumber(address?.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return {
      ok: false,
      status: 400,
      code: "VALIDATION_ERROR",
      message: "A house call needs a validated customer address.",
    };
  }

  const quote = await calculateTravelFeeForHold(params.supabase, params.providerId, {
    latitude: lat,
    longitude: lng,
    line1: typeof address?.line1 === "string" ? address.line1 : undefined,
    city: typeof address?.city === "string" ? address.city : undefined,
    country: typeof address?.country === "string" ? address.country : undefined,
    postal_code: typeof address?.postal_code === "string" ? address.postal_code : undefined,
  });
  if (!quote.withinServiceArea) {
    const unavailable = quote.errorCode === "SERVICE_UNAVAILABLE";
    return {
      ok: false,
      status: unavailable ? 503 : 400,
      code: quote.errorCode ?? "OUTSIDE_SERVICE_AREA",
      message: unavailable
        ? "Could not verify the travel fee. Please try again."
        : "This address is outside the provider's service area.",
    };
  }

  const pricing =
    metadata.pricing && typeof metadata.pricing === "object" && !Array.isArray(metadata.pricing)
      ? (metadata.pricing as Record<string, unknown>)
      : {};
  metadata.pricing = pricingWithServerTravelFee(pricing, quote.travelFee);
  if (params.address) metadata.address = params.address;
  return { ok: true, metadata };
}
