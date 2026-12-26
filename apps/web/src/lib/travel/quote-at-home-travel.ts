import type { SupabaseClient } from "@supabase/supabase-js";
import { subtractMoney } from "@beautonomi/utils";
import { HOUSE_CALL_CONFIG } from "@/lib/config/house-call-config";
import { getMapboxService } from "@/lib/mapbox/mapbox";
import { haversineDistanceKm } from "@/lib/geo/distance";
import type { TravelDistanceService } from "@/lib/travel/resolve-travel-origin";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { isProviderPubliclyVisible } from "@/lib/providers/public-provider-visibility";
import { computeTravelFee } from "@/lib/travel/travelFeeEngine";
import { buildAtHomeTravelFeeRules } from "@/lib/travel/buildAtHomeTravelFeeRules";
import { matchPlatformZoneForHouseCall } from "@/lib/travel/matchPlatformZoneForHouseCall";
import { roundQuotedTravelFee } from "@/lib/travel/calculateTravelFeeForHold";
import { resolveProviderMoneyLocale } from "@/lib/invoices/provider-money-locale";
import {
  resolveMaxDistanceWhenFilterOn,
  resolveMaxRadiusKmForFeeEngine,
} from "@/lib/travel/resolve-max-radius-for-fee-engine";
import { resolveTravelOrigin } from "@/lib/travel/resolve-travel-origin";
import {
  ensureProviderLocationCoords,
  anyLocationHasUsableCoords,
} from "@/lib/travel/ensure-provider-location-coords";
import { resolveTravelBufferMinutes } from "@/lib/travel/resolve-travel-buffer-minutes";
import { selectProviderZoneFromPostgisMatches } from "@/lib/travel/select-postgis-platform-zone";

export type AtHomeTravelQuoteErrorCode =
  | "OUTSIDE_SERVICE_AREA"
  | "DISTANCE_LIMIT"
  | "SERVICE_UNAVAILABLE"
  | "PROVIDER_LOCATION_NOT_FOUND"
  | "MOBILE_SERVICES_DISABLED"
  | "PROVIDER_NOT_FOUND";

export type AtHomeNormalizedAddress = {
  line1: string;
  city: string;
  state: string;
  country: string;
  postalCode: string;
  coordinates: { latitude: number; longitude: number };
  fullAddress?: string;
};

export type AtHomeTravelQuoteInput = {
  providerId: string;
  serviceAddress: AtHomeNormalizedAddress;
  /** Provider-only: allow booking outside configured zones (fee still computed). */
  serviceAreaOverride?: boolean;
};

export type AtHomeTravelQuoteResult = {
  serviceable: boolean;
  errorCode?: AtHomeTravelQuoteErrorCode;
  reason?: string;
  travelFee: number;
  distanceKm: number;
  travelTimeMinutes: number;
  bufferMinutes: number;
  zoneId: string | null;
  zoneName: string | null;
  currency: string;
  breakdown: Array<{ label: string; amount: number }>;
  origin: {
    locationId: string;
    latitude: number;
    longitude: number;
    originKind: "base" | "salon";
  } | null;
  normalizedAddress: AtHomeNormalizedAddress;
  usedHaversineDistanceFallback: boolean;
};

function adminClient(preferred: SupabaseClient): SupabaseClient {
  try {
    return getSupabaseAdmin();
  } catch {
    return preferred;
  }
}

export async function quoteAtHomeTravel(
  supabase: SupabaseClient,
  input: AtHomeTravelQuoteInput,
): Promise<AtHomeTravelQuoteResult> {
  const { providerId, serviceAddress, serviceAreaOverride } = input;
  const clientCoordinates = serviceAddress.coordinates;
  const travelDb = adminClient(supabase);

  const empty = (partial: Partial<AtHomeTravelQuoteResult>): AtHomeTravelQuoteResult => ({
    serviceable: false,
    travelFee: 0,
    distanceKm: 0,
    travelTimeMinutes: 0,
    bufferMinutes: resolveTravelBufferMinutes(),
    zoneId: null,
    zoneName: null,
    currency: HOUSE_CALL_CONFIG.DEFAULT_TRAVEL_FEE.CURRENCY,
    breakdown: [],
    origin: null,
    normalizedAddress: serviceAddress,
    usedHaversineDistanceFallback: false,
    ...partial,
  });

  const { data: provider } = await travelDb
    .from("providers")
    .select(
      "id, max_service_distance_km, is_distance_filter_enabled, offers_mobile_services, status, deleted_at",
    )
    .eq("id", providerId)
    .maybeSingle();

  if (!provider || !isProviderPubliclyVisible(provider)) {
    return empty({
      errorCode: "PROVIDER_NOT_FOUND",
      reason: "Provider not found",
    });
  }

  if (provider.offers_mobile_services === false) {
    return empty({
      errorCode: "MOBILE_SERVICES_DISABLED",
      reason: "This provider does not offer house call services.",
    });
  }

  // Coordinates are already on the quote. If Mapbox cannot start, keep quoting
  // with straight-line distance — the same fallback used when a route lookup fails.
  let mapbox: TravelDistanceService;
  try {
    mapbox = await getMapboxService();
  } catch {
    mapbox = {
      calculateDistance: (from, to) => haversineDistanceKm(from, to),
      calculateRoute: async () => {
        throw new Error("Mapbox is unavailable");
      },
    };
  }

  let providerLocations =
    (
      await travelDb
        .from("provider_locations")
        .select(
          "id, latitude, longitude, location_type, is_primary, address_line1, city, country",
        )
        .eq("provider_id", providerId)
        .eq("is_active", true)
    ).data ?? [];

  if (!anyLocationHasUsableCoords(providerLocations)) {
    providerLocations = (await ensureProviderLocationCoords(
      providerLocations,
    )) as typeof providerLocations;
  }

  const origin = await resolveTravelOrigin(mapbox, providerLocations, clientCoordinates);
  if (!origin) {
    return empty({
      errorCode: "PROVIDER_LOCATION_NOT_FOUND",
      reason: "House calls aren't set up for this provider yet.",
    });
  }

  const distanceKm = origin.drivingDistanceKm;
  const isDistanceFilterEnabled = provider.is_distance_filter_enabled === true;
  const maxDistanceWhenFilterOn = resolveMaxDistanceWhenFilterOn(provider);
  const maxRadiusKmForFeeEngine = resolveMaxRadiusKmForFeeEngine(provider);

  type ZoneRow = Record<string, unknown> & {
    id?: string;
    name?: string;
    travel_fee?: number | string | null;
    travel_time_minutes?: number | null;
    provider_selection?: {
      id: string;
      travel_fee?: number | string | null;
      travel_time_minutes?: number | null;
    } | null;
  };

  let matchedZone: ZoneRow | null = null;
  let anyZoneMatchedAddress = false;

  let ptZones: { zone_id: string; zone_name: string }[] = [];
  try {
    const { data } = await travelDb.rpc("check_point_in_platform_zones", {
      p_lng: clientCoordinates.longitude,
      p_lat: clientCoordinates.latitude,
    });
    ptZones = (data ?? []) as { zone_id: string; zone_name: string }[];
  } catch {
    // RPC optional
  }

  const { count: platformZoneCount } = await travelDb
    .from("platform_zones")
    .select("id", { count: "exact", head: true })
    .eq("is_active", true)
    .eq("status", "active");

  const hasPlatformZones = (platformZoneCount ?? 0) > 0;

  if (hasPlatformZones) {
    if (ptZones.length > 0) {
      anyZoneMatchedAddress = true;
      const postgisMatch = await selectProviderZoneFromPostgisMatches(travelDb, providerId, ptZones);
      if (postgisMatch) matchedZone = postgisMatch as ZoneRow;
    }
    if (!matchedZone) {
      const zoneMatch = await matchPlatformZoneForHouseCall(travelDb, mapbox, {
        providerId,
        serviceAddress: {
          city: serviceAddress.city,
          postalCode: serviceAddress.postalCode,
          coordinates: clientCoordinates,
        },
      });
      anyZoneMatchedAddress = zoneMatch.anyZoneMatchedAddress;
      if (zoneMatch.matchedZone) {
        matchedZone = zoneMatch.matchedZone as ZoneRow;
      }
    }

    if (!serviceAreaOverride) {
      if (!anyZoneMatchedAddress) {
        return empty({
          errorCode: "OUTSIDE_SERVICE_AREA",
          reason: `This address is outside our service coverage area (${distanceKm.toFixed(1)}km away).`,
          distanceKm: parseFloat(distanceKm.toFixed(2)),
          origin: {
            locationId: origin.locationId,
            latitude: origin.latitude,
            longitude: origin.longitude,
            originKind: origin.originKind,
          },
        });
      }
      if (!matchedZone) {
        return empty({
          errorCode: "OUTSIDE_SERVICE_AREA",
          reason: `This provider doesn't service ${serviceAddress.city || "this area"}.`,
          distanceKm: parseFloat(distanceKm.toFixed(2)),
          origin: {
            locationId: origin.locationId,
            latitude: origin.latitude,
            longitude: origin.longitude,
            originKind: origin.originKind,
          },
        });
      }
    }
  } else {
    const { data: serviceZones } = await travelDb
      .from("service_zones")
      .select("*")
      .eq("provider_id", providerId)
      .eq("is_active", true);

    if (serviceZones?.length) {
      for (const zone of serviceZones) {
        let isInZone = false;
        if (zone.zone_type === "postal_code" && serviceAddress.postalCode) {
          isInZone =
            zone.postal_codes?.some(
              (pc: string) => pc.replace(/\s/g, "") === serviceAddress.postalCode.replace(/\s/g, ""),
            ) || false;
        } else if (zone.zone_type === "city" && serviceAddress.city) {
          isInZone =
            zone.cities?.some(
              (c: string) => c.toLowerCase().trim() === serviceAddress.city.toLowerCase().trim(),
            ) || false;
        }
        if (isInZone) {
          matchedZone = zone;
          break;
        }
      }
      if (!matchedZone && !serviceAreaOverride) {
        return empty({
          errorCode: "OUTSIDE_SERVICE_AREA",
          reason: "Address is outside the provider's service zones.",
          distanceKm: parseFloat(distanceKm.toFixed(2)),
          origin: {
            locationId: origin.locationId,
            latitude: origin.latitude,
            longitude: origin.longitude,
            originKind: origin.originKind,
          },
        });
      }
    }
  }

  if (!serviceAreaOverride && isDistanceFilterEnabled && distanceKm > maxDistanceWhenFilterOn) {
    return empty({
      errorCode: "DISTANCE_LIMIT",
      reason: `This address is ${distanceKm.toFixed(1)}km away; maximum is ${maxDistanceWhenFilterOn}km.`,
      distanceKm: parseFloat(distanceKm.toFixed(2)),
      origin: {
        locationId: origin.locationId,
        latitude: origin.latitude,
        longitude: origin.longitude,
        originKind: origin.originKind,
      },
    });
  }

  const { data: travelFeeSettings } = await travelDb
    .from("provider_travel_fee_settings")
    .select("*")
    .eq("provider_id", providerId)
    .eq("enabled", true)
    .single();

  const { data: platformSettings } = await travelDb
    .from("platform_settings")
    .select("settings")
    .eq("is_active", true)
    .single();

  const platformTravelFees = platformSettings?.settings?.travel_fees || {
    default_rate_per_km: HOUSE_CALL_CONFIG.DEFAULT_TRAVEL_FEE.RATE_PER_KM,
    default_minimum_fee: HOUSE_CALL_CONFIG.DEFAULT_TRAVEL_FEE.MINIMUM_FEE,
    default_maximum_fee: HOUSE_CALL_CONFIG.DEFAULT_TRAVEL_FEE.MAXIMUM_FEE,
    default_currency: HOUSE_CALL_CONFIG.DEFAULT_TRAVEL_FEE.CURRENCY,
  };

  const travelFeeRules = buildAtHomeTravelFeeRules(
    platformTravelFees as Record<string, unknown>,
    travelFeeSettings as Record<string, unknown> | null,
    maxRadiusKmForFeeEngine,
  );

  const baseLocation = { latitude: origin.latitude, longitude: origin.longitude };
  const travelFeeResult = computeTravelFee(baseLocation, serviceAddress, travelFeeRules, {
    overrideDistanceKm: distanceKm,
    ignoreServiceArea: serviceAreaOverride === true,
  });

  if (!serviceAreaOverride && !travelFeeResult.withinServiceArea) {
    const outsideReason = travelFeeResult.outsideReason || "Address is outside service area";
    const isDistanceLimit =
      /max service radius/i.test(outsideReason) ||
      (isDistanceFilterEnabled && distanceKm > maxDistanceWhenFilterOn);
    return empty({
      errorCode: isDistanceLimit ? "DISTANCE_LIMIT" : "OUTSIDE_SERVICE_AREA",
      reason: outsideReason,
      distanceKm: travelFeeResult.distanceKm ?? parseFloat(distanceKm.toFixed(2)),
      origin: {
        locationId: origin.locationId,
        latitude: origin.latitude,
        longitude: origin.longitude,
        originKind: origin.originKind,
      },
    });
  }

  let finalTravelFee = travelFeeResult.fee;
  let finalZoneId = (matchedZone?.id as string) || travelFeeResult.zoneName || null;
  let finalZoneName = (matchedZone?.name as string) || null;

  if (matchedZone?.provider_selection?.travel_fee != null) {
    finalTravelFee = parseFloat(matchedZone.provider_selection.travel_fee.toString());
    finalZoneId = matchedZone.provider_selection.id;
    finalZoneName = (matchedZone.name as string) ?? finalZoneName;
  } else if (matchedZone?.provider_selection) {
    finalZoneId = matchedZone.provider_selection.id;
    finalZoneName = (matchedZone.name as string) ?? finalZoneName;
  } else if (matchedZone?.travel_fee != null) {
    finalTravelFee = parseFloat(String(matchedZone.travel_fee));
  }

  const travelTimeMinutes =
    matchedZone?.provider_selection?.travel_time_minutes ??
    matchedZone?.travel_time_minutes ??
    travelFeeResult.travelTimeMinutes ??
    Math.ceil(origin.drivingDurationMinutes);

  const { currency } = await resolveProviderMoneyLocale(supabase, providerId);
  finalTravelFee = roundQuotedTravelFee(finalTravelFee, currency);
  const roundedDistance = parseFloat(
    (travelFeeResult.distanceKm ?? distanceKm).toFixed(2),
  );
  const bufferMinutes = resolveTravelBufferMinutes(travelTimeMinutes);

  const breakdown =
    matchedZone?.provider_selection || matchedZone
      ? [{ label: `${finalZoneName ?? "Zone"} fee`, amount: finalTravelFee }]
      : travelFeeResult.breakdown?.length
        ? travelFeeResult.breakdown
        : [
            {
              label: "Base travel fee",
              amount: roundQuotedTravelFee(travelFeeRules.minimumFee ?? 0, currency),
            },
            ...(roundedDistance > 0
              ? [
                  {
                    label: `Distance fee (${roundedDistance.toFixed(1)}km)`,
                    amount: subtractMoney(
                      finalTravelFee,
                      roundQuotedTravelFee(travelFeeRules.minimumFee ?? 0, currency),
                      currency,
                    ),
                  },
                ]
              : []),
          ];

  return {
    serviceable: true,
    travelFee: finalTravelFee,
    distanceKm: roundedDistance,
    travelTimeMinutes: Math.ceil(travelTimeMinutes),
    bufferMinutes,
    zoneId: finalZoneId,
    zoneName: finalZoneName,
    currency,
    breakdown,
    origin: {
      locationId: origin.locationId,
      latitude: origin.latitude,
      longitude: origin.longitude,
      originKind: origin.originKind,
    },
    normalizedAddress: serviceAddress,
    usedHaversineDistanceFallback: origin.usedHaversineFallback,
  };
}