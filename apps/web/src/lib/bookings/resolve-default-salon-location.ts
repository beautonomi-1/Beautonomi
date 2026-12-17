import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Primary active salon location for public booking holds / validateBooking fallback.
 */
export async function resolveDefaultSalonLocationId(
  supabase: SupabaseClient,
  providerId: string,
): Promise<string | null> {
  const { data } = await supabase
    .from("provider_locations")
    .select("id, is_primary, created_at")
    .eq("provider_id", providerId)
    .eq("is_active", true)
    .eq("location_type", "salon")
    .order("is_primary", { ascending: false })
    .order("created_at", { ascending: true });

  return (data?.[0] as { id?: string } | undefined)?.id ?? null;
}