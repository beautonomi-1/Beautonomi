import { createHash } from "node:crypto";
import { checkRateLimit, peekRateLimit, type RateLimitResult } from "./store";
import { loadPlatformSecuritySettings } from "@/lib/security/platform-security-settings";

let cachedRl: {
  at: number;
  enabled: boolean;
  max_attempts: number;
  window_minutes: number;
  lockout_minutes: number;
} | null = null;
const RL_CACHE_MS = 60_000;

export function __resetSignInAccountConfigCacheForTests(): void {
  cachedRl = null;
}

function configFromCache(cached: NonNullable<typeof cachedRl>): { limit: number; windowSeconds: number } {
  const windowMinutes = Math.max(cached.window_minutes, cached.lockout_minutes);
  return {
    limit: cached.enabled ? cached.max_attempts : Number.MAX_SAFE_INTEGER,
    windowSeconds: windowMinutes * 60,
  };
}

async function accountRateConfig(): Promise<{
  limit: number;
  windowSeconds: number;
}> {
  const now = Date.now();
  if (cachedRl && now - cachedRl.at < RL_CACHE_MS) {
    return configFromCache(cachedRl);
  }
  const { settings } = await loadPlatformSecuritySettings();
  const rl = settings.rate_limiting;
  cachedRl = {
    at: now,
    enabled: rl.enabled,
    max_attempts: rl.max_attempts,
    window_minutes: rl.window_minutes,
    lockout_minutes: rl.lockout_minutes,
  };
  return configFromCache(cachedRl);
}

function emailKey(email: string): string {
  return createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
}

export async function checkAccountSignInGate(email: string): Promise<{
  requireCaptcha: boolean;
  locked: boolean;
  signal: RateLimitResult;
}> {
  try {
    const cfg = await accountRateConfig();
    const signal = await peekRateLimit(
      {
        prefix: "sign-in-account-fail",
        limit: cfg.limit,
        windowSeconds: cfg.windowSeconds,
      },
      emailKey(email),
    );
    const over = signal.allowed === false;
    return {
      requireCaptcha: over,
      locked: over,
      signal,
    };
  } catch (err) {
    console.error("[sign-in-account] gate failed open", err);
    return {
      requireCaptcha: false,
      locked: false,
      signal: { allowed: true, remaining: 1 },
    };
  }
}

export async function noteAccountSignInFailure(email: string): Promise<RateLimitResult> {
  try {
    const cfg = await accountRateConfig();
    return await checkRateLimit(
      {
        prefix: "sign-in-account-fail",
        limit: cfg.limit,
        windowSeconds: cfg.windowSeconds,
      },
      emailKey(email),
    );
  } catch (err) {
    console.error("[sign-in-account] failure note skipped", err);
    return { allowed: true, remaining: 1 };
  }
}