import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockUpdateUserById = vi.fn();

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

vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => ({
    auth: { admin: { updateUserById: mockUpdateUserById } },
    from: () => ({
      update: () => ({ eq: () => ({ select: () => ({ single: async () => ({ data: {}, error: null }) }) }) }),
    }),
  }),
}));

vi.mock("@/lib/audit/audit", () => ({
  writeAuditLog: vi.fn(),
  extractRequestMeta: vi.fn(() => ({})),
}));

describe("PATCH /api/admin/users/[id] deactivate", () => {
  beforeEach(() => {
    vi.resetModules();
    mockUpdateUserById.mockReset();
  });

  it("returns 403 for admin_trust deactivating an admin and does not ban the auth user", async () => {
    const { PATCH } = await import("../route");
    const res = await PATCH(
      new NextRequest("http://localhost/api/admin/users/target-admin", {
        method: "PATCH",
        body: JSON.stringify({ deactivated_at: "2026-01-01T00:00:00.000Z" }),
      }),
      { params: Promise.resolve({ id: "target-admin" }) },
    );
    expect(res.status).toBe(403);
    expect(mockUpdateUserById).not.toHaveBeenCalled();
  });
});