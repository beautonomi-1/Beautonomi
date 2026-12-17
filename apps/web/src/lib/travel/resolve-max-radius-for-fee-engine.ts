import { HOUSE_CALL_CONFIG } from "@/lib/config/house-call-config";

type ProviderDistanceFields = {
  max_service_distance_km?: unknown;
  is_distance_filter_enabled?: boolean | null;
};

/**
 * Hard cap for the travel fee engine: only when the provider enabled the distance
 * filter (or set an explicit km cap while filter is on). Matches /api/location/validate.
 */
export function resolveMaxRadiusKmForFeeEngine(provider: ProviderDistanceFields | null | undefined): number | undefined {
  if (!provider?.is_distance_filter_enabled) {
    return undefined;
  }
  const raw = provider.max_service_distance_km;
  const explicit =
    raw != null && raw !== "" && Number.isFinite(Number(raw)) ? Number(raw) : null;
  return explicit ?? HOUSE_CALL_CONFIG.DEFAULT_MAX_SERVICE_DISTANCE_KM;
}

export function resolveMaxDistanceWhenFilterOn(provider: ProviderDistanceFields | null | undefined): number {
  const raw = provider?.max_service_distance_km;
  const explicit =
    raw != null && raw !== "" && Number.isFinite(Number(raw)) ? Number(raw) : null;
  return explicit ?? HOUSE_CALL_CONFIG.DEFAULT_MAX_SERVICE_DISTANCE_KM;
}