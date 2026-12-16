/**
 * GET /api/cron/provider-stall-check
 *
 * Cron wrapper that runs the provider onboarding stall check across all active tenants.
 * Classifies stalled/dropped onboarding drafts and optionally sends SMS nudges.
 * Runs hourly via Vercel cron.
 */

import { NextRequest } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { successResponse, handleApiError } from "@/lib/supabase/api-helpers";
import { verifyCronRequest } from "@/lib/cron-auth";
import { runLockedCronRoute } from "@/lib/cron/locked-cron-route";
import { runProviderStallCheck } from "@/lib/provider-ops/run-stall-check";

const JOB_NAME = "provider-stall-check";
export const maxDuration = 120;

export async function GET(request: NextRequest) {
  const auth = verifyCronRequest(request);
  if (!auth.valid) {
    return new Response(auth.error || "Unauthorized", { status: 401 });
  }
  return runLockedCronRoute(JOB_NAME, () => runJob());
}

async function runJob() {
  try {
    const supabase = getSupabaseAdmin();

    const { data: tenants, error: tenantErr } = await supabase
      .from("tenants")
      .select("id")
      .eq("is_active", true);

    if (tenantErr) {
      console.error("provider-stall-check: failed to fetch tenants", tenantErr);
      throw tenantErr;
    }

    if (!tenants?.length) {
      return successResponse({ message: "No active tenants", processed: 0 });
    }

    const results: Array<{
      tenant_id: string;
      stalled: number;
      dropped: number;
      on_track: number;
      sms_sent: number;
    }> = [];
    const errors: string[] = [];

    for (const tenant of tenants) {
      try {
        const data = await runProviderStallCheck({
          supabase,
          tenantId: tenant.id,
          actorRole: "system",
        });
        results.push({
          tenant_id: tenant.id,
          stalled: data.stalled ?? 0,
          dropped: data.dropped ?? 0,
          on_track: data.on_track ?? 0,
          sms_sent: data.sms_sent ?? 0,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        errors.push(`${tenant.id}: ${message}`);
      }
    }

    return successResponse({
      message: "Provider stall check completed",
      tenants_processed: results.length,
      results,
      errors: errors.length > 0 ? errors : undefined,
    });
  } catch (error) {
    return handleApiError(error);
  }
}