import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@supabase/ssr", () => ({
  createServerClient: vi.fn(() => ({
    auth: {
      getUser: vi.fn().mockResolvedValue({ data: { user: null }, error: null }),
    },
  })),
}));

const ORIGINAL_ENV = { ...process.env };

describe("proxy CSP nonce forwarding", () => {
  beforeEach(() => {
    vi.resetModules();
    process.env = {
      ...ORIGINAL_ENV,
      NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
      NEXT_PUBLIC_SUPABASE_ANON_KEY: "anon-key",
    };
    delete process.env.CSP_ENFORCE_NONCE;
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("sets report-only CSP on HTML responses with a nonce", async () => {
    const { proxy } = await import("../../proxy");
    const request = new NextRequest("https://www.beautonomi.com/", {
      headers: { host: "www.beautonomi.com" },
    });
    const response = await proxy(request);
    const reportOnly = response.headers.get("Content-Security-Policy-Report-Only");
    expect(reportOnly).toBeTruthy();
    const nonceMatch = reportOnly?.match(/'nonce-([^']+)'/);
    expect(nonceMatch?.[1]).toBeTruthy();
    const forwarded = response.headers.get(
      "x-middleware-request-content-security-policy-report-only",
    );
    const forwardedNonce = response.headers.get("x-middleware-request-x-nonce");
    expect(forwarded).toContain(`'nonce-${nonceMatch![1]}'`);
    expect(forwardedNonce).toBe(nonceMatch![1]);
  });
});