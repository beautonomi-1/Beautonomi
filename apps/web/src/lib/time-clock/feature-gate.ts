import type { SupabaseClient } from "@supabase/supabase-js";
import { isFeatureEnabledServer } from "@/lib/server/feature-flags";
import { FEATURE_FLAG_KEYS } from "@/lib/server/feature-flag-keys";

export async function getProviderTenantId(
  supabase: SupabaseClient,
  providerId: string,
): Promise<string | null> {
  const { data } = await supabase
    .from("providers")
    .select("tenant_id")
    .eq("id", providerId)
    .maybeSingle();
  return (data as { tenant_id?: string | null } | null)?.tenant_id ?? null;
}

/**
 * Tenant killswitch for time clock (feature_flags.staff_time_tracking).
 * Historical reads remain allowed when disabled; mutations should call this first.
 */
export async function isStaffTimeTrackingEnabledForProvider(
  supabase: SupabaseClient,
  providerId: string,
): Promise<boolean> {
  const tenantId = await getProviderTenantId(supabase, providerId);
  return isFeatureEnabledServer(FEATURE_FLAG_KEYS.STAFF_TIME_TRACKING, tenantId);
}