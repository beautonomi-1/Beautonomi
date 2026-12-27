import { checkRateLimit, getClientIp, type RateLimitConfig } from "./store";
import { NextResponse } from "next/server";

const ANON: RateLimitConfig = {
  prefix: "search-samples:anon",
  limit: 60,
  windowSeconds: 60,
};

export async function checkPublicSearchSamplesRateLimit(
  request: Request,
): Promise<NextResponse | null> {
  const result = await checkRateLimit(ANON, getClientIp(request));
  if (!result.allowed) {
    return NextResponse.json(
      { data: { samples: [] }, error: { code: "RATE_LIMIT_EXCEEDED", message: "Too many requests" } },
      {
        status: 429,
        headers: { "Retry-After": String(result.retryAfterSeconds ?? 60) },
      },
    );
  }
  return null;
}
