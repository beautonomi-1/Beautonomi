import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { handleApiError, requireAdminSection } from "@/lib/supabase/api-helpers";
import { ADMIN_SECTION_USERS_TRUST } from "@/lib/admin-sections";
import { resolveAdminApiTenantId } from "@/lib/tenant/admin-request-tenant";
import { getUserRowIfAccessibleToAdminTenant } from "@/lib/tenant/admin-user-tenant-access";
import { writeAuditLog, extractRequestMeta } from "@/lib/audit/audit";
import {
  assertCanManageUserSecurity,
  UserSecurityForbiddenError,
} from "@/lib/admin/user-security-guard";
import { resolvePublicAuthPolicyForTenant } from "@/lib/config/resolve-public-auth-policy";
import { passwordMeetsPolicyRequirements } from "@/lib/config/auth-policy-public";
import { revokeAllUserSessions } from "@/lib/auth/auth-security-db";
import { messageFromSupabasePasswordError } from "@/lib/auth/supabase-password-errors";

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { user: admin } = await requireAdminSection(ADMIN_SECTION_USERS_TRUST, request);
    const tenantId = await resolveAdminApiTenantId(request);
    const adminClient = getSupabaseAdmin();

    const { id } = await params;

    const accessible = await getUserRowIfAccessibleToAdminTenant(adminClient, tenantId, id);
    if (!accessible) {
      return NextResponse.json(
        {
          data: null,
          error: {
            message: "User not found",
            code: "USER_NOT_FOUND",
          },
        },
        { status: 404 }
      );
    }

    const target = accessible as { id?: string; role?: string };
    try {
      assertCanManageUserSecurity({
        actor: { id: admin.id, role: String(admin.role) },
        target: { id, role: target.role },
        action: "set_password",
      });
    } catch (e) {
      if (e instanceof UserSecurityForbiddenError) {
        return handleApiError(e, e.message, e.code, e.status);
      }
      throw e;
    }

    const body = await request.json();
    const { new_password } = body;

    const policy = await resolvePublicAuthPolicyForTenant(tenantId);
    if (!new_password || new_password.length < policy.minimum_password_length) {
      return NextResponse.json(
        {
          data: null,
          error: {
            message: `Password must be at least ${policy.minimum_password_length} characters`,
            code: "VALIDATION_ERROR",
          },
        },
        { status: 400 }
      );
    }

    if (!passwordMeetsPolicyRequirements(new_password, policy.password_requirements)) {
      return NextResponse.json(
        {
          data: null,
          error: {
            message: "Password does not meet platform requirements",
            code: "VALIDATION_ERROR",
          },
        },
        { status: 400 }
      );
    }

    const { error } = await adminClient.auth.admin.updateUserById(id, {
      password: new_password,
    });

    if (error) {
      console.error("Error updating password:", error);
      const msg = messageFromSupabasePasswordError(error.message);
      return NextResponse.json(
        {
          data: null,
          error: {
            message: msg || "Failed to update password",
            code: "PASSWORD_UPDATE_ERROR",
          },
        },
        { status: 500 }
      );
    }

    await revokeAllUserSessions(id);

    const reqMeta = extractRequestMeta(request);
    await writeAuditLog({
      actor_user_id: admin.id,
      actor_role: admin.role,
      action: "admin.user.password_change",
      entity_type: "user",
      entity_id: id,
      module: "users_trust",
      risk_level: "high",
      retention_tier: "access",
      status: "succeeded",
      ip_address: reqMeta.ip_address,
      user_agent: reqMeta.user_agent,
      superadmin_bypass_used: admin.role === "superadmin",
    });

    return NextResponse.json({
      data: { success: true },
      error: null,
    });
  } catch (error: unknown) {
    return handleApiError(error, "Failed to reset password");
  }
}