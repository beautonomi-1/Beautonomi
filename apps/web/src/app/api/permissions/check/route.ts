import { NextRequest, NextResponse } from "next/server";
import { ALL_ADMIN_ROLES } from "@/lib/admin-sections";
import { sessionHasLivePermission } from "@/lib/auth/live-permission-check";
import { getEffectiveAdminSectionRoles, requireRoleInApi } from "@/lib/supabase/api-helpers";
import type { UsersRoleFromDb } from "@/lib/auth/role";

const SESSION_ROLES: UsersRoleFromDb[] = [
  ...ALL_ADMIN_ROLES,
  "provider_owner",
  "provider_staff",
  "customer",
];

/**
 * GET /api/permissions/check?permission=key&role=session_role
 * Answers for the signed-in user only. The role query must match the session
 * role; it is not used to look up another role's access.
 */
export async function GET(request: NextRequest) {
  try {
    const { user } = await requireRoleInApi(SESSION_ROLES, request);
    const { searchParams } = new URL(request.url);
    const permission = searchParams.get("permission");
    const role = searchParams.get("role");

    if (!permission) {
      return NextResponse.json({ error: "permission parameter is required" }, { status: 400 });
    }

    if (role && role !== user.role) {
      return NextResponse.json({ hasPermission: false }, { status: 200 });
    }

    const sectionRoles = permission.startsWith("admin:")
      ? await getEffectiveAdminSectionRoles(request)
      : undefined;
    const allowed = await sessionHasLivePermission(user, permission, request, sectionRoles);
    return NextResponse.json({ hasPermission: allowed }, { status: 200 });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message.toLowerCase().includes("authentication") || message.toLowerCase().includes("insufficient")) {
      return NextResponse.json({ error: "Authentication required" }, { status: 401 });
    }
    console.error("Unexpected error:", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
