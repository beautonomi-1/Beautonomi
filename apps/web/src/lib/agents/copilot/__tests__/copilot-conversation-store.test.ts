import { beforeEach, describe, expect, it, vi } from "vitest";

const mockFrom = vi.fn();

vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => ({
    from: mockFrom,
  }),
}));

import { mergeCopilotHistory, prepareCopilotConversation } from "../copilot-conversation-store";

describe("mergeCopilotHistory", () => {
  it("keeps server history and appends only the new user line", () => {
    const server = [
      { role: "user" as const, content: "first" },
      { role: "assistant" as const, content: "answer" },
    ];
    const client = [
      ...server,
      { role: "user" as const, content: "second" },
    ];
    expect(mergeCopilotHistory(server, client)).toEqual([...server, { role: "user", content: "second" }]);
  });

  it("does not append when the client replay is already stored", () => {
    const server = [{ role: "user" as const, content: "first" }];
    expect(mergeCopilotHistory(server, server)).toEqual(server);
  });
});

const baseInput = {
  question: "Who owns salon X?",
  tenantId: "11111111-1111-4111-8111-111111111111",
  adminRole: "superadmin",
  adminUserId: "22222222-2222-4222-8222-222222222222",
  allowedSections: ["support"],
};

function chain(resolved: { data?: unknown; error?: null }) {
  const api: Record<string, unknown> = {};
  for (const method of ["select", "eq", "order", "limit", "maybeSingle", "upsert", "insert", "update"]) {
    api[method] = vi.fn(() => api);
  }
  (api.maybeSingle as ReturnType<typeof vi.fn>).mockResolvedValue(resolved);
  (api.limit as ReturnType<typeof vi.fn>).mockResolvedValue(resolved);
  return api;
}

describe("prepareCopilotConversation", () => {
  beforeEach(() => {
    mockFrom.mockReset();
  });

  it("rejects foreign conversation ownership and starts a new thread", async () => {
    const convChain = chain({
      data: {
        id: "33333333-3333-4333-8333-333333333333",
        tenant_id: "other-tenant",
        admin_user_id: baseInput.adminUserId,
        resolved_entities: {},
      },
    });
    const upsertChain = chain({ data: { id: "44444444-4444-4444-8444-444444444444" } });
    const msgChain = chain({ data: [] });
    mockFrom
      .mockReturnValueOnce(convChain)
      .mockReturnValueOnce(upsertChain)
      .mockReturnValueOnce(msgChain);

    const result = await prepareCopilotConversation({
      ...baseInput,
      conversationId: "33333333-3333-4333-8333-333333333333",
    });

    expect(result.conversationId).not.toBe("33333333-3333-4333-8333-333333333333");
    expect(result.messages).toEqual([]);
  });
});