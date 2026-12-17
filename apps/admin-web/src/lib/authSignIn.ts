import { getSupabaseBrowserClient } from "./supabase";

const REMOTE_SIGNOUT_MS = 2800;

/** Clear Supabase browser session without hanging on GoTrue when the network is slow. */
async function clearSupabaseSessionBounded(): Promise<void> {
  const supabase = getSupabaseBrowserClient();
  if (!supabase) return;
  try {
    await Promise.race([
      supabase.auth.signOut(),
      new Promise<void>((resolve) => {
        setTimeout(resolve, REMOTE_SIGNOUT_MS);
      }),
    ]);
  } catch {
    // non-fatal
  }
  try {
    await supabase.auth.signOut({ scope: "local" });
  } catch {
    // non-fatal
  }
}

export interface SignInCredentials {
  email: string;
  password: string;
  captchaToken?: string;
}

export class SignInCaptchaRequiredError extends Error {
  captchaRequired = true;
  constructor(message = "Complete the security check and try again.") {
    super(message);
    this.name = "SignInCaptchaRequiredError";
  }
}

/**
 * Same contract as apps/web sign-in: POST /api/auth/sign-in then setSession on Supabase client.
 */
export async function signInWithPassword({ email, password, captchaToken }: SignInCredentials) {
  const trimmedEmail = email.trim();
  const supabase = getSupabaseBrowserClient();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15_000);
  let res: Response;
  try {
    res = await fetch("/api/auth/sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: trimmedEmail,
        password,
        ...(captchaToken ? { captcha_token: captchaToken } : {}),
      }),
      credentials: "include",
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeoutId);
  }

  const json = (await res.json().catch(() => ({}))) as {
    error?: string;
    captcha_required?: boolean;
    data?: {
      session?: { access_token: string; refresh_token: string } | null;
      session_in_cookies?: boolean;
      user?: unknown;
    };
  };
  const message = typeof json?.error === "string" ? json.error : "Sign-in failed. Please try again.";
  if (!res.ok) {
    if (json?.captcha_required === true) {
      throw new SignInCaptchaRequiredError(message);
    }
    throw new Error(message);
  }

  const session = json?.data?.session;
  if (session?.access_token && session?.refresh_token && supabase) {
    try {
      await supabase.auth.setSession({
        access_token: session.access_token,
        refresh_token: session.refresh_token,
      });
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : "";
      if (errMsg.includes("Lock") && errMsg.includes("stole it")) {
        console.warn("Ignored lock error on setSession", err);
      } else {
        throw err;
      }
    }
  } else if (json?.data?.session_in_cookies && supabase) {
    const { data: sessData, error: sessErr } = await supabase.auth.getSession();
    if (sessErr || !sessData.session) {
      throw new Error("Sign-in failed. Please try again.");
    }
  }

  return json.data;
}

export async function signOut() {
  try {
    await fetch("/api/auth/sign-out", { method: "POST", credentials: "include" });
  } catch {
    // ignore network errors — local Supabase sign-out is the fallback
  }
  await clearSupabaseSessionBounded();
}