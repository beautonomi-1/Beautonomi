import { getSupabaseAdmin } from "@/lib/supabase/admin";

/**
 * Persist a lightweight runtime outcome row for operational monitoring.
 * Distinct from offline golden evals in @beautonomi/agent-evals.
 */
export async function recordAgentRuntimeOutcome(params: {
  agentKey: string;
  agentVersion: string;
  metric: string;
  value: number;
  passed: boolean;
  promptVersion?: string | null;
  gitSha?: string | null;
}): Promise<void> {
  const supabase = getSupabaseAdmin();
  const { error } = await supabase.from("agent_eval_outcomes").insert({
    suite: `runtime:${params.agentKey}`,
    case_id: params.agentKey,
    agent_version: params.agentVersion,
    prompt_version: params.promptVersion ?? null,
    metric: params.metric,
    value: params.value,
    passed: params.passed,
    git_sha: params.gitSha ?? process.env.VERCEL_GIT_COMMIT_SHA ?? null,
  });
  if (error) {
    console.warn("[agent_eval_outcomes] insert failed:", error.message);
  }
}