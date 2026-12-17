import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockGetUser = vi.fn();
const mockFrom = vi.fn();
const mockResolveZa = vi.fn();

vi.mock("@/lib/supabase/server", () => ({
  getSupabaseServer: vi.fn(async () => ({
    auth: { getUser: mockGetUser },
    from: mockFrom,
  })),
}));

vi.mock("@/lib/tenant/resolve-tenant-from-db", () => ({
  resolveTenantIdWithZaFallback: (...args: unknown[]) => mockResolveZa(...args),
}));

describe("resolveAdminApiTenantId", () => {
  beforeEach(() => {
    vi.resetModules();
    mockGetUser.mockReset();
    mockFrom.mockReset();
    mockResolveZa.mockReset();
    mockResolveZa.mockResolvedValue("host-tenant-id");
  });

  it("ignores invalid tenant_id query for superadmin and uses host tenant", async () => {
    mockGetUser.mockResolvedValue({ data: { user: { id: "u1" } } });
    mockFrom.mockReturnValue({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: { role: "superadmin" } }),
        }),
      }),
    });

    const { resolveAdminApiTenantId } = await import("@/lib/tenant/admin-request-tenant");
    const req = new NextRequest(
      "http://localhost/api/admin/users?tenant_id=not-a-uuid&scope=tenant",
    );
    await expect(resolveAdminApiTenantId(req)).resolves.toBe("host-tenant-id");
  });

  it("uses tenant_id when superadmin passes a valid uuid", async () => {
    const tenant = "550e8400-e29b-41d4-a716-446655440000";
    mockGetUser.mockResolvedValue({ data: { user: { id: "u1" } } });
    mockFrom.mockReturnValue({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: { role: "superadmin" } }),
        }),
      }),
    });

    const { resolveAdminApiTenantId } = await import("@/lib/tenant/admin-request-tenant");
    const req = new NextRequest(`http://localhost/api/admin/users?tenant_id=${tenant}&scope=tenant`);
    await expect(resolveAdminApiTenantId(req)).resolves.toBe(tenant);
  });
});