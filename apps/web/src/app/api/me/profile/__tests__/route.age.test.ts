import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

let role = "provider_owner";

function table() {
  const chain: Record<string, unknown> = {};
  for (const method of ["select", "eq", "neq", "in", "is", "order", "limit", "update", "insert"]) {
    chain[method] = () => chain;
  }
  chain.maybeSingle = async () => ({ data: null, error: null });
  chain.single = async () => ({ data: null, error: { message: "stop after the age check" } });
  return chain;
}
const client = { from: () => table(), auth: { getUser: async () => ({ data: { user: null } }) } };

vi.mock("@/lib/supabase/api-helpers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/supabase/api-helpers")>()),
  requireRoleInApi: async () => ({ user: { id: "user-1", role } }),
}));
vi.mock("@/lib/supabase/server", () => ({ getSupabaseServer: async () => client }));
vi.mock("@/lib/supabase/admin", () => ({ getSupabaseAdmin: () => client }));

import { PATCH } from "../route";

async function patchDob(yearsAgo: number) {
  const d = new Date();
  d.setFullYear(d.getFullYear() - yearsAgo);
  const res = await PATCH(
    new NextRequest("http://localhost/api/me/profile", {
      method: "PATCH",
      body: JSON.stringify({ date_of_birth: d.toISOString().slice(0, 10) }),
    }),
  );
  return { status: res.status, body: JSON.stringify(await res.json()) };
}

describe("PATCH /api/me/profile date of birth", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("returns a 400 with the reason when a provider owner is under 18", async () => {
    role = "provider_owner";
    const res = await patchDob(16);
    expect(res.status).toBe(400);
    expect(res.body).toContain("18");
  });

  it("does not apply the 18+ rule to a 16-year-old customer", async () => {
    role = "customer";
    const res = await patchDob(16);
    expect(res.status).not.toBe(400);
  });

  it("returns a 400 with the reason when a customer is under 13", async () => {
    role = "customer";
    const res = await patchDob(12);
    expect(res.status).toBe(400);
    expect(res.body).toContain("13");
  });
});
