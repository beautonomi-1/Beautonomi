/**
 * Supabase Auth captcha protection rejects sign-in and OTP calls that omit
 * `options.captchaToken` ("captcha protection: request disallowed (no captcha_token found)").
 * Turnstile tokens are single-use, so this API forwards the token to GoTrue instead of
 * siteverifying it first.
 *
 * Set AUTH_CAPTCHA_VERIFY_LOCALLY=1 only when Supabase Auth captcha is disabled and this
 * server should verify Turnstile itself.
 */

export const SUPABASE_CAPTCHA_CHALLENGE_MESSAGE =
  "Complete the security check and try again.";

export function captchaTokenFromBody(body: Record<string, unknown> | null | undefined): string {
  const raw = body?.captcha_token;
  return typeof raw === "string" ? raw.trim() : "";
}

export function isSupabaseCaptchaRejection(message: string | null | undefined): boolean {
  const lower = (message ?? "").toLowerCase();
  return (
    lower.includes("captcha_token") ||
    lower.includes("captcha protection") ||
    lower.includes("captcha verification")
  );
}

export function verifyAuthCaptchaLocally(): boolean {
  return process.env.AUTH_CAPTCHA_VERIFY_LOCALLY === "1";
}
