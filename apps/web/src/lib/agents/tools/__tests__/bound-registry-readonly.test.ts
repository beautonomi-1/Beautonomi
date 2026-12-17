import { describe, expect, it } from "vitest";
import { BOUND_TOOL_REGISTRY, getBoundTool } from "@/lib/agents/tools/bound-registry";

const READ_ONLY_PREFIXES = [
  "support.read",
  "support.classify",
  "support.list",
  "ops.read",
  "finance.read",
  "trust.read",
  "provider.read",
  "safety.read",
  "admin.search",
  "booking.read",
  "user.read",
];

describe("bound copilot tools", () => {
  it("only registers read-style tools", () => {
    for (const tool of BOUND_TOOL_REGISTRY) {
      expect(
        READ_ONLY_PREFIXES.some((p) => tool.name.startsWith(p)),
        `unexpected tool ${tool.name}`,
      ).toBe(true);
      expect(tool.name).not.toMatch(/\.(write|delete|update|create|execute|mutate)\b/);
    }
  });

  it("denies unknown tools via getBoundTool", () => {
    expect(getBoundTool("finance.executePayout")).toBeUndefined();
  });
});