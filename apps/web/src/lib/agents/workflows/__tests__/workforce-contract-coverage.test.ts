import { describe, expect, it } from "vitest";
import { AGENT_WORKFORCE_CONTRACTS } from "@/lib/agents/agent-workforce-contracts";
import { runWorkforceSweepForTenant } from "../workforce-sweep";
import { runOpsSentinelWorkflow } from "../ops-sentinel";
import { runSupportTriageWorkflow } from "../support-agent";
import { runSupportFollowUpSweep } from "../support-followups";
import { runRefundBriefingSweepForTenant } from "../refund-preprocessor";
import { runContentModerationSweep } from "../content-moderation";
import { runProviderOpsSweepForTenant } from "../provider-ops";
import { runMembershipDunningSweepForTenant } from "../membership-dunning";
import { runReviewFraudSweepForTenant } from "../trust-review-fraud";
import { interpretWithAi } from "@/lib/search/interpret-search-ai";

/**
 * Live cron entry for each operational role.
 * Payout review runs inside the workforce sweep; `runPayoutReviewWorkflow` is a
 * single-payout helper and is not what the cron calls.
 */
const OPERATIONAL_ENTRYPOINTS = {
  "ops-sentinel": runOpsSentinelWorkflow,
  "support-triage": runSupportTriageWorkflow,
  "support-lead": runSupportFollowUpSweep,
  "payout-review": runWorkforceSweepForTenant,
  "reconciliation-investigator": runWorkforceSweepForTenant,
  "refund-specialist": runRefundBriefingSweepForTenant,
  "provider-success": runProviderOpsSweepForTenant,
  "membership-shepherd": runMembershipDunningSweepForTenant,
  "trust-monitor": runReviewFraudSweepForTenant,
  "content-moderator": runContentModerationSweep,
  "search-understanding": interpretWithAi,
} as const;

describe("workforce contract coverage", () => {
  it("binds every operational roster key to a real workflow function", () => {
    const operational = AGENT_WORKFORCE_CONTRACTS.filter((c) => c.mode === "operational");
    expect(operational).toHaveLength(11);
    for (const contract of operational) {
      const entry = OPERATIONAL_ENTRYPOINTS[contract.key as keyof typeof OPERATIONAL_ENTRYPOINTS];
      expect(typeof entry, contract.key).toBe("function");
      expect(contract.workflowTypes.length).toBeGreaterThan(0);
    }
  });
});