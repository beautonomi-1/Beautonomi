import type { SupabaseClient } from "@supabase/supabase-js";
import { comparePlatformZonePrecedence } from "@/lib/travel/zone-precedence";
import type { MatchedZoneWithSelection } from "@/lib/travel/matchPlatformZoneForHouseCall";

type PtZone = { zone_id: string; zone_name: string };

/**
 * Given PostGIS point-in-zone hits, pick the provider's active selection with
 * specific zones before the national seed (deterministic).
 */
export async function selectProviderZoneFromPostgisMatches(
  travelDb: SupabaseClient,
  providerId: string,
  ptZones: PtZone[],
): Promise<MatchedZoneWithSelection | null> {
  if (!ptZones.length) return null;

  const ordered = [...ptZones].sort((a, b) =>
    comparePlatformZonePrecedence(a.zone_id, b.zone_id),
  );

  const matchedZoneIds = ordered.map((z) => z.zone_id);

  const { data: selections } = await travelDb
    .from("provider_zone_selections")
    .select("*")
    .eq("provider_id", providerId)
    .eq("is_active", true)
    .in("platform_zone_id", matchedZoneIds);

  if (!selections?.length) return null;

  const selectionByZone = new Map(
    selections.map((row: Record<string, unknown>) => [String(row.platform_zone_id), row]),
  );

  const { data: zoneRows } = await travelDb
    .from("platform_zones")
    .select("*")
    .in("id", matchedZoneIds)
    .eq("is_active", true)
    .eq("status", "active");

  const zoneById = new Map((zoneRows ?? []).map((z: Record<string, unknown>) => [String(z.id), z]));

  for (const pt of ordered) {
    const selection = selectionByZone.get(pt.zone_id);
    const zoneRow = zoneById.get(pt.zone_id);
    if (selection && zoneRow) {
      return {
        ...(zoneRow as Record<string, unknown>),
        provider_selection: selection as MatchedZoneWithSelection["provider_selection"],
      };
    }
  }

  return null;
}