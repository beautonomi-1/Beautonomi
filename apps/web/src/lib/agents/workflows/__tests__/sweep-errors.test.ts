import { describe, expect, it } from "vitest";
import { collectAgentResultErrors, collectWorkforceSweepErrors } from "../sweep-errors";

describe("collectWorkforceSweepErrors", () => {
  it("counts nested refund, follow-up, and moderation failures", () => {
    const errors = collectWorkforceSweepErrors({
      results: [
        { counts: { errors: ["payout:1:boom"] }, refunds: { errors: ["refund:2:boom"] } },
        { error: "tenant down" },
        { refunds: { skipped: true, reason: "agent_not_active" } },
      ],
      triageBackstop: { errors: ["ticket:9:boom"] },
      followUps: { counts: { errors: ["followup:3:boom"] } },
      moderation: { errors: ["moderation:4:boom"] },
    });
    expect(errors).toEqual([
      "payout:1:boom",
      "refund:2:boom",
      "tenant down",
      "ticket:9:boom",
      "followup:3:boom",
      "moderation:4:boom",
    ]);
  });

  it("counts provider-ops, fraud, and dunning errors nested beside the tenant row", () => {
    expect(
      collectAgentResultErrors([
        {
          tenantId: "t1",
          providerOps: { counts: { errors: ["outreach:1"] } },
          reviewFraud: { errors: ["fraud:2"] },
          dunning: { skipped: true, reason: "agent_not_active" },
        },
        { tenantId: "t2", error: "tenant down" },
      ]),
    ).toEqual(["outreach:1", "fraud:2", "tenant down"]);
  });

  it("does not treat an inactive agent as a failure", () => {
    expect(
      collectWorkforceSweepErrors({
        results: [],
        triageBackstop: { ticketsTriaged: 0, errors: [] },
        followUps: { skipped: true, reason: "agent_not_active" },
        moderation: { skipped: true, reason: "gated" },
      }),
    ).toEqual([]);
  });
});