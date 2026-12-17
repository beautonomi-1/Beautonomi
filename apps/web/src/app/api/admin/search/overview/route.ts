import { NextRequest } from "next/server";
import { requireAdminSection, successResponse, handleApiError } from "@/lib/supabase/api-helpers";
import { ADMIN_SECTION_OVERVIEW } from "@/lib/admin-sections";
import { resolveAdminApiTenantId } from "@/lib/tenant/admin-request-tenant";
import { getSupabaseAdmin } from "@/lib/supabase/admin";

export async function GET(request: NextRequest) {
  try {
    await requireAdminSection(ADMIN_SECTION_OVERVIEW, request);
    const tenantId = await resolveAdminApiTenantId(request);
    const supabase = getSupabaseAdmin();
    const since = new Date();
    since.setDate(since.getDate() - 7);

    let q = supabase
      .from("search_events")
      .select("id, query_kind, zero_result, source", { count: "exact", head: false })
      .gte("created_at", since.toISOString())
      .limit(5000);
    if (tenantId) q = q.eq("tenant_id", tenantId);

    const { data, count } = await q;
    const rows = data ?? [];
    const interpreted = rows.filter((r) => r.query_kind === "interpreted").length;
    const zero = rows.filter((r) => r.zero_result).length;

    return successResponse({
      period: "7d",
      searches: count ?? rows.length,
      interpreted_share: rows.length ? interpreted / rows.length : 0,
      zero_result_rate: rows.length ? zero / rows.length : 0,
    });
  } catch (e) {
    return handleApiError(e);
  }
}