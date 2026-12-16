import type { SupabaseClient } from "@supabase/supabase-js";
import { resolveStaffPermissionRow } from "@/lib/auth/permissions";
import {
  decideUnassignedStaffBranchAccess,
  loadProviderLocationAssignmentUsage,
} from "@/lib/provider/staff-location-scope";

/**
 * Enforce branch scoping for provider_staff on a single booking.
 * Owners, superadmins, titled managers, and anyone granted Manage team see all branches.
 * Other staff must have the booking's location_id in provider_staff_locations.
 * No location rows is allowed only for single-location or pre-junction tenants.
 * Bookings with no location_id remain visible.
 */
export async function assertProviderUserCanAccessBookingBranch(
  admin: SupabaseClient,
  userId: string,
  userRole: string | undefined,
  providerId: string,
  bookingLocationId: string | null | undefined
): Promise<{ allowed: true } | { allowed: false; message: string }> {
  if (userRole === "superadmin" || userRole === "provider_manager") {
    return { allowed: true as const };
  }

  const { data: ownerRow } = await admin
    .from("providers")
    .select("id")
    .eq("id", providerId)
    .eq("user_id", userId)
    .maybeSingle();

  if (ownerRow) {
    return { allowed: true as const };
  }

  if (userRole !== "provider_staff") {
    return { allowed: false as const, message: "Forbidden" };
  }

  const { data: staffRow } = await admin
    .from("provider_staff")
    .select("id, role, permissions, role_id, is_admin, user_id")
    .eq("provider_id", providerId)
    .eq("user_id", userId)
    .eq("is_active", true)
    .maybeSingle();

  if (!staffRow?.id) {
    return { allowed: false as const, message: "Forbidden" };
  }

  const staffRole = (staffRow as { role?: string }).role;
  const row = staffRow as {
    role?: string;
    permissions?: unknown;
    role_id?: string | null;
    is_admin?: boolean;
    user_id?: string | null;
  };
  if (staffRole === "owner" || staffRole === "manager" || row.is_admin) {
    return { allowed: true as const };
  }
  const permissions = await resolveStaffPermissionRow(
    admin as never,
    {
      role: String(row.role ?? "employee"),
      permissions: row.permissions,
      role_id: row.role_id,
      is_admin: row.is_admin,
      user_id: row.user_id,
      provider_id: providerId,
    },
    providerId,
  );
  if (permissions.manage_team === true) {
    return { allowed: true as const };
  }

  if (!bookingLocationId) {
    return { allowed: true as const };
  }

  const { data: assignedLocations } = await admin
    .from("provider_staff_locations")
    .select("location_id")
    .eq("staff_id", staffRow.id);

  const ids =
    assignedLocations?.map((r: { location_id: string }) => r.location_id).filter(Boolean) ?? [];

  const usage = await loadProviderLocationAssignmentUsage(admin, providerId);
  return decideUnassignedStaffBranchAccess({
    assignedLocationIds: ids,
    bookingLocationId,
    activeLocationCount: usage.activeLocationCount,
    providerJunctionCount: usage.providerJunctionCount,
  });
}
