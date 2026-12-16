import { NextRequest, NextResponse } from "next/server";
import { ALL_ADMIN_ROLES, type AdminSection } from "@/lib/admin-sections";
import { getAllPermissions, getStaffPermissions } from "@/lib/auth/permissions";
import { grantedAdminPermissionKeys } from "@/lib/auth/live-permission-check";
import { getEffectiveAdminSectionRoles, requireRoleInApi } from "@/lib/supabase/api-helpers";
import type { UsersRoleFromDb } from "@/lib/auth/role";
import type { UserRole } from "@/types/beautonomi";

const SESSION_ROLES: UsersRoleFromDb[] = [
  ...ALL_ADMIN_ROLES,
  "provider_owner",
  "provider_staff",
  "customer",
];

function asPermissionRows(keys: string[]) {
  return keys.map((permission_key) => ({
    id: permission_key,
    permission_key,
    permission_name: permission_key,
    description: null,
    resource_type: null,
    action: null,
    enabled: true,
  }));
}

/**
 * GET /api/permissions/role?role=role
 * Lists the signed-in user's live permissions. Superadmins may read another
 * admin role's section keys. Provider staff permissions are per person, so
 * asking for provider_staff without being that user returns an empty list.
 */
export async function GET(request: NextRequest) {
  try {
    const { user } = await requireRoleInApi(SESSION_ROLES, request);
    const role = new URL(request.url).searchParams.get("role");
    if (!role) {
      return NextResponse.json({ error: "role parameter is required" }, { status: 400 });
    }

    const isSelf = role === user.role;
    const isSuperadmin = user.role === "superadmin";
    if (!isSelf && !isSuperadmin) {
      return NextResponse.json({ permissions: [] }, { status: 200 });
    }

    if ((ALL_ADMIN_ROLES as readonly string[]).includes(role)) {
      const sectionRoles = await getEffectiveAdminSectionRoles(request);
      const keys = grantedAdminPermissionKeys(
        role,
        sectionRoles as Record<AdminSection, UserRole[]>,
      );
      return NextResponse.json({ permissions: asPermissionRows(keys) }, { status: 200 });
    }

    if (role === "provider_owner" && isSelf) {
      const keys = Object.entries(getAllPermissions())
        .filter(([key, value]) => key !== "calendar_scope" && value === true)
        .map(([key]) => key);
      return NextResponse.json({ permissions: asPermissionRows(keys) }, { status: 200 });
    }

    if (role === "provider_staff" && isSelf) {
      const perms = await getStaffPermissions(user.id, undefined, request);
      const keys = Object.entries(perms)
        .filter(([key, value]) => key !== "calendar_scope" && value === true)
        .map(([key]) => key);
      return NextResponse.json({ permissions: asPermissionRows(keys) }, { status: 200 });
    }

    return NextResponse.json({ permissions: [] }, { status: 200 });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message.toLowerCase().includes("authentication") || message.toLowerCase().includes("insufficient")) {
      return NextResponse.json({ error: "Authentication required" }, { status: 401 });
    }
    console.error("Unexpected error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
