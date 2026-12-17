import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockSignOut = vi.fn();
const mockRevoke = vi.fn();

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
  getUserRowIfAccessibleToAdminTenant: vi.fn(async () => ({ id: "target-admin", role: "admin_trust" })),
}));

vi.mock("@/lib/auth/auth-security-db", () => ({
  revokeAllUserSessions: (...args: unknown[]) => mockRevoke(...args),
  revokeTrustedDevicesExcept: vi.fn(),
}));

vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => ({
    auth: { admin: { signOut: mockSignOut } },
  }),
}));

describe("POST /api/admin/users/[id]/security/sign-out-all", () => {
  beforeEach(() => {
    vi.resetModules();
    mockSignOut.mockReset();
    mockRevoke.mockReset();
  });

  it("returns 403 for a non-superadmin and does not revoke sessions", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      new NextRequest("http://localhost/api/admin/users/target-admin/security/sign-out-all", {
        method: "POST",
        body: JSON.stringify({ reason: "stolen session" }),
      }),
      { params: Promise.resolve({ id: "target-admin" }) },
    );
    expect(res.status).toBe(403);
    expect(mockRevoke).not.toHaveBeenCalled();
    expect(mockSignOut).not.toHaveBeenCalled();
  });
});