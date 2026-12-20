import { isSupabaseCaptchaRejection, SUPABASE_CAPTCHA_CHALLENGE_MESSAGE } from "@/lib/auth/supabase-captcha";

/** Maps Supabase Auth weak / breached-password errors for mobile UI. */
export function messageFromAuthPasswordError(raw: string): string {
  if (isSupabaseCaptchaRejection(raw)) {
    return SUPABASE_CAPTCHA_CHALLENGE_MESSAGE;
  }
  const lower = raw.toLowerCase();
  if (
    lower.includes("weak_password") ||
    lower.includes("password is known to be weak") ||
    lower.includes("leaked password") ||
    lower.includes("data breach")
  ) {
    return "That password has appeared in a data breach. Choose a different password.";
  }
  return raw;
}