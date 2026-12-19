import { NextRequest, NextResponse } from "next/server";
import { verifyCronRequest } from "@/lib/cron-auth";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { runLockedCronRoute } from "@/lib/cron/locked-cron-route";

const JOB_NAME = "search-analytics-rollup";
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const auth = verifyCronRequest(request);
  if (!auth.valid) return NextResponse.json({ error: auth.error ?? "Unauthorized" }, { status: 401 });
  return runLockedCronRoute(JOB_NAME, runJob);
}

async function runJob() {
  const supabase = getSupabaseAdmin();
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - 90);
  await supabase.from("search_events").delete().lt("created_at", cutoff.toISOString());

  return NextResponse.json({ ok: true, purged_before: cutoff.toISOString() });
}
