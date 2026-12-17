import { NextRequest } from "next/server";
import * as Sentry from "@sentry/nextjs";
import { verifyCronRequest } from "@/lib/cron-auth";
import {
  runSupportTriageBackstop,
  runWorkforceSweepForTenant,
} from "@/lib/agents/workflows/workforce-sweep";
import { runSupportFollowUpSweep } from "@/lib/agents/workflows/support-followups";
import { runRefundBriefingSweepForTenant } from "@/lib/agents/workflows/refund-preprocessor";
import { expireStaleProposals } from "@/lib/agents/actions/action-service";
import { reapStuckAgentRuns } from "@/lib/agents/actions/agent-run-lifecycle";
import { runContentModerationSweep } from "@/lib/agents/workflows/content-moderation";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { slackNotifyAgentRunFailed } from "@/lib/integrations/slack/agent-triggers";
import { runLockedCronRoute } from "@/lib/cron/locked-cron-route";
import { collectWorkforceSweepErrors } from "@/lib/agents/workflows/sweep-errors";
import { resolveAgentCronEnvironment } from "@/lib/agents/config-loader";

export const maxDuration = 300;

const JOB_NAME = "agent-workforce-sweep";

/**
 * Agent workforce sweep — generates human-reviewable proposals for pending
 * payouts, open reconciliation exceptions, fraud cases, disputes, user
 * reports, and untriaged support tickets. Proposal-only: humans approve and
 * execute everything from the Agentic Console.
 */
export async function GET(request: NextRequest) {
  const auth = verifyCronRequest(request);
  if (!auth.valid) {
    return Response.json({ error: auth.error ?? "Unauthorized" }, { status: 401 });
  }
  return runLockedCronRoute(JOB_NAME, () => runJob(request));
}

async function runJob(request: NextRequest) {
  const auth = verifyCronRequest(request);
  if (!auth.valid) {
    return Response.json({ error: auth.error ?? "Unauthorized" }, { status: 401 });
  }

  const environment = resolveAgentCronEnvironment();
  const supabase = getSupabaseAdmin();
  const pageSize = 50;
  let offset = 0;
  const results: Array<Record<string, unknown>> = [];

  // Retire overdue proposals first so re-sweeps can propose with fresh data.
  let expiredProposals = 0;
  let reapedStuckRuns = 0;
  try {
    expiredProposals = await expireStaleProposals();
  } catch (error) {
    Sentry.captureException(error, { tags: { workflow: "expire-proposals", cron: "agent-workforce-sweep" } });
  }
  try {
    reapedStuckRuns = await reapStuckAgentRuns();
  } catch (error) {
    Sentry.captureException(error, { tags: { workflow: "reap-stuck-runs", cron: "agent-workforce-sweep" } });
  }

  for (;;) {
    const { data: tenants, error } = await supabase
      .from("tenants")
      .select("id")
      .eq("is_active", true)
      .order("id")
      .range(offset, offset + pageSize - 1);

    if (error) {
      return Response.json({ error: error.message }, { status: 500 });
    }
    if (!tenants?.length) break;

    for (const t of tenants) {
      try {
        const sweep = await runWorkforceSweepForTenant({ tenantId: t.id, environment });
        const refunds = await runRefundBriefingSweepForTenant({ tenantId: t.id, environment }).catch(
          (err) => ({ skipped: true as const, reason: String(err).slice(0, 120) }),
        );
        results.push({ tenantId: t.id, ...sweep, refunds });
      } catch (error) {
        const message = error instanceof Error ? error.message : "unknown_error";
        Sentry.captureException(error, {
          tags: { workflow: "workforce-sweep", cron: "agent-workforce-sweep" },
          extra: { tenantId: t.id },
        });
        slackNotifyAgentRunFailed({
          tenantId: t.id,
          runId: `workforce-sweep-${t.id}`,
          workflowType: "workforce-sweep",
          error: message,
        });
        results.push({ tenantId: t.id, error: message });
      }
    }

    if (tenants.length < pageSize) break;
    offset += pageSize;
  }

  let triageBackstop: Record<string, unknown> = {};
  try {
    triageBackstop = await runSupportTriageBackstop(environment);
  } catch (error) {
    Sentry.captureException(error, { tags: { workflow: "support-triage", cron: "agent-workforce-sweep" } });
    triageBackstop = { error: error instanceof Error ? error.message : "unknown_error" };
  }

  // Platform-wide support follow-ups (nudges, SLA escalations, CSAT recovery).
  let followUps: Record<string, unknown> = {};
  try {
    followUps = await runSupportFollowUpSweep(environment);
  } catch (error) {
    Sentry.captureException(error, { tags: { workflow: "support-followups", cron: "agent-workforce-sweep" } });
    followUps = { error: error instanceof Error ? error.message : "unknown_error" };
  }

  let moderation: Record<string, unknown> = {};
  try {
    moderation = await runContentModerationSweep(environment);
  } catch (error) {
    Sentry.captureException(error, { tags: { workflow: "content-moderation", cron: "agent-workforce-sweep" } });
    moderation = { error: error instanceof Error ? error.message : "unknown_error" };
  }

  const sweepErrors = collectWorkforceSweepErrors({
    results: results as Array<Record<string, unknown>>,
    triageBackstop: triageBackstop as Record<string, unknown>,
    followUps: followUps as Record<string, unknown>,
    moderation: moderation as Record<string, unknown>,
  });
  const totalErrors = sweepErrors.length;
  if (totalErrors > 0) {
    Sentry.captureMessage("agent-workforce-sweep completed with errors", {
      level: "warning",
      extra: { totalErrors, sweepErrors },
    });
  }

  return Response.json({
    ok: totalErrors === 0,
    tenantCount: results.length,
    expiredProposals,
    reapedStuckRuns,
    workforceErrors: totalErrors,
    results,
    triageBackstop,
    followUps,
    moderation,
  });
}
