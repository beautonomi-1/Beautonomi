import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/tenant/require-public-tenant", () => ({
  requirePublicTenant: vi.fn().mockResolvedValue({ tenantId: "00000000-0000-4000-8000-000000000001" }),
}));

vi.mock("@/lib/server/feature-flags", () => ({
  isFeatureEnabledServer: vi.fn().mockResolvedValue(false),
}));

vi.mock("@/lib/rate-limit/public-search-samples", () => ({
  checkPublicSearchSamplesRateLimit: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/lib/search/load-search-samples", () => ({
  loadSearchSamples: vi.fn().mockResolvedValue({
    samples: ["Nails in Pinelands under R150"],
    source: "facts",
  }),
}));

describe("GET /api/public/search/samples", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns empty samples when the flag is off", async () => {
    const { GET } = await import("@/app/api/public/search/samples/route");
    const req = new Request("https://example.com/api/public/search/samples?locale=en");
    const res = await GET(req);
    const body = await res.json();
    expect(body.data.samples).toEqual([]);
  });

  it("returns fact-based samples when the flag is on", async () => {
    const flags = await import("@/lib/server/feature-flags");
    vi.mocked(flags.isFeatureEnabledServer).mockResolvedValue(true);
    const { GET } = await import("@/app/api/public/search/samples/route");
    const req = new Request(
      "https://example.com/api/public/search/samples?locale=en&lat=-33.93&lng=18.48",
    );
    const res = await GET(req);
    const body = await res.json();
    expect(body.data.samples).toEqual(["Nails in Pinelands under R150"]);
    expect(body.data.source).toBe("facts");
  });
});
