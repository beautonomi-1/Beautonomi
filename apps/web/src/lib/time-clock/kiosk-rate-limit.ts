import { checkRateLimit, getClientIp } from "@/lib/rate-limit/store";

const KIOSK_PIN_LIMIT = { prefix: "time-clock-pin", limit: 15, windowSeconds: 300 };

export async function assertKioskPinRateLimit(request: Request, providerId: string) {
  const ip = getClientIp(request);
  const key = `${providerId}:${ip}`;
  const result = await checkRateLimit(KIOSK_PIN_LIMIT, key);
  if (!result.allowed) {
    return {
      blocked: true as const,
      retryAfterSeconds: result.retryAfterSeconds ?? 60,
    };
  }
  return { blocked: false as const };
}