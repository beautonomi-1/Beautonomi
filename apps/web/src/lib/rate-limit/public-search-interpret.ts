import { checkRateLimit, getClientIp, type RateLimitConfig } from "./store";
import { NextResponse } from "next/server";

const ANON: RateLimitConfig = {
  prefix: "search-interpret:anon",
  limit: 120,
  windowSeconds: 60,
};

const AUTH: RateLimitConfig = {
  prefix: "search-interpret:auth",
  limit: 240,
  windowSeconds: 60,
};

export async function checkPublicSearchInterpretRateLimit(
  request: Request,
  userId: string | undefined,
  sessionKey?: string | null,
): Promise<NextResponse | null> {
  const config = userId ? AUTH : ANON;
  const key = userId ?? `${getClientIp(request)}:${sessionKey ?? "no-session"}`;
  const result = await checkRateLimit(config, key);
  if (!result.allowed) {
    return NextResponse.json(
      { data: { interpreted: false }, error: { code: "RATE_LIMIT_EXCEEDED", message: "Too many requests" } },
      {
        status: 429,
        headers: { "Retry-After": String(result.retryAfterSeconds ?? 60) },
      },
    );
  }
  return null;
}