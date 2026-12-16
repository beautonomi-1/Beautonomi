import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockListFactors = vi.fn();
const mockDeleteFactor = vi.fn();

vi.mock("@/lib/supabase/api-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/api-helpers")>();
  return {
    ...actual,
    requireAdminSection: vi.fn(async () => ({ user: { id: "admin-trust", role: "admin_trust" } })),
  };
});

vi.mock("@/lib/tenant/admin-request-tenant", () => ({
  resolveAdminApiTenantId: vi.fn(async () => "tenant-1"),
}));

vi.mock("@/lib/tenant/admin-user-tenant-access", () => ({
  getUserRowIfAccessibleToAdminTenant: vi.fn(async () => ({ id: "cust-1", role: "customer" })),
}));

vi.mock("@/lib/auth/auth-security-db", () => ({
  revokeAllUserSessions: vi.fn(),
  revokeTrustedDevicesExcept: vi.fn(),
  syncUserSecurityStateFromFactors: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => ({
    auth: { admin: { mfa: { listFactors: mockListFactors, deleteFactor: mockDeleteFactor } } },
    from: () => ({ delete: () => ({ eq: async () => ({}) }) }),
  }),
}));

describe("POST /api/admin/users/[id]/security/reset-mfa", () => {
  beforeEach(() => {
    vi.resetModules();
    mockListFactors.mockReset();
    mockDeleteFactor.mockReset();
  });

  it("returns 403 for a non-superadmin and does not call auth.admin.mfa", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      new NextRequest("http://localhost/api/admin/users/cust-1/security/reset-mfa", {
        method: "POST",
        body: JSON.stringify({ reason: "verified identity in person" }),
      }),
      { params: Promise.resolve({ id: "cust-1" }) },
    );
    expect(res.status).toBe(403);
    expect(mockListFactors).not.toHaveBeenCalled();
    expect(mockDeleteFactor).not.toHaveBeenCalled();
  });
});