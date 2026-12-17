import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const PAYOUT_ID = "a0000000-0000-4000-8000-000000000001";
const PROVIDER_ID = "b0000000-0000-4000-8000-000000000002";

const mockRequireAdminSection = vi.fn();
const mockResolveAdminApiTenantId = vi.fn();
const mockFetchProviderInAdminTenant = vi.fn();
const mockValidateAdminPayoutReadiness = vi.fn();
const mockEvaluatePayoutApproval = vi.fn();
const mockReadRequestedBy = vi.fn();
const mockWriteAuditLog = vi.fn();

vi.mock("@/lib/supabase/api-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/api-helpers")>();
  return {
    ...actual,
    requireAdminSection: (...args: unknown[]) => mockRequireAdminSection(...args),
  };
});

vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => ({
    from: (table: string) => {
      if (table !== "payouts") throw new Error(`unexpected table ${table}`);
      return {
        select: () => ({
          in: () =>
            Promise.resolve({
              data: [
                {
                  id: PAYOUT_ID,
                  status: "pending",
                  provider_id: PROVIDER_ID,
                  amount: 500,
                  currency: "ZAR",
                  payout_account_details: { bank_account_id: "bank-1", requested_by: "provider-user" },
                },
              ],
              error: null,
            }),
        }),
        update: () => ({
          eq: () => ({
            eq: () => ({
              select: () => ({
                maybeSingle: () => Promise.resolve({ data: null, error: null }),
              }),
            }),
          }),
        }),
      };
    },
  }),
}));

vi.mock("@/lib/tenant/admin-request-tenant", () => ({
  resolveAdminApiTenantId: (...args: unknown[]) => mockResolveAdminApiTenantId(...args),
}));

vi.mock("@/lib/tenant/admin-booking-tenant", () => ({
  fetchProviderInAdminTenant: (...args: unknown[]) => mockFetchProviderInAdminTenant(...args),
}));

vi.mock("@/lib/admin/validate-provider-payout-readiness", () => ({
  validateAdminPayoutReadiness: (...args: unknown[]) => mockValidateAdminPayoutReadiness(...args),
}));

vi.mock("@/lib/finance/payout-dual-control", () => ({
  evaluatePayoutApproval: (...args: unknown[]) => mockEvaluatePayoutApproval(...args),
  readRequestedBy: (...args: unknown[]) => mockReadRequestedBy(...args),
}));

vi.mock("@/lib/audit/audit", () => ({
  writeAuditLog: (...args: unknown[]) => mockWriteAuditLog(...args),
  extractRequestMeta: () => ({ ip_address: "127.0.0.1", user_agent: "vitest" }),
}));

function postBulk(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/admin/payouts/bulk-approve", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("POST /api/admin/payouts/bulk-approve dual control", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    mockRequireAdminSection.mockResolvedValue({ user: { id: "admin-a", role: "superadmin" } });
    mockResolveAdminApiTenantId.mockResolvedValue("tenant-1");
    mockFetchProviderInAdminTenant.mockResolvedValue({ id: PROVIDER_ID });
    mockValidateAdminPayoutReadiness.mockResolvedValue({ ok: true });
    mockReadRequestedBy.mockReturnValue("provider-user");
    mockWriteAuditLog.mockResolvedValue(undefined);
  });

  it("skips payout when evaluatePayoutApproval rejects self-approval", async () => {
    mockEvaluatePayoutApproval.mockReturnValue({
      ok: false,
      code: "SELF_APPROVAL_FORBIDDEN",
      status: 403,
      message: "You cannot approve a payout you requested.",
    });

    const { POST } = await import("../route");
    const res = await POST(
      postBulk({ payout_ids: [PAYOUT_ID], dry_run: true }),
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.approved_count).toBe(0);
    expect(body.data.skipped_count).toBe(1);
    expect(body.data.skipped[0]).toMatchObject({
      id: PAYOUT_ID,
      code: "SELF_APPROVAL_FORBIDDEN",
    });
    expect(mockEvaluatePayoutApproval).toHaveBeenCalledWith({
      actorId: "admin-a",
      requestedBy: "provider-user",
    });
  });

  it("includes payout in approved_ids on dry_run when dual control passes", async () => {
    mockEvaluatePayoutApproval.mockReturnValue({ ok: true });

    const { POST } = await import("../route");
    const res = await POST(
      postBulk({ payout_ids: [PAYOUT_ID], dry_run: true }),
    );
    const body = await res.json();

    expect(body.data.approved_count).toBe(1);
    expect(body.data.approved_ids).toEqual([PAYOUT_ID]);
    expect(body.data.skipped_count).toBe(0);
  });
});