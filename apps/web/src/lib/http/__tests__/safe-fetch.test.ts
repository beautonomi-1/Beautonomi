import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:dns/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:dns/promises")>();
  return {
    ...actual,
    lookup: vi.fn(actual.lookup),
  };
});

import { assertSafeOutboundUrl, ipv4Blocked } from "@/lib/http/safe-fetch";

describe("assertSafeOutboundUrl", () => {
  afterEach(async () => {
    const { lookup } = await import("node:dns/promises");
    vi.mocked(lookup).mockReset();
  });

  it("rejects localhost", async () => {
    await expect(assertSafeOutboundUrl("https://localhost/admin")).rejects.toThrow();
  });

  it("rejects private IPv4 literals", async () => {
    await expect(assertSafeOutboundUrl("https://127.0.0.1/")).rejects.toThrow();
    await expect(assertSafeOutboundUrl("https://192.168.0.1/")).rejects.toThrow();
    await expect(assertSafeOutboundUrl("https://10.1.2.3/")).rejects.toThrow();
    await expect(assertSafeOutboundUrl("https://169.254.169.254/")).rejects.toThrow();
  });

  it("allows public https URLs", async () => {
    const { lookup } = await import("node:dns/promises");
    vi.mocked(lookup).mockResolvedValue([{ address: "93.184.216.34", family: 4 }] as never);
    const url = await assertSafeOutboundUrl("https://example.com/hook");
    expect(url.hostname).toBe("example.com");
  });

});

describe("ipv4Blocked", () => {
  it("blocks CGNAT range 100.64.0.0/10", () => {
    expect(ipv4Blocked("100.64.0.1")).toBe(true);
    expect(ipv4Blocked("8.8.8.8")).toBe(false);
  });
});