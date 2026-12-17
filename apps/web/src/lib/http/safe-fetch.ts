import { lookup as dnsLookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import { isIP, type LookupFunction } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";

const BLOCKED_IPV4 = [
  [10, 0, 0, 0, 8],
  [127, 0, 0, 0, 8],
  [100, 64, 0, 0, 10],
  [169, 254, 0, 0, 16],
  [172, 16, 0, 0, 12],
  [192, 0, 0, 0, 24],
  [192, 168, 0, 0, 16],
  [198, 18, 0, 0, 15],
  [224, 0, 0, 0, 3],
] as const;

export function ipv4Blocked(ip: string): boolean {
  if (ip === "0.0.0.0") return true;
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) return true;
  for (const [a, b, c, d, mask] of BLOCKED_IPV4) {
    const num = ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
    const base = ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
    const m = mask >= 32 ? 0xffffffff : (0xffffffff << (32 - mask)) >>> 0;
    if ((num & m) === (base & m)) return true;
  }
  return false;
}

function ipv6Blocked(ip: string): boolean {
  const normalized = ip.toLowerCase();
  const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped?.[1] && ipv4Blocked(mapped[1])) return true;
  if (normalized === "::1" || normalized === "::") return true;
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
  if (normalized.startsWith("fe80:")) return true;
  return false;
}

function assertAddressAllowed(address: string): void {
  if (isIP(address) === 4 && ipv4Blocked(address)) throw new Error("Blocked DNS IPv4");
  if (isIP(address) === 6 && ipv6Blocked(address)) throw new Error("Blocked DNS IPv6");
}

async function assertPublicHost(hostname: string): Promise<void> {
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    throw new Error("Blocked hostname");
  }
  const literal = isIP(hostname);
  if (literal === 4 && ipv4Blocked(hostname)) throw new Error("Blocked IPv4");
  if (literal === 6 && ipv6Blocked(hostname)) throw new Error("Blocked IPv6");
  if (literal) return;
  const records = await dnsLookup(hostname, { all: true, verbatim: true });
  for (const { address } of records) {
    assertAddressAllowed(address);
  }
}

const pinnedLookup: LookupFunction = (hostname, options, callback) => {
  void (async () => {
    try {
      if (hostname === "localhost" || hostname.endsWith(".localhost")) {
        callback(new Error("Blocked hostname"), "", 0);
        return;
      }
      const literal = isIP(hostname);
      if (literal) {
        assertAddressAllowed(hostname);
        callback(null, hostname, literal);
        return;
      }
      const records = (await dnsLookup(hostname, {
        all: true,
        verbatim: true,
      })) as LookupAddress[];
      for (const { address } of records) {
        assertAddressAllowed(address);
      }
      const first = records[0];
      if (!first) {
        callback(new Error("No DNS records"), "", 0);
        return;
      }
      const family = isIP(first.address) === 6 ? 6 : 4;
      callback(null, first.address, family);
    } catch (err) {
      callback(err as NodeJS.ErrnoException, "", 0);
    }
  })();
};

const pinnedAgent = new Agent({
  connect: {
    lookup: pinnedLookup,
  },
});

export async function assertSafeOutboundUrl(input: string): Promise<URL> {
  const url = new URL(input);
  const allowHttp = process.env.NODE_ENV === "development";
  if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) {
    throw new Error("Only https URLs are allowed");
  }
  await assertPublicHost(url.hostname);
  return url;
}

export async function safeFetch(
  input: string | URL,
  init?: RequestInit & { timeoutMs?: number },
): Promise<Response> {
  const url = typeof input === "string" ? await assertSafeOutboundUrl(input) : input;
  if (typeof input !== "string") {
    const allowHttp = process.env.NODE_ENV === "development";
    if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) {
      throw new Error("Only https URLs are allowed");
    }
    await assertPublicHost(url.hostname);
  }

  const timeoutMs = init?.timeoutMs ?? 15_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  if (init?.signal) {
    if (init.signal.aborted) controller.abort();
    else init.signal.addEventListener("abort", () => controller.abort(), { once: true });
  }
  try {
    const { timeoutMs: _ignored, signal: _parent, ...rest } = init ?? {};
    return (await undiciFetch(url, {
      ...rest,
      redirect: "manual",
      signal: controller.signal,
      dispatcher: pinnedAgent,
    } as never)) as unknown as Response;
  } finally {
    clearTimeout(timer);
  }
}