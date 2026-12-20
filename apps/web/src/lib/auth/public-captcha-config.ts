/**
 * Public Turnstile config for native apps. The site key is safe to ship;
 * the secret stays on the server / Supabase Auth dashboard.
 */
export type PublicCaptchaConfig = {
  required: boolean;
  provider: "turnstile";
  turnstile_site_key: string | null;
};

export function publicCaptchaConfig(): PublicCaptchaConfig {
  const turnstile_site_key = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY?.trim() || null;
  const secretConfigured = Boolean(
    process.env.TURNSTILE_SECRET_KEY?.trim() || process.env.HCAPTCHA_SECRET_KEY?.trim(),
  );
  return {
    required: Boolean(turnstile_site_key) || secretConfigured,
    provider: "turnstile",
    turnstile_site_key,
  };
}
