import { describe, expect, it } from "vitest";
import {
  AGENT_WORKFORCE_CONTRACTS,
  AGENT_WORKFORCE_KEYS,
  contractForAgentKey,
  isConversationalAgent,
} from "@/lib/agents/agent-workforce-contracts";
import { AGENT_ROSTER_SEED_KEYS } from "@/lib/agents/default-roster-seed";
import { listPolicedActionTypes } from "@/lib/agents/actions/approval-policy";

describe("agent-workforce-contracts", () => {
  it("covers every roster key with a contract", () => {
    expect(AGENT_WORKFORCE_CONTRACTS).toHaveLength(AGENT_WORKFORCE_KEYS.length);
    for (const key of AGENT_ROSTER_SEED_KEYS) {
      expect(contractForAgentKey(key)).not.toBeNull();
    }
  });

  it("declares exactly two conversational agents", () => {
    const conversational = AGENT_WORKFORCE_CONTRACTS.filter((c) => c.mode === "conversational");
    expect(conversational.map((c) => c.key).sort()).toEqual(["admin-copilot", "support-assistant"]);
    expect(isConversationalAgent("support-triage")).toBe(false);
    expect(isConversationalAgent("admin-copilot")).toBe(true);
  });

  it("maps operational action types to approval policies", () => {
    const policed = new Set(listPolicedActionTypes());
    const operationalActions = AGENT_WORKFORCE_CONTRACTS.flatMap((c) => c.primaryActionTypes);
    for (const actionType of operationalActions) {
      expect(policed.has(actionType), `missing policy for ${actionType}`).toBe(true);
    }
  });
});