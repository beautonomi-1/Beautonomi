import { describe, expect, it } from "vitest";
import {
  buildAdminSpaStrictCsp,
  buildReportOnlyCsp,
  buildEnforcedNonceCsp,
} from "@/lib/security/csp-nonce";

describe("csp-nonce", () => {
  it("includes report-uri for violation collection", () => {
    expect(buildReportOnlyCsp("abc")).toContain("report-uri /api/security/csp-report");
    expect(buildEnforcedNonceCsp("abc")).toContain("report-uri /api/security/csp-report");
  });

  it("uses nonce and strict-dynamic in enforced policy", () => {
    expect(buildEnforcedNonceCsp("nOnce123")).toContain("'nonce-nOnce123'");
    expect(buildEnforcedNonceCsp("nOnce123")).toContain("'strict-dynamic'");
  });

  it("admin strict CSP avoids unsafe-inline/eval in script-src and allows Turnstile", () => {
    const csp = buildAdminSpaStrictCsp();
    expect(csp).toContain("script-src 'self' https://challenges.cloudflare.com");
    expect(csp).not.toContain("unsafe-eval");
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
    expect(csp).toContain("frame-src https://challenges.cloudflare.com");
  });
});