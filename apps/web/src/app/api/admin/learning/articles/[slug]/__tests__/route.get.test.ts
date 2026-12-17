import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockRequireAdmin = vi.fn();
const mockTenant = vi.fn();
const mockMaybeSingle = vi.fn();

vi.mock("@/lib/supabase/api-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/api-helpers")>();
  return {
    ...actual,
    requireAdminSection: (...args: unknown[]) => mockRequireAdmin(...args),
  };
});

vi.mock("@/lib/tenant/admin-request-tenant", () => ({
  resolveAdminApiTenantId: (...args: unknown[]) => mockTenant(...args),
}));

vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          or: () => ({
            maybeSingle: mockMaybeSingle,
          }),
        }),
      }),
    }),
  }),
}));

describe("GET /api/admin/learning/articles/[slug]", () => {
  beforeEach(() => {
    vi.resetModules();
    mockRequireAdmin.mockResolvedValue({ user: { id: "admin-1", role: "admin_trust" } });
    mockTenant.mockResolvedValue("tenant-a");
    mockMaybeSingle.mockReset();
  });

  it("returns 200 for published public article from another tenant", async () => {
    mockMaybeSingle.mockResolvedValue({
      data: {
        id: "1",
        slug: "other-tenant-public",
        body: "<p>Hello</p><script>x</script>",
        content_format: "html",
        tenant_id: "tenant-b",
        is_internal: false,
        status: "published",
      },
      error: null,
    });

    const { GET } = await import("../route");
    const res = await GET(new NextRequest("http://localhost/api/admin/learning/articles/other-tenant-public"), {
      params: Promise.resolve({ slug: "other-tenant-public" }),
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.body).toBe("<p>Hello</p>");
  });

  it("strips script from markdown bodies because the admin reader renders HTML", async () => {
    mockMaybeSingle.mockResolvedValue({
      data: {
        id: "2",
        slug: "md",
        body: "# Title\n<script>alert(1)</script>",
        content_format: "markdown",
      },
      error: null,
    });

    const { GET } = await import("../route");
    const res = await GET(new NextRequest("http://localhost/api/admin/learning/articles/md"), {
      params: Promise.resolve({ slug: "md" }),
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data.body).not.toContain("<script");
    expect(json.data.body).toContain("# Title");
  });

  it("returns 404 for internal article from another tenant", async () => {
    mockMaybeSingle.mockResolvedValue({ data: null, error: { message: "nope" } });

    const { GET } = await import("../route");
    const res = await GET(new NextRequest("http://localhost/api/admin/learning/articles/secret"), {
      params: Promise.resolve({ slug: "secret" }),
    });
    expect(res.status).toBe(404);
  });
});