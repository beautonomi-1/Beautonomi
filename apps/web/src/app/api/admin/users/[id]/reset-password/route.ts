import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { requireAdminSection, handleApiError, successResponse } from "@/lib/supabase/api-helpers";
import { ADMIN_SECTION_USERS_TRUST } from "@/lib/admin-sections";
import { resolveAdminApiTenantId } from "@/lib/tenant/admin-request-tenant";
import { getUserRowIfAccessibleToAdminTenant } from "@/lib/tenant/admin-user-tenant-access";
import { writeAuditLog } from "@/lib/audit/audit";
import {
  assertCanManageUserSecurity,
  UserSecurityForbiddenError,
} from "@/lib/admin/user-security-guard";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { user } = await requireAdminSection(ADMIN_SECTION_USERS_TRUST, request);
    const { id } = await params;
    const tenantId = await resolveAdminApiTenantId(request);

    const admin = getSupabaseAdmin();

    const accessible = await getUserRowIfAccessibleToAdminTenant(admin, tenantId, id);
    const targetUser = accessible as { id?: string; email?: string | null; full_name?: string | null; role?: string } | null;

    if (!targetUser?.email) {
      return NextResponse.json(
        { data: null, error: { message: "User not found or has no email", code: "NOT_FOUND" } },
        { status: 404 },
      );
    }

    try {
      assertCanManageUserSecurity({
        actor: { id: user.id, role: String(user.role) },
        target: { id, role: targetUser.role },
        action: "recovery_email",
      });
    } catch (e) {
      if (e instanceof UserSecurityForbiddenError) {
        return handleApiError(e, e.message, e.code, e.status);
      }
      throw e;
    }

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!supabaseUrl || !anonKey) {
      throw new Error("Supabase URL or anon key not configured");
    }

    const recoverRes = await fetch(`${supabaseUrl}/auth/v1/recover`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: anonKey },
      body: JSON.stringify({
        email: targetUser.email,
        redirect_to: `${process.env.NEXT_PUBLIC_APP_URL || ""}/auth/callback`,
      }),
    });

    if (!recoverRes.ok) {
      const errBody = await recoverRes.json().catch(() => ({}));
      const msg = errBody?.msg ?? errBody?.message ?? "Failed to send reset email";
      return handleApiError(new Error(msg), msg, "RESET_FAILED", recoverRes.status);
    }

    await writeAuditLog({
      actor_user_id: user.id,
      actor_role: user.role ?? "superadmin",
      action: "admin.user.password_reset",
      entity_type: "user",
      entity_id: id,
      metadata: { target_email: targetUser.email },
    }).catch(() => {});

    return successResponse({
      message: "Password reset email sent",
    });
  } catch (error) {
    return handleApiError(error, "Failed to generate password reset");
  }
}