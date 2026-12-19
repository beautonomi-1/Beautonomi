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
  const lower = message.toLowerCase();
  if (lower.includes("invalid login credentials") || lower.includes("invalid_credentials")) {
    return { error: new Error("Email or password is incorrect.") };
  }
  if (lower.includes("email not confirmed") || lower.includes("email_not_confirmed")) {
    return { error: new Error("Confirm your email address, then try signing in again.") };
  }
  if (lower.includes("rate limit") || lower.includes("too many requests") || lower.includes("over_request_rate_limit")) {
    return { error: new Error("Too many attempts. Wait a moment and try again.") };
  }
  if (lower.includes("already registered") || lower.includes("user already exists")) {
    return { error: new Error("An account with this email already exists. Sign in instead.") };
  }
  if (lower.includes("password") && (lower.includes("least") || lower.includes("short") || lower.includes("weak"))) {
    return { error: new Error("Choose a stronger password and try again.") };
  }
  return { error: new Error("Could not complete this request. Check your details and try again.") };
}

/** Omit the field when empty so GoTrue is not sent a blank token. */
export function captchaAuthOption(captchaToken?: string): { captchaToken?: string } {
  const token = captchaToken?.trim();
  return token ? { captchaToken: token } : {};
}
