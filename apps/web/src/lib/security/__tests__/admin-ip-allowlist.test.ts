import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetAdminIpAllowlistCacheForTests,
  extractClientIp,
  getAdminIpAllowlist,
} from "@/lib/security/admin-ip-allowlist";

describe("admin-ip-allowlist", () => {
  const originalFetch = global.fetch;
  const originalEnv = process.env.ADMIN_IP_ALLOWLIST;

  beforeEach(() => {
    __resetAdminIpAllowlistCacheForTests();
    vi.resetModules();
    delete process.env.ADMIN_IP_ALLOWLIST;
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key";
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalEnv === undefined) delete process.env.ADMIN_IP_ALLOWLIST;
    else process.env.ADMIN_IP_ALLOWLIST = originalEnv;
    __resetAdminIpAllowlistCacheForTests();
  });

  it("prefers cf-connecting-ip over x-forwarded-for when trusted (production)", () => {
    vi.stubEnv("VERCEL_ENV", "production");
    const headers = new Headers({
      "cf-connecting-ip": "203.0.113.10",
      "x-forwarded-for": "10.0.0.1",
      "x-real-ip": "10.0.0.2",
    });
    expect(extractClientIp(headers)).toBe("203.0.113.10");
    vi.unstubAllEnvs();
  });

  it("uses cached DB list when a subsequent DB read fails", async () => {
    vi.useFakeTimers();
    let calls = 0;
    global.fetch = vi.fn(async (input) => {
      calls += 1;
      const url = String(input);
      if (url.includes("platform_security_settings")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.includes("platform_settings") && calls <= 2) {
        return new Response(
          JSON.stringify([{ settings: { security: { admin_ip_allowlist: ["203.0.113.0/24"] } } }]),
          { status: 200 },
        );
      }
      return new Response("fail", { status: 500 });
    }) as typeof fetch;

    const first = await getAdminIpAllowlist();
    expect(first).toContain("203.0.113.0/24");

    vi.advanceTimersByTime(61_000);
    const second = await getAdminIpAllowlist();
    expect(second).toContain("203.0.113.0/24");
    expect(calls).toBe(4);
    vi.useRealTimers();
  });

  it("fails open with empty list when DB fails and nothing is cached", async () => {
    global.fetch = vi.fn(async () => new Response("fail", { status: 500 })) as typeof fetch;
    const list = await getAdminIpAllowlist();
    expect(list).toEqual([]);
  });
});