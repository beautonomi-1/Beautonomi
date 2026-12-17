import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockUpdateUserById = vi.fn();
const mockRequireAdmin = vi.fn();
const mockAccessible = vi.fn();

vi.mock("@/lib/supabase/api-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/api-helpers")>();
  return {
    ...actual,
    requireAdminSection: (...args: unknown[]) => mockRequireAdmin(...args),
  };
});

vi.mock("@/lib/tenant/admin-request-tenant", () => ({
  resolveAdminApiTenantId: vi.fn(async () => "tenant-1"),
}));

vi.mock("@/lib/tenant/admin-user-tenant-access", () => ({
  getUserRowIfAccessibleToAdminTenant: (...args: unknown[]) => mockAccessible(...args),
}));

vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => ({
    auth: { admin: { updateUserById: mockUpdateUserById } },
  }),
}));

vi.mock("@/lib/config/resolve-public-auth-policy", () => ({
  resolvePublicAuthPolicyForTenant: vi.fn(async () => ({
    minimum_password_length: 6,
    password_requirements: [],
  })),
}));

vi.mock("@/lib/auth/auth-security-db", () => ({
  revokeAllUserSessions: vi.fn(),
}));

vi.mock("@/lib/audit/audit", () => ({
  writeAuditLog: vi.fn(),
  extractRequestMeta: vi.fn(() => ({})),
}));

describe("PUT /api/admin/users/[id]/password guard", () => {
  beforeEach(() => {
    vi.resetModules();
    mockUpdateUserById.mockReset();
    mockRequireAdmin.mockResolvedValue({ user: { id: "admin-trust", role: "admin_trust" } });
    mockAccessible.mockResolvedValue({ id: "target-super", role: "superadmin" });
  });

  it("returns 403 without calling auth.admin when target is superadmin", async () => {
    const { PUT } = await import("../route");
    const res = await PUT(
      new NextRequest("http://localhost/api/admin/users/target-super/password", {
        method: "PUT",
        body: JSON.stringify({ new_password: "long-enough" }),
      }),
      { params: Promise.resolve({ id: "target-super" }) },
    );
    expect(res.status).toBe(403);
    expect(mockUpdateUserById).not.toHaveBeenCalled();
  });
});