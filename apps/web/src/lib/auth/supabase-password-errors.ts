/**
 * Supabase Auth password policy errors (e.g. HaveIBeenPwned / weak_password).
 */

export function isSupabaseWeakPasswordError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: string }).code;
  if (code === "weak_password") return true;
  const message = String(
    (error as { message?: string }).message ?? (error instanceof Error ? error.message : ""),
  ).toLowerCase();
  return (
    message.includes("weak_password") ||
    message.includes("password is known to be weak") ||
    message.includes("leaked password") ||
    message.includes("data breach")
  );
}

export function supabaseWeakPasswordMessage(
  t?: (key: string) => string,
): string {
  const key = "web.login.errors.weakPassword";
  if (t) {
    const translated = t(key);
    if (translated !== key) return translated;
  }
  return "That password has appeared in a data breach. Choose a different password.";
}

export function messageFromSupabasePasswordError(
  raw: string,
  t?: (key: string) => string,
): string {
  const lower = raw.toLowerCase();
  if (
    lower.includes("weak_password") ||
    lower.includes("password is known to be weak") ||
    lower.includes("leaked password") ||
    lower.includes("data breach")
  ) {
    return supabaseWeakPasswordMessage(t);
  }
  return raw;
}