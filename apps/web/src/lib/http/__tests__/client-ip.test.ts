import { afterEach, describe, expect, it, vi } from "vitest";
import { getTrustedClientIp, trustCfConnectingIp } from "@/lib/http/client-ip";

describe("client-ip", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("trusts cf-connecting-ip in production by default", () => {
    vi.stubEnv("VERCEL_ENV", "production");
    expect(trustCfConnectingIp()).toBe(true);
    const headers = new Headers({
      "cf-connecting-ip": "203.0.113.1",
      "x-forwarded-for": "198.51.100.2",
    });
    expect(getTrustedClientIp(headers)).toBe("203.0.113.1");
  });

  it("ignores cf-connecting-ip outside production unless TRUST_CF_CONNECTING_IP=true", () => {
    vi.stubEnv("VERCEL_ENV", "preview");
    vi.stubEnv("TRUST_CF_CONNECTING_IP", "");
    const headers = new Headers({
      "cf-connecting-ip": "203.0.113.1",
      "x-forwarded-for": "198.51.100.2",
    });
    expect(getTrustedClientIp(headers)).toBe("198.51.100.2");
  });

  it("honors TRUST_CF_CONNECTING_IP=false in production", () => {
    vi.stubEnv("VERCEL_ENV", "production");
    vi.stubEnv("TRUST_CF_CONNECTING_IP", "false");
    const headers = new Headers({
      "cf-connecting-ip": "203.0.113.1",
      "x-forwarded-for": "198.51.100.2",
    });
    expect(getTrustedClientIp(headers)).toBe("198.51.100.2");
  });
});