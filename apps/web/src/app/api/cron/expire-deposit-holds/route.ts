/**
 * GET /api/cron/expire-deposit-holds
 *
 * Provider deposit holds: reminders, gateway checks, and release when unpaid.
 * Runs every ~10 minutes.
 */

import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { verifyCronRequest } from "@/lib/cron-auth";
import { runLockedCronRoute } from "@/lib/cron/locked-cron-route";
import { runExpireDepositHolds } from "@/lib/bookings/run-expire-deposit-holds";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const JOB_NAME = "expire-deposit-holds";

export async function GET(request: NextRequest) {
  const auth = verifyCronRequest(request);
  if (!auth.valid) {
    return NextResponse.json(
      { ok: false, error: auth.error ?? "unauthorized" },
      { status: 401 },
    );
  }
  return runLockedCronRoute(JOB_NAME, () => runJob());
}

async function runJob() {
  const admin = getSupabaseAdmin();
  const result = await runExpireDepositHolds(admin);
  return NextResponse.json({ ok: true, ...result });
}