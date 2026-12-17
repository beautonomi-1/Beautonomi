import { NextRequest } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import {
  errorResponse,
  handleApiError,
  requireAdminSectionAny,
  successResponse,
} from "@/lib/supabase/api-helpers";
import { ADMIN_SECTION_PROVIDERS_OPERATIONS, ADMIN_SECTION_USERS_TRUST } from "@/lib/admin-sections";
import { resolveAdminApiTenantId } from "@/lib/tenant/admin-request-tenant";

/**
 * GET /api/admin/user-reports/people?search=
 * Tenant-scoped name or email search for attaching an unmatched report.
 * Same access as the user-reports queue.
 */
export async function GET(request: NextRequest) {
  try {
    await requireAdminSectionAny(
      [ADMIN_SECTION_USERS_TRUST, ADMIN_SECTION_PROVIDERS_OPERATIONS],
      request,
    );
    const tenantId = await resolveAdminApiTenantId(request);
    const search = request.nextUrl.searchParams.get("search")?.trim() ?? "";
    if (search.length < 2) {
      return errorResponse("Type at least 2 characters", "VALIDATION_ERROR", 400);
    }

    const admin = getSupabaseAdmin();
    const { data, error } = await admin.rpc("admin_users_list_for_tenant", {
      p_tenant_id: tenantId,
      p_limit: 5,
      p_offset: 0,
      p_search: search,
      p_role: null,
      p_signup_source: null,
      p_is_shadow: null,
    });
    if (error) return handleApiError(error, "Failed to search people");

    const box = data as { data?: unknown } | null;
    const rows = Array.isArray(box?.data) ? (box.data as Record<string, unknown>[]) : [];
    const people = rows
      .filter((row) => typeof row.id === "string" && row.id)
      .map((row) => ({
        id: String(row.id),
        full_name: typeof row.full_name === "string" ? row.full_name : null,
        email: typeof row.email === "string" ? row.email : null,
      }));

    return successResponse(people);
  } catch (error) {
    return handleApiError(error, "Failed to search people");
  }
}
