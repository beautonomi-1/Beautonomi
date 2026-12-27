/**
 * POST /api/public/providers/[slug]/travel-quote
 *
 * Guest-capable authoritative at-home travel quote (rate-limited Mapbox usage).
 */
import { NextRequest } from "next/server";
import { z } from "zod";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { getMapboxService } from "@/lib/mapbox/mapbox";
import { HOUSE_CALL_CONFIG } from "@/lib/config/house-call-config";
import { isProviderPubliclyVisible } from "@/lib/providers/public-provider-visibility";
import { successResponse, errorResponse, handleApiError } from "@/lib/supabase/api-helpers";
import { checkMapboxRateLimit } from "@/lib/rate-limit/mapbox";
import { quoteAtHomeTravel } from "@/lib/travel/quote-at-home-travel";
import {
  hasTravelQuoteSigningSecret,
  mintAtHomeTravelQuoteToken,
} from "@/lib/travel/at-home-travel-quote-token";
import { withNoStore } from "@/lib/http/no-store";
import { requirePublicTenant } from "@/lib/tenant/require-public-tenant";
import { optionalAuthInApi } from "@/lib/supabase/api-helpers";

const bodySchema = z.object({
  address: z.string().min(1).optional(),
  latitude: z.number().finite(),
  longitude: z.number().finite(),
  line1: z.string().optional(),
  city: z.string().optional(),
  state: z.string().optional(),
  country: z.string().optional(),
  postal_code: z.string().optional(),
});

export const POST = withNoStore(handlePost);

async function handlePost(
  request: NextRequest,
  { params }: { params: Promise<{ slug: string }> },
) {
  try {
    const { slug } = await params;

    const tenantRes = await requirePublicTenant(request);
    if (tenantRes instanceof Response) return tenantRes;
    const { tenantId } = tenantRes;

    const { user } = await optionalAuthInApi(
      ["customer", "provider_owner", "provider_staff", "superadmin"],
      request,
    );
    const rateLimitResponse = await checkMapboxRateLimit(request, user?.id);
    if (rateLimitResponse) return rateLimitResponse;

    const body = bodySchema.parse(await request.json());
    const supabase = getSupabaseAdmin();

    const { data: provider } = await supabase
      .from("providers")
      .select("id, status, deleted_at")
      .eq("slug", slug)
      .eq("tenant_id", tenantId)
      .maybeSingle();

    if (!provider || !isProviderPubliclyVisible(provider)) {
      return errorResponse("Provider not found", "NOT_FOUND", 404);
    }

    let line1 = body.line1 ?? body.address ?? "";
    let city = body.city ?? "";
    let state = body.state ?? "";
    let country = body.country ?? HOUSE_CALL_CONFIG.DEFAULT_COUNTRY_NAME;
    let postalCode = body.postal_code ?? "";

    try {
      const mapbox = await getMapboxService();
      const geocodeResult = await mapbox.reverseGeocode({
        latitude: body.latitude,
        longitude: body.longitude,
      });
      if (geocodeResult) {
        if (!line1) line1 = geocodeResult.place_name.split(",")[0] || line1;
        city =
          city ||
          (geocodeResult.context?.find((c: { id: string; text?: string }) => c.id.startsWith("place."))
            ?.text ??
            "");
        state =
          geocodeResult.context?.find((c: { id: string; text?: string }) => c.id.startsWith("region."))
            ?.text ?? state;
        postalCode =
          geocodeResult.context?.find((c: { id: string; text?: string }) => c.id.startsWith("postcode."))
            ?.text ?? postalCode;
      }
    } catch (mapboxError: unknown) {
      const msg = mapboxError instanceof Error ? mapboxError.message : String(mapboxError);
      if (msg?.includes("not configured") || msg?.includes("MAPBOX_ACCESS_TOKEN")) {
        return errorResponse(
          "Address validation is temporarily unavailable. Please try again.",
          "SERVICE_UNAVAILABLE",
          503,
        );
      }
    }

    const quote = await quoteAtHomeTravel(supabase, {
      providerId: provider.id,
      serviceAddress: {
        line1,
        city,
        state,
        country,
        postalCode,
        coordinates: { latitude: body.latitude, longitude: body.longitude },
      },
    });

    if (quote.errorCode === "SERVICE_UNAVAILABLE") {
      return errorResponse(quote.reason ?? "Service unavailable", "SERVICE_UNAVAILABLE", 503);
    }

    const quoteToken = hasTravelQuoteSigningSecret()
      ? mintAtHomeTravelQuoteToken(provider.id, quote.normalizedAddress, quote)
      : null;

    return successResponse({
      serviceable: quote.serviceable,
      errorCode: quote.errorCode,
      reason: quote.reason,
      travelFee: quote.travelFee,
      distanceKm: quote.distanceKm,
      travelTimeMinutes: quote.travelTimeMinutes,
      travelBufferMinutes: quote.bufferMinutes,
      zoneId: quote.zoneId,
      zoneName: quote.zoneName,
      breakdown: quote.breakdown,
      currency: quote.currency,
      origin: quote.origin,
      address: {
        line1,
        city,
        state,
        country,
        postalCode,
        coordinates: { latitude: body.latitude, longitude: body.longitude },
      },
      quoteToken: quoteToken?.token ?? null,
      quoteExpiresAt: quoteToken?.expiresAt ?? null,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return errorResponse(
        error.issues.map((e) => e.message).join(", "),
        "VALIDATION_ERROR",
        400,
      );
    }
    return handleApiError(error, "Failed to quote travel");
  }
}