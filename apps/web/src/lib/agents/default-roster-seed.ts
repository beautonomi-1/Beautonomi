/**
 * Canonical agent brain defaults for AI Platform cheap-stack seeding.
 * Keep in sync with supabase/migrations/909_ai_platform_agent_workforce_e2e_seed.sql
 * and scripts/seed-ai-platform-agents.mjs.
 *
 * `operational_state` here reflects a **fresh install** (migration 798 — disabled until enabled).
 * Staged E2E activation is explicit via migration 909 / `pnpm seed:ai-platform` — see
 * `AGENT_E2E_ACTIVATED_KEYS` in agent-workforce-contracts.ts.
 */
import {
  AGENT_E2E_ACTIVATED_KEYS,
  AGENT_FRESH_INSTALL_OPERATIONAL_STATE,
  AGENT_WORKFORCE_KEYS,
} from "./agent-workforce-contracts";

export { AGENT_E2E_ACTIVATED_KEYS, AGENT_FRESH_INSTALL_OPERATIONAL_STATE };

export type AgentRosterSeedRow = {
  key: string;
  task_default:
    | "classification"
    | "extraction"
    | "drafting"
    | "summarization"
    | "complex_reasoning"
    | "copilot";
  vision_enabled: boolean;
  preferred_model_id: null;
  fallback_model_id: null;
  max_cost_usd_per_run: number;
  operational_state: "active" | "disabled";
};

const ROSTER_BRAIN_DEFAULTS: Array<
  Pick<AgentRosterSeedRow, "key" | "task_default" | "vision_enabled" | "max_cost_usd_per_run">
> = [
  { key: "ops-sentinel", task_default: "classification", vision_enabled: true, max_cost_usd_per_run: 0.25 },
  { key: "support-triage", task_default: "classification", vision_enabled: true, max_cost_usd_per_run: 0.25 },
  { key: "support-lead", task_default: "drafting", vision_enabled: true, max_cost_usd_per_run: 0.25 },
  { key: "payout-review", task_default: "classification", vision_enabled: true, max_cost_usd_per_run: 0.25 },
  { key: "reconciliation-investigator", task_default: "classification", vision_enabled: true, max_cost_usd_per_run: 0.25 },
  { key: "refund-specialist", task_default: "classification", vision_enabled: true, max_cost_usd_per_run: 0.25 },
  { key: "provider-success", task_default: "drafting", vision_enabled: true, max_cost_usd_per_run: 0.25 },
  { key: "membership-shepherd", task_default: "drafting", vision_enabled: true, max_cost_usd_per_run: 0.25 },
  { key: "trust-monitor", task_default: "classification", vision_enabled: true, max_cost_usd_per_run: 0.25 },
  { key: "content-moderator", task_default: "classification", vision_enabled: true, max_cost_usd_per_run: 0.25 },
  { key: "admin-copilot", task_default: "copilot", vision_enabled: true, max_cost_usd_per_run: 0.25 },
  { key: "support-assistant", task_default: "drafting", vision_enabled: false, max_cost_usd_per_run: 0.25 },
  { key: "search-understanding", task_default: "extraction", vision_enabled: false, max_cost_usd_per_run: 0.01 },
];

/** Default routing: null preferred/fallback — routeModel + module policy pick catalog models. */
export const AGENT_ROSTER_SEED: AgentRosterSeedRow[] = ROSTER_BRAIN_DEFAULTS.map((row) => ({
  ...row,
  preferred_model_id: null,
  fallback_model_id: null,
  operational_state: AGENT_FRESH_INSTALL_OPERATIONAL_STATE,
}));

export const AGENT_ROSTER_SEED_KEYS = AGENT_WORKFORCE_KEYS as unknown as string[];
