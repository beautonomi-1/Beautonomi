import { describe, expect, it } from "vitest";
import { resolveAgentAuthorizationRole } from "@/lib/agents/principal";

describe("resolveAgentAuthorizationRole", () => {
  it("uses human role for interactive copilot", () => {
    expect(
      resolveAgentAuthorizationRole({
        surface: "interactive",
        humanRole: "admin_finance",
        definitionAdminRole: "admin_support",
      }),
    ).toBe("admin_finance");
  });

  it("uses definition admin_role for workflow surfaces", () => {
    expect(
      resolveAgentAuthorizationRole({
        surface: "workflow",
        humanRole: "superadmin",
        definitionAdminRole: "admin_finance",
      }),
    ).toBe("admin_finance");
  });
});