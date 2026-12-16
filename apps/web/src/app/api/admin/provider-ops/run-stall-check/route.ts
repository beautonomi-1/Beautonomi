import { requireProviderOpsManagersOnly } from "@/lib/provider-ops/ops-route-auth";
import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { successResponse, handleApiError } from "@/lib/supabase/api-helpers";
import { resolveAdminApiTenantId } from "@/lib/tenant/admin-request-tenant";
import { runProviderStallCheck } from "@/lib/provider-ops/run-stall-check";

/**
 * POST /api/admin/provider-ops/run-stall-check
 *
 * Classifies onboarding drafts (stalled / dropped / on_track) and optional SMS.
 * Cron callers: header `x-cron-secret` = CRON_SECRET and query `tenant_id`.
 */
export async function POST(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  const callerSecret = request.headers.get("x-cron-secret");
  const isCronCall = cronSecret && callerSecret === cronSecret;

  let tenantId: string | null = null;
  let actorUserId: string | undefined;

  if (isCronCall) {
    tenantId = new URL(request.url).searchParams.get("tenant_id");
    if (!tenantId) {
      return NextResponse.json(
        { data: null, error: { message: "tenant_id required for cron calls", code: "MISSING_TENANT" } },
        { status: 400 },
      );
    }
  } else {
    try {
      const { user } = await requireProviderOpsManagersOnly(request);
      actorUserId = user?.id;
    } catch {
      return NextResponse.json(
        { data: null, error: { message: "Unauthorized", code: "UNAUTHORIZED" } },
        { status: 401 },
      );
    }
    tenantId = await resolveAdminApiTenantId(request);
  }

  try {
    const supabase = getSupabaseAdmin();
    const result = await runProviderStallCheck({
      supabase,
      tenantId: tenantId!,
      actorUserId,
      actorRole: isCronCall ? "system" : "admin",
    });
    return successResponse(result);
  } catch (error) {
    return handleApiError(error, "Failed to run stall check");
  }
}