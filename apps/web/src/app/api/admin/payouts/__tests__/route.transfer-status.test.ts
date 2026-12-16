import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockRequireAdminSection = vi.fn();
const mockResolveTenant = vi.fn();
const mockRange = vi.fn();

vi.mock("@/lib/supabase/api-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/api-helpers")>();
  return {
    ...actual,
    requireAdminSection: (...args: unknown[]) => mockRequireAdminSection(...args),
  };
});

vi.mock("@/lib/tenant/admin-request-tenant", () => ({
  resolveAdminApiTenantId: (...args: unknown[]) => mockResolveTenant(...args),
}));

vi.mock("@/lib/admin/negative-provider-payout-balances", () => ({
  getNegativeBalanceProvidersForTenant: vi.fn(async () => ({
    providers: [],
    total_negative_balance: 0,
  })),
}));

function makePayoutsQuery() {
  const chain: Record<string, unknown> = {};
  const self = () => chain;
  chain.select = vi.fn(self);
  chain.eq = vi.fn(self);
  chain.or = vi.fn(self);
  chain.gte = vi.fn(self);
  chain.lte = vi.fn(self);
  chain.ilike = vi.fn(self);
  chain.order = vi.fn(self);
  chain.range = mockRange;
  return chain;
}

const payoutsQuery = makePayoutsQuery();

vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => ({
    from: (table: string) => {
      if (table === "payouts") return payoutsQuery;
      if (table === "providers") {
        return { select: () => ({ eq: () => ({ or: () => ({ limit: async () => ({ data: [] }) }) }) }) };
      }
      return payoutsQuery;
    },
  }),
}));

describe("GET /api/admin/payouts transfer_status", () => {
  beforeEach(() => {
    vi.resetModules();
    mockRequireAdminSection.mockResolvedValue({ user: { id: "a", role: "superadmin" } });
    mockResolveTenant.mockResolvedValue("tenant-1");
    mockRange.mockResolvedValue({ data: [], error: null, count: 0 });
    Object.values(payoutsQuery).forEach((fn) => {
      if (typeof fn === "function" && "mockClear" in fn) (fn as ReturnType<typeof vi.fn>).mockClear();
    });
    payoutsQuery.range = mockRange;
  });

  it("ignores unknown transfer_status and still returns 200", async () => {
    const { GET } = await import("../route");
    const res = await GET(
      new NextRequest("http://localhost/api/admin/payouts?transfer_status=not-a-real-status"),
    );
    expect(res.status).toBe(200);
    expect(payoutsQuery.or).not.toHaveBeenCalled();
  });
});