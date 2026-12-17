import { NextRequest } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { requireAdminSectionAny, successResponse, errorResponse, handleApiError } from "@/lib/supabase/api-helpers";
import { ADMIN_SECTION_PROVIDERS_OPERATIONS, ADMIN_SECTION_USERS_TRUST } from "@/lib/admin-sections";
import { resolveAdminApiTenantId } from "@/lib/tenant/admin-request-tenant";
import { writeAuditLog, extractRequestMeta } from "@/lib/audit/audit";
import { suspendUserAsAdmin } from "@/lib/safety/moderation-actions";
import { isUuid } from "@/lib/safety/resolve-reported-user";

/**
 * GET /api/admin/user-reports/[id]
 * Fetch a single report with full details.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await requireAdminSectionAny(
      [ADMIN_SECTION_USERS_TRUST, ADMIN_SECTION_PROVIDERS_OPERATIONS],
      request,
    );
    const tenantId = await resolveAdminApiTenantId(request);
    const { id } = await params;
    const supabase = getSupabaseAdmin();

    const { data, error } = await supabase
      .from("user_reports")
      .select("*")
      .eq("id", id)
      .eq("tenant_id", tenantId)
      .single();

    if (error || !data) {
      return errorResponse("Report not found", "NOT_FOUND", 404);
    }

    return successResponse(data);
  } catch (error) {
    return handleApiError(error, "Failed to fetch report");
  }
}

/**
 * PATCH /api/admin/user-reports/[id]
 * Resolve or dismiss a report. Supports marking as adverse finding.
 * Body: { status?: 'resolved' | 'dismissed', resolution_notes?: string, is_adverse_finding?: boolean, admin_action_taken?: string, suspend_author?: boolean, link_reported_user_id?: string }
 * link_reported_user_id attaches an account to a name-only report. It can be sent on its own while the report stays pending.
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { user } = await requireAdminSectionAny(
      [ADMIN_SECTION_USERS_TRUST, ADMIN_SECTION_PROVIDERS_OPERATIONS],
      request,
    );
    const tenantId = await resolveAdminApiTenantId(request);
    const { id } = await params;
    const body = await request.json();

    const status = typeof body.status === "string" ? body.status : "";
    const linkReportedUserId =
      typeof body.link_reported_user_id === "string" ? body.link_reported_user_id.trim() : "";
    const resolutionNotes =
      typeof body.resolution_notes === "string"
        ? body.resolution_notes.trim()
        : null;
    const isAdverseFinding = body.is_adverse_finding === true;
    const suspendAuthor = body.suspend_author === true;
    const adminActionTaken =
      typeof body.admin_action_taken === "string"
        ? body.admin_action_taken.trim()
        : null;

    if (!status && !linkReportedUserId) {
      return errorResponse(
        "status must be 'resolved' or 'dismissed'",
        "VALIDATION_ERROR",
        400
      );
    }
    if (status && !["resolved", "dismissed"].includes(status)) {
      return errorResponse(
        "status must be 'resolved' or 'dismissed'",
        "VALIDATION_ERROR",
        400
      );
    }

    const supabase = getSupabaseAdmin();

    const { data: existing, error: fetchError } = await supabase
      .from("user_reports")
      .select("id, status, tenant_id, reported_user_id, reporter_id")
      .eq("id", id)
      .single();

    if (fetchError || !existing) {
      return errorResponse("Report not found", "NOT_FOUND", 404);
    }

    if ((existing as { tenant_id?: string }).tenant_id !== tenantId) {
      return errorResponse("Report not found", "NOT_FOUND", 404);
    }

    if (existing.status !== "pending") {
      return errorResponse(
        "Report is already resolved or dismissed",
        "VALIDATION_ERROR",
        400
      );
    }

    let linkedUserId = (existing as { reported_user_id?: string | null }).reported_user_id ?? null;
    if (linkReportedUserId) {
      if (linkedUserId) {
        return errorResponse("This report is already linked to a person", "VALIDATION_ERROR", 400);
      }
      if (!isUuid(linkReportedUserId)) {
        return errorResponse("Choose a person from search", "VALIDATION_ERROR", 400);
      }
      if (linkReportedUserId === (existing as { reporter_id?: string }).reporter_id) {
        return errorResponse("The reporter cannot be the reported person", "VALIDATION_ERROR", 400);
      }
      const { data: linkedUser } = await supabase
        .from("users")
        .select("id")
        .eq("id", linkReportedUserId)
        .maybeSingle();
      if (!linkedUser) {
        return errorResponse("That person was not found", "NOT_FOUND", 404);
      }
      linkedUserId = linkReportedUserId;
    }

    if (status === "resolved" && isAdverseFinding && !linkedUserId) {
      return errorResponse(
        "Link the person to an account before marking an adverse finding",
        "VALIDATION_ERROR",
        400,
      );
    }

    if (!status) {
      const { data: linkedOnly, error: linkError } = await supabase
        .from("user_reports")
        .update({ reported_user_id: linkedUserId })
        .eq("id", id)
        .select("id, status, reported_user_id")
        .single();
      if (linkError) return handleApiError(linkError, "Failed to link reported user");
      const linkMeta = extractRequestMeta(request);
      await writeAuditLog({
        actor_user_id: user.id,
        actor_role: user.role ?? "superadmin",
        action: "admin.user_report.link",
        entity_type: "user_report",
        entity_id: id,
        module: "providers_operations",
        risk_level: "high",
        retention_tier: "operational",
        metadata: { reported_user_id: linkedUserId },
        ip_address: linkMeta.ip_address,
        user_agent: linkMeta.user_agent,
      });
      return successResponse(linkedOnly);
    }

    const { data: updated, error } = await supabase
      .from("user_reports")
      .update({
        status,
        reported_user_id: linkedUserId,
        resolution_notes: resolutionNotes ?? null,
        resolved_by: user.id,
        resolved_at: new Date().toISOString(),
        is_adverse_finding: status === "resolved" ? isAdverseFinding : false,
        admin_action_taken: isAdverseFinding ? adminActionTaken : null,
      })
      .eq("id", id)
      .select("id, status, resolution_notes, resolved_at, is_adverse_finding, admin_action_taken")
      .single();

    if (error) return handleApiError(error, "Failed to update report");

    let authorSuspended = false;
    let authorSuspendWarning: string | undefined;
    if (
      suspendAuthor &&
      status === "resolved" &&
      isAdverseFinding &&
      linkedUserId
    ) {
      const suspendResult = await suspendUserAsAdmin(supabase, {
        userId: String(linkedUserId),
        adminUserId: user.id,
        reason:
          adminActionTaken ??
          resolutionNotes ??
          "Suspended after adverse user report finding",
      });
      authorSuspended = suspendResult.suspended;
      if (!authorSuspended && suspendResult.message) {
        authorSuspendWarning = suspendResult.message;
      }
    }

    const reqMeta = extractRequestMeta(request);
    await writeAuditLog({
      actor_user_id: user.id,
      actor_role: user.role ?? "superadmin",
      action: "admin.user_report.resolve",
      entity_type: "user_report",
      entity_id: id,
      module: "providers_operations",
      risk_level: "high",
      retention_tier: "operational",
      metadata: {
        status,
        is_adverse_finding: isAdverseFinding,
        author_suspended: authorSuspended,
      },
      ip_address: reqMeta.ip_address,
      user_agent: reqMeta.user_agent,
    });

    return successResponse({
      ...updated,
      author_suspended: authorSuspended,
      author_suspend_warning: authorSuspendWarning,
    });
  } catch (error) {
    return handleApiError(error, "Failed to update report");
  }
}
