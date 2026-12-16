import { beforeEach, describe, expect, it, vi } from "vitest";

const rpcMock = vi.fn();

vi.mock("@/lib/tenant/resolve-tenant-from-db", () => ({
  resolveTenantFromRequest: vi.fn(async () => null),
}));
vi.mock("@/lib/payment/persist-failed-webhook-signature", () => ({
  persistFailedWebhookSignature: vi.fn(async () => undefined),
}));
vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => ({ from: vi.fn(), rpc: rpcMock }),
}));

describe("POST /api/payments/stripe/webhook", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects requests without stripe-signature", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      new Request("https://app/api/payments/stripe/webhook", {
        method: "POST",
        body: "{}",
      }),
    );
    expect(res.status).toBe(400);
    const json = (await res.json()) as { error?: string };
    expect(json.error).toMatch(/signature/i);
  });
});