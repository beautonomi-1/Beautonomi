import { addMoney } from "@beautonomi/utils";
/**
 * GET /api/cron/recognize-period-revenue
 * Daily deferred-revenue recognition (Phase 11): subscription pro-rata and
 * time-based ads pro-rata via recognize_period_revenue per tenant.
 * CPC/impression ads recognize on spend via DB trigger (migration 863).
 */
import { NextRequest, NextResponse } from "next/server";
import { verifyCronRequest } from "@/lib/cron-auth";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { runLockedCronRoute } from "@/lib/cron/locked-cron-route";

type TenantRow = { id: string };

const JOB_NAME = "recognize-period-revenue";
export const maxDuration = 300;

export async function GET(request: NextRequest) {
  const auth = verifyCronRequest(request);
  if (!auth.valid) {
    return NextResponse.json({ error: auth.error ?? "Unauthorized" }, { status: 401 });
  }
  return runLockedCronRoute(JOB_NAME, () => runJob(request));
}

async function runJob(request: NextRequest) {
  const auth = verifyCronRequest(request);
  if (!auth.valid) {
    return NextResponse.json({ error: auth.error ?? "Unauthorized" }, { status: 401 });
  }

  const supabase = getSupabaseAdmin();

  const periodEnd = new Date();
  periodEnd.setUTCHours(0, 0, 0, 0);

  const { data: tenants, error: tenantError } = await supabase
    .from("tenants")
    .select("id")
    .eq("is_active", true);

  if (tenantError) {
    console.error("[cron/recognize-period-revenue] tenant list failed:", tenantError);
    return NextResponse.json({ error: tenantError.message }, { status: 500 });
  }

  const results: Array<{
    tenant_id: string;
    recognized_count: number;
    recognized_amount: number;
    error?: string;
  }> = [];

  const { data: deferredRows, error: deferredError } = await supabase
    .from("finance_transactions")
    .select("created_at, metadata")
    .eq("transaction_type", "provider_subscription_payment")
    .eq("net", 0);

  if (deferredError) {
    console.error("[cron/recognize-period-revenue] deferred payment list failed:", deferredError);
    return NextResponse.json({ error: deferredError.message }, { status: 500 });
  }

  let catchUpStart = new Date(periodEnd.getTime() - 86400000);
  for (const row of deferredRows ?? []) {
    const meta = (row as { metadata?: { term_start?: string } | null }).metadata;
    const raw = meta?.term_start || (row as { created_at?: string }).created_at;
    if (!raw) continue;
    const parsed = new Date(raw);
    if (!Number.isFinite(parsed.getTime())) continue;
    const day = new Date(parsed);
    day.setUTCHours(0, 0, 0, 0);
    if (day < catchUpStart) catchUpStart = day;
  }

  for (const tenant of (tenants ?? []) as TenantRow[]) {
    let recognizedCount = 0;
    let recognizedAmount = 0;
    let tenantErrorMessage: string | undefined;

    for (
      let dayStart = new Date(catchUpStart);
      dayStart < periodEnd;
      dayStart = new Date(dayStart.getTime() + 86400000)
    ) {
      const dayEnd = new Date(dayStart.getTime() + 86400000);
      const { data, error } = await (supabase.rpc as CallableFunction)("recognize_period_revenue", {
        p_tenant_id: tenant.id,
        p_period_start: dayStart.toISOString(),
        p_period_end: dayEnd.toISOString(),
      });

      if (error) {
        tenantErrorMessage = error.message;
        break;
      }

      const row = Array.isArray(data) ? data[0] : data;
      recognizedCount += Number((row as { recognized_count?: number })?.recognized_count ?? 0);
      recognizedAmount = addMoney(
        recognizedAmount,
        Number((row as { recognized_amount?: number })?.recognized_amount ?? 0),
      );
    }

    results.push({
      tenant_id: tenant.id,
      recognized_count: recognizedCount,
      recognized_amount: recognizedAmount,
      ...(tenantErrorMessage ? { error: tenantErrorMessage } : {}),
    });
  }

  const totalCount = results.reduce((s, r) => s + r.recognized_count, 0);
  const totalAmount = results.reduce((s, r) => addMoney(s, r.recognized_amount), 0);

  return NextResponse.json({
    ok: true,
    period_start: catchUpStart.toISOString(),
    period_end: periodEnd.toISOString(),
    tenants_processed: results.length,
    total_recognized_count: totalCount,
    total_recognized_amount: totalAmount,
    results,
  });
}
