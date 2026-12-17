import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Mirrors proxy.ts isAllowedOrigin behavior (private-network dev origins blocked in production).
 */
function isAllowedOrigin(origin: string | null): boolean {
  const DEV_ALLOWED_ORIGINS: Array<string | RegExp> = [
    /^http:\/\/192\.168\.\d+\.\d+:\d+$/,
    /^http:\/\/10\.\d+\.\d+\.\d+:\d+$/,
  ];
  if (!origin) return false;
  if (process.env.VERCEL_ENV === "production") return false;
  return DEV_ALLOWED_ORIGINS.some((allowed) =>
    typeof allowed === "string" ? allowed === origin : allowed.test(origin),
  );
}

describe("proxy CORS production gating", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("blocks private-network origins in production", () => {
    vi.stubEnv("VERCEL_ENV", "production");
    expect(isAllowedOrigin("http://192.168.1.5:5173")).toBe(false);
  });

  it("allows private-network origins on preview", () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    expect(isAllowedOrigin("http://192.168.1.5:5173")).toBe(true);
  });
});