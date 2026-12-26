import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockInsertProvider = vi.fn();
let storedDob: string | null = null;

/** Every read returns no row except the user's stored date of birth. */
function table(name: string) {
  const chain: Record<string, unknown> = {};
  for (const method of ["select", "eq", "neq", "in", "is", "order", "limit"]) {
    chain[method] = () => chain;
  }
  chain.maybeSingle = async () => ({
    data: name === "users" ? { date_of_birth: storedDob } : null,
    error: null,
  });
  chain.insert = (payload: unknown) => {
    if (name === "providers") mockInsertProvider(payload);
    throw new Error(`stop after the age check (${name})`);
  };
  return chain;
}

vi.mock("@/lib/supabase/api-helpers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/supabase/api-helpers")>()),
  requireRoleInApi: async () => ({ user: { id: "user-1", email: "owner@example.com" } }),
}));
vi.mock("@/lib/supabase/server", () => ({
  getSupabaseServer: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: "user-1" } }, error: null }) },
  }),
}));
vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({ from: (name: string) => table(name) }),
}));
vi.mock("@/lib/tenant/resolve-tenant-from-db", () => ({
  resolveTenantIdWithZaFallback: async () => "tenant-1",
}));
vi.mock("@/lib/tenant/scoped-overrides", () => ({
  fetchScopedSingle: async () => ({ data: null, source: null }),
}));
vi.mock("@/lib/tenant/market-availability", () => ({
  assertTransactionalMarketAllowedForTenantId: async () => null,
  assertTransactionalMarketAllowed: () => null,
  assertSupportedMarketAddressCountry: () => null,
}));

const ORIGIN = "https://proj.supabase.co";

async function submit(dateOfBirth?: string) {
  const { POST } = await import("../route");
  const res = await POST(
    new NextRequest("http://localhost/api/provider/onboarding", {
      method: "POST",
      body: JSON.stringify({
        business_name: "Glow Studio",
        business_type: "salon",
        ...(dateOfBirth ? { date_of_birth: dateOfBirth } : {}),
        address: { line1: "1 Main", city: "Cape Town", country: "ZA", latitude: -33.9, longitude: 18.4 },
        global_category_ids: ["11111111-1111-4111-8111-111111111111"],
        operating_hours: {},
        services: [],
        thumbnail_url: `${ORIGIN}/storage/v1/object/public/product-images/thumb.jpg`,
        avatar_url: `${ORIGIN}/storage/v1/object/public/product-images/avatar.jpg`,
      }),
    }),
  );
  return { status: res.status, body: JSON.stringify(await res.json()) };
}

function dobYearsAgo(years: number): string {
  const d = new Date();
  d.setFullYear(d.getFullYear() - years);
  return d.toISOString().slice(0, 10);
}

describe("POST /api/provider/onboarding age rule", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storedDob = null;
    process.env.NEXT_PUBLIC_SUPABASE_URL = ORIGIN;
    process.env.SUPABASE_SERVICE_ROLE_KEY ??= "test-key";
  });

  it("rejects a missing date of birth", async () => {
    const res = await submit();
    expect(res.status).toBe(400);
    expect(res.body).toContain("date_of_birth");
    expect(mockInsertProvider).not.toHaveBeenCalled();
  });

  it("rejects an owner under 18", async () => {
    const res = await submit(dobYearsAgo(17));
    expect(res.status).toBe(400);
    expect(res.body).toContain("date_of_birth");
    expect(mockInsertProvider).not.toHaveBeenCalled();
  });

  it("rejects a stored date of birth under 18 when none is submitted", async () => {
    storedDob = dobYearsAgo(15);
    const res = await submit();
    expect(res.status).toBe(400);
    expect(res.body).toContain("date_of_birth");
  });

  it("lets an adult past the age rule", async () => {
    const res = await submit(dobYearsAgo(30));
    expect(res.body).not.toContain("date_of_birth");
  });
});
