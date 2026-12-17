import type { SupabaseClient } from "@supabase/supabase-js";
import { ALL_ADMIN_ROLES } from "@/lib/admin-sections";
import { resolveAdminApiTenantId } from "@/lib/tenant/admin-request-tenant";

/** Ensures an admin user has an active tenant assignment for API section checks. */
const PORTAL_ROLES_NO_TENANT_SYNC = new Set([
  "customer",
  "provider_owner",
  "provider_staff",
]);

export function shouldSyncAdminUserTenantRole(role: string): boolean {
  return !PORTAL_ROLES_NO_TENANT_SYNC.has(role);
}

export async function syncAdminUserTenantRole(
  supabase: SupabaseClient,
  userId: string,
  role: string,
  tenantId?: string,
  request?: Request,
  options?: { throwOnError?: boolean },
): Promise<void> {
  if (!shouldSyncAdminUserTenantRole(role)) return;

  const resolvedTenantId =
    tenantId ?? (request ? await resolveAdminApiTenantId(request) : null);
  if (!resolvedTenantId) return;

  const { error } = await supabase.from("user_tenant_roles").upsert(
    {
      user_id: userId,
      tenant_id: resolvedTenantId,
      role,
      is_active: true,
    },
    { onConflict: "user_id,tenant_id,role" },
  );
  if (error) {
    console.error("syncAdminUserTenantRole:", error);
    if (options?.throwOnError) {
      throw new Error(error.message || "Failed to assign admin tenant access");
    }
  }
}

/** Turn off portal tenant rows when admin access is removed. */
export async function deactivateAdminTenantRoles(
  supabase: SupabaseClient,
  userId: string,
): Promise<void> {
  const { error } = await supabase
    .from("user_tenant_roles")
    .update({ is_active: false })
    .eq("user_id", userId)
    .in("role", [...ALL_ADMIN_ROLES]);
  if (error) {
    throw new Error(error.message || "Failed to deactivate admin tenant access");
  }
}
