/**
 * Canonical workforce agent contracts — acceptance matrix for triggers, context,
 * authorization, proposals, and fallbacks. Keep keys aligned with
 * AGENT_ROSTER_SEED and platform-summary workforce tab.
 */

export const AGENT_WORKFORCE_KEYS = [
  "ops-sentinel",
  "support-triage",
  "support-lead",
  "payout-review",
  "reconciliation-investigator",
  "refund-specialist",
  "provider-success",
  "membership-shepherd",
  "trust-monitor",
  "content-moderator",
  "admin-copilot",
  "support-assistant",
  "search-understanding",
] as const;

export type AgentWorkforceKey = (typeof AGENT_WORKFORCE_KEYS)[number];

export type AgentInteractionMode = "conversational" | "operational";

export type AgentWorkforceContract = {
  key: AgentWorkforceKey;
  mode: AgentInteractionMode;
  adminRole: string;
  trigger: string;
  workflowTypes: string[];
  primaryActionTypes: string[];
  requiredContext: string[];
  fallbackBehavior: string;
};

/** Fresh install (migration 798): all agents disabled until explicitly enabled. */
export const AGENT_FRESH_INSTALL_OPERATIONAL_STATE = "disabled" as const;

/**
 * Agents activated for staged E2E by migration 909 / `pnpm seed:ai-platform`.
 * Does not include support-assistant (remains disabled until product flags on).
 */
export const AGENT_E2E_ACTIVATED_KEYS: AgentWorkforceKey[] = [
  "ops-sentinel",
  "support-triage",
  "support-lead",
  "payout-review",
  "reconciliation-investigator",
  "refund-specialist",
  "provider-success",
  "membership-shepherd",
  "trust-monitor",
  "content-moderator",
  "admin-copilot",
];

export const AGENT_WORKFORCE_CONTRACTS: AgentWorkforceContract[] = [
  {
    key: "ops-sentinel",
    mode: "operational",
    adminRole: "admin_operations",
    trigger: "cron:agent-ops-sentinel (6h)",
    workflowTypes: ["ops-sentinel"],
    primaryActionTypes: [],
    requiredContext: ["platform_health_metrics", "agent_module_config"],
    fallbackBehavior: "log_run_only_when_llm_unconfigured",
  },
  {
    key: "support-triage",
    mode: "operational",
    adminRole: "admin_support",
    trigger: "ticket_create + cron:agent-workforce-sweep backstop",
    workflowTypes: ["support-triage", "support-classification"],
    primaryActionTypes: ["support.reply", "support.assign"],
    requiredContext: ["support_ticket", "requester_history", "tenant_id"],
    fallbackBehavior: "heuristic_classification_and_proposal",
  },
  {
    key: "support-lead",
    mode: "operational",
    adminRole: "admin_support",
    trigger: "cron:agent-workforce-sweep (follow-ups)",
    workflowTypes: ["support-followups", "support-lead"],
    primaryActionTypes: ["support.reply", "support.resolve"],
    requiredContext: ["open_tickets", "sla_signals"],
    fallbackBehavior: "skip_when_no_eligible_tickets",
  },
  {
    key: "payout-review",
    mode: "operational",
    adminRole: "admin_finance",
    trigger: "cron:agent-workforce-sweep",
    workflowTypes: ["payout-review"],
    primaryActionTypes: ["payout.review"],
    requiredContext: ["pending_payout", "provider_readiness"],
    fallbackBehavior: "idempotent_proposal_skip",
  },
  {
    key: "reconciliation-investigator",
    mode: "operational",
    adminRole: "admin_finance",
    trigger: "cron:agent-workforce-sweep",
    workflowTypes: ["reconciliation-investigation"],
    primaryActionTypes: ["reconciliation.investigate"],
    requiredContext: ["open_reconciliation_exceptions"],
    fallbackBehavior: "briefing_only_proposal",
  },
  {
    key: "refund-specialist",
    mode: "operational",
    adminRole: "admin_finance",
    trigger: "cron:agent-workforce-sweep (refund briefing)",
    workflowTypes: ["refund-preprocessor", "refund-briefing"],
    primaryActionTypes: ["refund.briefing"],
    requiredContext: ["refund_requests"],
    fallbackBehavior: "skip_when_no_candidates",
  },
  {
    key: "provider-success",
    mode: "operational",
    adminRole: "admin_operations",
    trigger: "cron:agent-provider-ops + agent-provider-digest",
    workflowTypes: ["provider-ops", "provider-outreach"],
    primaryActionTypes: ["provider.outreach", "provider.digest", "catalog.review"],
    requiredContext: ["provider_health", "onboarding_stage"],
    fallbackBehavior: "digest_without_llm_when_gated",
  },
  {
    key: "membership-shepherd",
    mode: "operational",
    adminRole: "admin_operations",
    trigger: "cron:agent-provider-ops",
    workflowTypes: ["membership-dunning"],
    primaryActionTypes: ["membership.dunning"],
    requiredContext: ["dunning_candidates"],
    fallbackBehavior: "proposal_only",
  },
  {
    key: "trust-monitor",
    mode: "operational",
    adminRole: "admin_trust",
    trigger: "cron sweeps + agent-provider-ops",
    workflowTypes: ["fraud-briefing"],
    primaryActionTypes: ["fraud.briefing", "dispute.briefing", "report.briefing", "trust.open_case"],
    requiredContext: ["fraud_cases", "disputes", "user_reports"],
    fallbackBehavior: "briefing_proposals",
  },
  {
    key: "content-moderator",
    mode: "operational",
    adminRole: "admin_trust",
    trigger: "cron:agent-workforce-sweep",
    workflowTypes: ["content-moderation", "moderation-suggest"],
    primaryActionTypes: ["moderation.hide", "moderation.briefing"],
    requiredContext: ["flagged_content"],
    fallbackBehavior: "classify_then_propose",
  },
  {
    key: "admin-copilot",
    mode: "conversational",
    adminRole: "admin_support",
    trigger: "POST /api/admin/copilot",
    workflowTypes: ["admin-copilot"],
    primaryActionTypes: ["support.reply", "provider.outreach"],
    requiredContext: ["tenant_id", "human_admin_role", "section_snapshot", "optional_thread"],
    fallbackBehavior: "deterministic_reads_and_clarify",
  },
  {
    key: "support-assistant",
    mode: "conversational",
    adminRole: "admin_support",
    trigger: "ticket assistant-messages API + stale cron",
    workflowTypes: ["support-assistant"],
    primaryActionTypes: [],
    requiredContext: ["support_ticket", "kb_snippets", "handling_mode", "feature_flags"],
    fallbackBehavior: "handoff_to_human_on_locale_or_safety",
  },
  {
    key: "search-understanding",
    mode: "operational",
    adminRole: "admin_copilot",
    trigger: "GET /api/public/search/interpret",
    workflowTypes: ["search-understanding"],
    primaryActionTypes: [],
    requiredContext: ["tenant_id", "locale", "category_catalog"],
    fallbackBehavior: "keyword_search_fallback",
  },
];

export function contractForAgentKey(key: string): AgentWorkforceContract | null {
  return AGENT_WORKFORCE_CONTRACTS.find((c) => c.key === key) ?? null;
}

export function isConversationalAgent(key: string): boolean {
  return contractForAgentKey(key)?.mode === "conversational";
}