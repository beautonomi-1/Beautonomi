import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockRequireRoleInApi = vi.fn();
const mockGetEffectiveAdminSectionRoles = vi.fn();
const mockHasPermission = vi.fn();

vi.mock("@/lib/supabase/api-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/api-helpers")>();
  return {
    ...actual,
    requireRoleInApi: (...args: unknown[]) => mockRequireRoleInApi(...args),
    getEffectiveAdminSectionRoles: (...args: unknown[]) => mockGetEffectiveAdminSectionRoles(...args),
  };
});

vi.mock("@/lib/auth/permissions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/permissions")>();
  return {
    ...actual,
    hasPermission: (...args: unknown[]) => mockHasPermission(...args),
  };
});

describe("GET /api/permissions/check", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetEffectiveAdminSectionRoles.mockResolvedValue(undefined);
    mockHasPermission.mockResolvedValue(false);
  });

  it("denies a role query that does not match the session", async () => {
    mockRequireRoleInApi.mockResolvedValue({ user: { id: "u1", role: "admin_finance" } });
    const { GET } = await import("../route");
    const res = await GET(
      new NextRequest(
        "http://localhost/api/permissions/check?role=superadmin&permission=admin:full_access",
      ),
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.hasPermission).toBe(false);
  });

  it("uses the section matrix for the signed-in admin", async () => {
    mockRequireRoleInApi.mockResolvedValue({ user: { id: "u1", role: "admin_finance" } });
    const { GET } = await import("../route");
    const res = await GET(
      new NextRequest("http://localhost/api/permissions/check?role=admin_finance&permission=admin:manage_finance"),
    );
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.hasPermission).toBe(true);
    expect(mockGetEffectiveAdminSectionRoles).toHaveBeenCalled();
  });

  it("checks staff permissions for provider keys", async () => {
    mockRequireRoleInApi.mockResolvedValue({ user: { id: "staff-1", role: "provider_staff" } });
    mockHasPermission.mockResolvedValue(true);
    const { GET } = await import("../route");
    const res = await GET(
      new NextRequest(
        "http://localhost/api/permissions/check?role=provider_staff&permission=provider:manage_staff",
      ),
    );
    const body = await res.json();
    expect(body.hasPermission).toBe(true);
    expect(mockHasPermission).toHaveBeenCalledWith(
      "staff-1",
      "manage_team",
      undefined,
      expect.any(Request),
    );
  });
});
