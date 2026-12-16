import { Ratelimit } from "@upstash/ratelimit";
import { Redis } from "@upstash/redis";
import { getTrustedClientIp } from "@/lib/http/client-ip";

let redis: Redis | null = null;
let warnedMissingUpstash = false;

function getRedis(): Redis | null {
  if (redis) return redis;
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  redis = new Redis({ url, token });
  return redis;
}

export type RateLimitConfig = {
  prefix: string;
  limit: number;
  windowSeconds: number;
};

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds?: number;
}

const inMemoryStores = new Map<string, Map<string, { count: number; firstAt: number }>>();

function getInMemoryStore(prefix: string) {
  let store = inMemoryStores.get(prefix);
  if (!store) {
    store = new Map();
    inMemoryStores.set(prefix, store);
  }
  return store;
}

function pruneInMemory(store: Map<string, { count: number; firstAt: number }>, windowMs: number) {
  const now = Date.now();
  for (const [key, entry] of store.entries()) {
    if (now - entry.firstAt > windowMs) store.delete(key);
  }
}

function peekInMemory(config: RateLimitConfig, key: string): RateLimitResult {
  const windowMs = config.windowSeconds * 1000;
  const store = getInMemoryStore(config.prefix);
  pruneInMemory(store, windowMs);
  const now = Date.now();
  const entry = store.get(key);
  if (!entry || now - entry.firstAt > windowMs) {
    return { allowed: true, remaining: config.limit };
  }
  if (entry.count >= config.limit) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: Math.ceil((entry.firstAt + windowMs - now) / 1000),
    };
  }
  return { allowed: true, remaining: config.limit - entry.count };
}

function checkInMemory(
  config: RateLimitConfig,
  key: string,
): RateLimitResult {
  const windowMs = config.windowSeconds * 1000;
  const store = getInMemoryStore(config.prefix);
  pruneInMemory(store, windowMs);

  const now = Date.now();
  const entry = store.get(key);

  if (!entry || now - entry.firstAt > windowMs) {
    store.set(key, { count: 1, firstAt: now });
    return { allowed: true, remaining: config.limit - 1 };
  }

  entry.count += 1;

  if (entry.count > config.limit) {
    return {
      allowed: false,
      remaining: 0,
      retryAfterSeconds: Math.ceil((entry.firstAt + windowMs - now) / 1000),
    };
  }

  return { allowed: true, remaining: config.limit - entry.count };
}

function warnMissingUpstashInProduction(config: RateLimitConfig): void {
  if (warnedMissingUpstash) return;
  if (process.env.VERCEL_ENV !== "production") return;
  if (getRedis()) return;
  warnedMissingUpstash = true;
  try {
    console.error(
      JSON.stringify({
        metric: "rate_limit_upstash_missing",
        severity: "critical",
        ts: new Date().toISOString(),
        message:
          "UPSTASH_REDIS_REST_URL/TOKEN not configured in production; rate limits fall back to per-instance memory.",
      }),
    );
  } catch {
    // ignore
  }
}

function shouldFailClosedWithoutUpstash(config: RateLimitConfig): boolean {
  if (process.env.VERCEL_ENV !== "production" || getRedis()) return false;
  if (
    config.prefix === "sign-in" ||
    config.prefix === "sign-in-password" ||
    config.prefix === "sign-in-password-fail" ||
    config.prefix === "payment-init"
  ) {
    return true;
  }
  if (config.prefix.startsWith("otp-verify")) return true;
  return config.prefix.startsWith("payout-request");
}

function buildLimiter(config: RateLimitConfig, client: Redis): Ratelimit {
  return new Ratelimit({
    redis: client,
    prefix: `rl:${config.prefix}`,
    limiter: Ratelimit.slidingWindow(config.limit, `${config.windowSeconds} s`),
  });
}

/** Read current rate-limit state without consuming a token (best-effort with Upstash). */
export async function peekRateLimit(config: RateLimitConfig, key: string): Promise<RateLimitResult> {
  const client = getRedis();
  if (!client) {
    return peekInMemory(config, key);
  }
  const limiter = buildLimiter(config, client);
  const remaining = await limiter.getRemaining(key);
  const allowed = remaining.remaining > 0;
  return {
    allowed,
    remaining: remaining.remaining,
    retryAfterSeconds: allowed ? undefined : Math.ceil((remaining.reset - Date.now()) / 1000),
  };
}

export async function checkRateLimit(
  config: RateLimitConfig,
  key: string,
): Promise<RateLimitResult> {
  const client = getRedis();

  if (!client) {
    warnMissingUpstashInProduction(config);
    if (shouldFailClosedWithoutUpstash(config)) {
      return { allowed: false, remaining: 0, retryAfterSeconds: 60 };
    }
    return checkInMemory(config, key);
  }

  const limiter = buildLimiter(config, client);
  const result = await limiter.limit(key);

  return {
    allowed: result.success,
    remaining: result.remaining,
    retryAfterSeconds: result.success
      ? undefined
      : Math.ceil((result.reset - Date.now()) / 1000),
  };
}

export function getClientIp(request: Request): string {
  return getTrustedClientIp(request.headers) ?? "unknown";
}
