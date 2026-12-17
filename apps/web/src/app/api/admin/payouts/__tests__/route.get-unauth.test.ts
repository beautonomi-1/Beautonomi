import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockRequireAdminSection = vi.fn();

vi.mock("@/lib/supabase/api-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/api-helpers")>();
  return {
    ...actual,
    requireAdminSection: (...args: unknown[]) => mockRequireAdminSection(...args),
  };
});

describe("GET /api/admin/payouts auth", () => {
  beforeEach(() => {
    vi.resetModules();
    mockRequireAdminSection.mockRejectedValue(new Error("Authentication required"));
  });

  it("returns 401 when unauthenticated", async () => {
    const { GET } = await import("../route");
    const res = await GET(new NextRequest("http://localhost/api/admin/payouts"));
    expect(res.status).toBe(401);
  });
});