import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { MOCK_USERS } from "@/__tests__/helpers/mock-supabase";

const mockRequireRoleInApi = vi.fn();
vi.mock("@/lib/supabase/api-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/api-helpers")>();
  return {
    ...actual,
    requireRoleInApi: (...args: unknown[]) => mockRequireRoleInApi(...args),
  };
});

const mockGetSupabaseAdmin = vi.fn();
vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => mockGetSupabaseAdmin(),
}));

vi.mock("@/lib/audit/audit", () => ({
  writeAuditLog: vi.fn().mockResolvedValue(undefined),
}));

const TARGET_ID = "admin-0000-0000-0000-000000000099";

describe("DELETE /api/admin/settings/admin-team/[id]", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRequireRoleInApi.mockResolvedValue({ user: MOCK_USERS.superadmin });
  });

  it("downgrades the user and deactivates their admin tenant rows", async () => {
    const userUpdate = vi.fn(() => ({
      eq: vi.fn().mockResolvedValue({ error: null }),
    }));
    const tenantUpdate = vi.fn(() => ({
      eq: vi.fn(() => ({
        in: vi.fn().mockResolvedValue({ error: null }),
      })),
    }));
    mockGetSupabaseAdmin.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === "users") {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({
              data: { id: TARGET_ID, role: "admin_support", email: "support@example.com" },
              error: null,
            }),
            update: userUpdate,
          };
        }
        if (table === "user_tenant_roles") {
          return { update: tenantUpdate };
        }
        throw new Error(`unexpected table ${table}`);
      }),
    });

    const { DELETE } = await import("../[id]/route");
    const req = new NextRequest(`http://localhost/api/admin/settings/admin-team/${TARGET_ID}`, {
      method: "DELETE",
    });
    const res = await DELETE(req, { params: Promise.resolve({ id: TARGET_ID }) });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.error).toBeNull();
    expect(userUpdate).toHaveBeenCalledWith(expect.objectContaining({ role: "customer" }));
    expect(tenantUpdate).toHaveBeenCalledWith({ is_active: false });
  });
});
