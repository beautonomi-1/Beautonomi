import { createClient } from "@supabase/supabase-js";
import type { SupabaseClient, User } from "@supabase/supabase-js";
import { isSupabaseCaptchaRejection } from "@/lib/auth/supabase-captcha";
import { getSupabaseAdmin } from "@/lib/supabase/admin";

function createVerifierClient(url: string, anonKey: string): SupabaseClient {
  try {
    return getSupabaseAdmin() as unknown as SupabaseClient;
  } catch {
    return createClient(url, anonKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
  }
}

/**
 * Confirms the user's password for sensitive actions (change password, deactivate, delete).
 * Tries email-based sign-in first for normal accounts, then phone for phone-primary signups.
 * Placeholder emails (`*@phone.local`) are tried after phone so phone-password users still work.
 *
 * IMPORTANT: the password check runs on a short-lived, ISOLATED Supabase client —
 * never the request-scoped client passed in. Calling `signInWithPassword` on the
 * caller's client re-authenticates and rotates its in-memory session mid-request,
 * which corrupts the session used for the subsequent privileged write on
 * bearer-token (mobile) requests. That manifested as a generic 500
 * ("Failed to deactivate account") for accounts that sign in with a password.
 */
export async function verifyCurrentPasswordForUser(
  _supabase: SupabaseClient,
  authUser: User,
  password: string,
  captchaToken?: string,
): Promise<boolean> {
  const email = authUser.email?.trim() ?? "";
  const phone = authUser.phone?.trim() ?? "";

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || url.includes("placeholder") || !anonKey || anonKey.includes("placeholder")) {
    return false;
  }

  // Throwaway client: no session persistence, no auto-refresh, no URL parsing —
  // so verifying credentials here cannot mutate the caller's session.
  // The service-role key is preferred: GoTrue skips Auth captcha for admin credentials, and a
  // single-use Turnstile token could not cover the email → phone retries below anyway.
  const verifier = createVerifierClient(url, anonKey);

  const attempt = async (
    creds: { email: string; password: string } | { phone: string; password: string },
  ): Promise<boolean> => {
    const token = captchaToken?.trim();
    const { error } = await verifier.auth.signInWithPassword({
      ...creds,
      options: token ? { captchaToken: token } : undefined,
    });
    if (error && isSupabaseCaptchaRejection(error.message)) {
      const captchaError = new Error("Complete the security check and try again.") as Error & {
        captchaRequired?: boolean;
      };
      captchaError.captchaRequired = true;
      throw captchaError;
    }
    return !error;
  };

  if (email && !email.endsWith("@phone.local")) {
    if (await attempt({ email, password })) return true;
  }

  if (phone) {
    if (await attempt({ phone, password })) return true;
  }

  if (email && email.endsWith("@phone.local")) {
    if (await attempt({ email, password })) return true;
  }

  return false;
}
