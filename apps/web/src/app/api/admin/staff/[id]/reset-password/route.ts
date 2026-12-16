import { NextRequest } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { requireAdminSection, successResponse, notFoundResponse, handleApiError  } from "@/lib/supabase/api-helpers";
import { ADMIN_SECTION_PROVIDERS_OPERATIONS } from "@/lib/admin-sections";
import { writeAuditLog, extractRequestMeta } from "@/lib/audit/audit";

/**
 * POST /api/admin/staff/[id]/reset-password
 * Send password reset email to staff member (providers-operations section).
 * Uses staff email or linked user's email.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { user } = await requireAdminSection(ADMIN_SECTION_PROVIDERS_OPERATIONS, request);
    const supabase = getSupabaseAdmin();
    const { id } = await params;

    const { data: staff, error: staffError } = await supabase
      .from("provider_staff")
      .select("id, user_id, email")
      .eq("id", id)
      .single();

    if (staffError || !staff) {
      return notFoundResponse("Staff member not found");
    }

    type StaffRow = { email?: string | null; user_id?: string };
    type UserRow = { email?: string | null; role?: string };
    const staffRow = staff as StaffRow;
    let email: string | null = staffRow.email?.trim() ?? null;
    let linkedRole: string | undefined;
    if (staffRow.user_id) {
      const { data: linkedUser } = await supabase
        .from("users")
        .select("email, role")
        .eq("id", staffRow.user_id)
        .single();
      if (!email) {
        email = (linkedUser as UserRow | null)?.email?.trim() ?? null;
      }
      linkedRole = (linkedUser as UserRow | null)?.role;
      if (linkedRole) {
        const { assertCanManageUserSecurity, UserSecurityForbiddenError } = await import(
          "@/lib/admin/user-security-guard"
        );
        try {
          assertCanManageUserSecurity({
            actor: { id: user.id, role: String(user.role) },
            target: { id: staffRow.user_id, role: linkedRole },
            action: "recovery_email",
          });
        } catch (e) {
          if (e instanceof UserSecurityForbiddenError) {
            return handleApiError(e, e.message, e.code, e.status);
          }
          throw e;
        }
      }
    }

    if (!email) {
      return handleApiError(
        new Error("Staff member has no email. Add an email in the staff profile first."),
        "Staff member has no email set",
        "VALIDATION_ERROR",
        400
      );
    }

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!supabaseUrl || !anonKey) {
      throw new Error("Supabase URL or anon key not configured");
    }

    const recoverRes = await fetch(`${supabaseUrl}/auth/v1/recover`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "apikey": anonKey },
      body: JSON.stringify({
        email,
        redirect_to: `${process.env.NEXT_PUBLIC_APP_URL || ""}/auth/callback?next=/provider`,
      }),
    });

    if (!recoverRes.ok) {
      const errBody = await recoverRes.json().catch(() => ({}));
      const msg = errBody?.msg ?? errBody?.message ?? "Failed to send reset email";
      return handleApiError(new Error(msg), msg, "RESET_FAILED", recoverRes.status);
    }

    const reqMeta = extractRequestMeta(request);
    await writeAuditLog({
      actor_user_id: user.id,
      actor_role: user.role ?? "superadmin",
      action: "admin.staff.password_reset",
      entity_type: "provider_staff",
      entity_id: id,
      module: "providers_operations",
      risk_level: "high",
      retention_tier: "access",
      ip_address: reqMeta.ip_address,
      user_agent: reqMeta.user_agent,
    });

    return successResponse({
      success: true,
      message: "Password reset email sent successfully",
    });
  } catch (error) {
    return handleApiError(error, "Failed to send password reset email");
  }
}
