export const SUPABASE_CAPTCHA_CHALLENGE_MESSAGE =
  "Complete the security check and try again.";

export function isSupabaseCaptchaRejection(message: string | null | undefined): boolean {
  const lower = (message ?? "").toLowerCase();
  return (
    lower.includes("captcha_token") ||
    lower.includes("captcha protection") ||
    lower.includes("captcha verification")
  );
}

export function fromSupabaseAuthError(message: string): {
  error: Error;
  captchaRequired?: boolean;
} {
  if (isSupabaseCaptchaRejection(message)) {
    return {
      error: new Error(SUPABASE_CAPTCHA_CHALLENGE_MESSAGE),
      captchaRequired: true,
    };
  }
  return { error: new Error(message) };
}

/** Omit the field when empty so GoTrue is not sent a blank token. */
export function captchaAuthOption(captchaToken?: string): { captchaToken?: string } {
  const token = captchaToken?.trim();
  return token ? { captchaToken: token } : {};
}
