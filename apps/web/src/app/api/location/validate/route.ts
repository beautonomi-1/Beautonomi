import { NextRequest } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { isProviderPubliclyVisible } from "@/lib/providers/public-provider-visibility";
import {
  successResponse,
  handleApiError,
  errorResponse,
  requireRoleInApi,
  getProviderIdForUser,
} from "@/lib/supabase/api-helpers";
import { checkMapboxRateLimit } from "@/lib/rate-limit/mapbox";
import { getMapboxService } from "@/lib/mapbox/mapbox";
import { HOUSE_CALL_CONFIG } from "@/lib/config/house-call-config";
import { z } from "zod";
import { quoteAtHomeTravel } from "@/lib/travel/quote-at-home-travel";
import {
  hasTravelQuoteSigningSecret,
  mintAtHomeTravelQuoteToken,
} from "@/lib/travel/at-home-travel-quote-token";
import { requirePublicTenant } from "@/lib/tenant/require-public-tenant";

const validateSchema = z.object({
  address: z.string().min(1, "Address is required"),
  provider_id: z.string().uuid().optional(),
  provider_slug: z.string().optional(),
  latitude: z.number().finite().optional(),
  longitude: z.number().finite().optional(),
});

/**
 * POST /api/location/validate
 * 
 * Validates an address and calculates travel fee
 * 
 * Steps:
 * 1. Geocode the address using Mapbox
 * 2. Get provider's primary location
 * 3. Get provider's travel fee and distance settings
 * 4. Calculate distance from provider to address
 * 5. Check if within service area
 * 6. Calculate travel fee based on distance/zone
 */
export async function POST(request: NextRequest) {
  try {
    // F3-11: Mapbox is paid — require a signed-in user, then rate-limit.
    const { user } = await requireRoleInApi(
      ["customer", "provider_owner", "provider_staff", "superadmin"],
      request,
    );
    const rateLimitResponse = await checkMapboxRateLimit(request, user.id);
    if (rateLimitResponse) return rateLimitResponse;

    const tenantRes = await requirePublicTenant(request);
    if (tenantRes instanceof Response) return tenantRes;
    const { tenantId } = tenantRes;

    const body = validateSchema.parse(await request.json());
    // Public booking (guests included) must use the admin client — anon/session
    // RLS hides many active providers the same way `/api/public/providers/[slug]`
    // used to 404 before it switched to admin + isProviderPubliclyVisible.
    const supabase = getSupabaseAdmin();

    // Get provider ID from provider_id or provider_slug
    let providerId: string | null = null;
    
    if (body.provider_id) {
      const { data: providerById } = await supabase
        .from("providers")
        .select("id, status, deleted_at")
        .eq("id", body.provider_id)
        .eq("tenant_id", tenantId)
        .maybeSingle();
      if (!providerById || !isProviderPubliclyVisible(providerById)) {
        return errorResponse("Provider not found", "NOT_FOUND", 404);
      }
      providerId = providerById.id;
    } else if (body.provider_slug) {
      const { data: providerBySlug } = await supabase
        .from("providers")
        .select("id, status, deleted_at")
        .eq("slug", body.provider_slug)
        .eq("tenant_id", tenantId)
        .maybeSingle();
      
      if (!providerBySlug || !isProviderPubliclyVisible(providerBySlug)) {
        return errorResponse(
          "Provider not found",
          "NOT_FOUND",
          404
        );
      }
      providerId = providerBySlug.id;
    } else {
      return errorResponse(
        "provider_id or provider_slug is required",
        "VALIDATION_ERROR",
        400
      );
    }

    // Step 1: Resolve service coordinates (prefer explicit coordinates when provided).
    let geocodeResult;
    try {
      const mapbox = await getMapboxService();
      if (typeof body.latitude === "number" && typeof body.longitude === "number") {
        geocodeResult = await mapbox.reverseGeocode({
          latitude: body.latitude,
          longitude: body.longitude,
        });
      }
      if (!geocodeResult) {
        const results = await mapbox.geocode(body.address, {
          limit: 1,
          country: HOUSE_CALL_CONFIG.DEFAULT_COUNTRY_CODE,
        });
        if (!results || results.length === 0) {
          return errorResponse(
            "Could not find this address. Please enter a valid address.",
            "ADDRESS_NOT_FOUND",
            400
          );
        }
        geocodeResult = results[0];
      }
    } catch (mapboxError: unknown) {
      const msg = mapboxError instanceof Error ? mapboxError.message : String(mapboxError);
      if (typeof body.latitude === "number" && typeof body.longitude === "number") {
        console.warn("Mapbox lookup failed; using the coordinates already supplied for this address", msg);
        geocodeResult = {
          center: [body.longitude, body.latitude],
          place_name: body.address,
          context: [],
        };
      } else {
        return errorResponse(
          "Address validation is temporarily unavailable. Please try again.",
          "SERVICE_UNAVAILABLE",
          503
        );
      }
    }

    const clientCoordinates = {
      latitude: geocodeResult.center[1],
      longitude: geocodeResult.center[0],
    };

    // Build service address early (needed for zone checking and for clients to save)
    const serviceAddress = {
      line1: geocodeResult.place_name.split(",")[0] || body.address,
      city: geocodeResult.context?.find((c: { id: string; text?: string }) => c.id.startsWith("place."))?.text ?? "",
      state: geocodeResult.context?.find((c: { id: string; text?: string }) => c.id.startsWith("region."))?.text ?? "",
      country: geocodeResult.context?.find((c: { id: string; text?: string }) => c.id.startsWith("country."))?.text ?? HOUSE_CALL_CONFIG.DEFAULT_COUNTRY_NAME,
      postalCode: geocodeResult.context?.find((c: { id: string; text?: string }) => c.id.startsWith("postcode."))?.text ?? "",
      coordinates: clientCoordinates,
    };

    const quote = await quoteAtHomeTravel(supabase, {
      providerId,
      serviceAddress: {
        ...serviceAddress,
        fullAddress: geocodeResult.place_name,
      },
    });

    if (quote.errorCode === "SERVICE_UNAVAILABLE") {
      return errorResponse(quote.reason ?? "Service unavailable", "SERVICE_UNAVAILABLE", 503);
    }
    if (quote.errorCode === "PROVIDER_NOT_FOUND" || quote.errorCode === "PROVIDER_LOCATION_NOT_FOUND") {
      return errorResponse(
        quote.reason ?? "Provider not found",
        quote.errorCode === "PROVIDER_LOCATION_NOT_FOUND"
          ? "PROVIDER_LOCATION_NOT_FOUND"
          : "NOT_FOUND",
        404,
      );
    }
    if (quote.errorCode === "MOBILE_SERVICES_DISABLED") {
      return successResponse({
        valid: false,
        travelFee: 0,
        zoneId: null,
        distanceKm: 0,
        reason:
          "This provider does not offer house call services. Please book at their salon location instead.",
      });
    }
    if (!quote.serviceable) {
      const overridable =
        quote.errorCode === "OUTSIDE_SERVICE_AREA" || quote.errorCode === "DISTANCE_LIMIT";
      let overrideQuote: {
        travelFee: number;
        distanceKm: number;
        travelBufferMinutes: number;
      } | undefined;
      if (overridable && providerId) {
        const callerProviderId = await getProviderIdForUser(user.id, supabase);
        if (callerProviderId && callerProviderId === providerId) {
          const oq = await quoteAtHomeTravel(supabase, {
            providerId,
            serviceAddress: {
              ...serviceAddress,
              fullAddress: geocodeResult.place_name,
            },
            serviceAreaOverride: true,
          });
          if (oq.serviceable) {
            overrideQuote = {
              travelFee: oq.travelFee,
              distanceKm: oq.distanceKm,
              travelBufferMinutes: oq.bufferMinutes,
            };
          }
        }
      }
      return successResponse({
        valid: false,
        travelFee: 0,
        zoneId: null,
        distanceKm: quote.distanceKm,
        reason: quote.reason,
        errorCode: quote.errorCode,
        overrideQuote,
        settingsRoute:
          quote.errorCode === "DISTANCE_LIMIT"
            ? "/(app)/(tabs)/more/settings/distance-settings"
            : quote.errorCode === "OUTSIDE_SERVICE_AREA"
              ? "/(app)/(tabs)/more/settings/service-zones"
              : "/(app)/(tabs)/more/settings/travel-fees",
      });
    }

    const quoteToken = hasTravelQuoteSigningSecret()
      ? mintAtHomeTravelQuoteToken(providerId, quote.normalizedAddress, quote)
      : null;

    return successResponse({
      valid: true,
      travelFee: quote.travelFee,
      zoneId: quote.zoneId,
      zoneName: quote.zoneName,
      distanceKm: quote.distanceKm,
      travelTimeMinutes: quote.travelTimeMinutes,
      travelBufferMinutes: quote.bufferMinutes,
      coordinates: clientCoordinates,
      address: {
        line1: serviceAddress.line1,
        city: serviceAddress.city,
        state: serviceAddress.state,
        country: serviceAddress.country,
        postalCode: serviceAddress.postalCode,
        fullAddress: geocodeResult.place_name,
      },
      breakdown: quote.breakdown,
      origin: quote.origin,
      quoteToken: quoteToken?.token ?? null,
      quoteExpiresAt: quoteToken?.expiresAt ?? null,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return errorResponse(
        error.issues.map((e: { message: string }) => e.message).join(", "),
        "VALIDATION_ERROR",
        400
      );
    }
    return handleApiError(error, "Failed to validate address");
  }
}
