import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/tenant/require-public-tenant", () => ({
  requirePublicTenant: vi.fn().mockResolvedValue({ tenantId: "00000000-0000-4000-8000-000000000001" }),
}));

vi.mock("@/lib/server/feature-flags", () => ({
  isFeatureEnabledServer: vi.fn().mockResolvedValue(false),
}));

vi.mock("@/lib/rate-limit/public-search-interpret", () => ({
  checkPublicSearchInterpretRateLimit: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/lib/supabase/api-helpers", () => ({
  optionalAuthInApi: vi.fn().mockResolvedValue({ user: null }),
}));

vi.mock("@/lib/search/log-search-event", () => ({
  insertSearchEvent: vi.fn().mockResolvedValue(null),
}));

describe("GET /api/public/search/interpret", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns interpreted false when flag off", async () => {
    const { GET } = await import("@/app/api/public/search/interpret/route");
    const req = new Request("https://example.com/api/public/search/interpret?q=nails%20in%20cape%20town");
    const res = await GET(req as import("next/server").NextRequest);
    const body = await res.json();
    expect(body.data.interpreted).toBe(false);
  });
});