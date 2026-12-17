import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockFetch = vi.fn();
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
  getSupabaseAdmin: () => ({}),
}));

vi.mock("@/lib/audit/audit", () => ({
  writeAuditLog: vi.fn(() => Promise.resolve()),
}));

describe("POST /api/admin/users/[id]/reset-password", () => {
  beforeEach(() => {
    vi.resetModules();
    global.fetch = mockFetch as typeof fetch;
    mockFetch.mockReset();
    mockRequireAdmin.mockResolvedValue({ user: { id: "admin-trust", role: "admin_trust" } });
    mockAccessible.mockResolvedValue({
      id: "target-super",
      email: "super@example.com",
      role: "superadmin",
    });
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://proj.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-key";
  });

  it("returns 403 without calling recover when target is superadmin", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      new NextRequest("http://localhost/api/admin/users/target-super/reset-password", { method: "POST" }),
      { params: Promise.resolve({ id: "target-super" }) },
    );
    expect(res.status).toBe(403);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("does not return recovery_link in JSON on success", async () => {
    mockRequireAdmin.mockResolvedValue({ user: { id: "admin-trust", role: "admin_trust" } });
    mockAccessible.mockResolvedValue({
      id: "cust-1",
      email: "user@example.com",
      role: "customer",
    });
    mockFetch.mockResolvedValue(new Response("{}", { status: 200 }));

    const { POST } = await import("../route");
    const res = await POST(
      new NextRequest("http://localhost/api/admin/users/cust-1/reset-password", { method: "POST" }),
      { params: Promise.resolve({ id: "cust-1" }) },
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.recovery_link).toBeUndefined();
    expect(json.data.message).toMatch(/email/i);
  });
});