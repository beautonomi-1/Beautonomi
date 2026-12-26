import { router } from "expo-router";
import type { Href } from "expo-router";
import { api } from "@/lib/api-client";
import { supabase } from "@/lib/supabase/client";
import { resolvePostLoginHref } from "@/lib/post-login-href";
import { stashPostOnboardingHref } from "@/lib/post-onboarding-redirect";
import { getApiErrorCode, getHttpErrorStatus } from "@/lib/api-error";
import { isBookingReturnTo } from "@/lib/book-draft";
import { authFlowBreadcrumb, isSentryEnabled, withAuthNavigationSpan } from "@/lib/sentry";

export function isAuthRequiredApiError(err: unknown): boolean {
  const status = getHttpErrorStatus(err);
  if (status === 401) return true;
  return getApiErrorCode(err) === "AUTH_REQUIRED";
}

export async function hasSupabaseAccessToken(): Promise<boolean> {
  const { data } = await supabase.auth.getSession();
  return Boolean(data.session?.access_token);
}

/** Send the user to login and resume at `return_to` after auth (same path as checkout / shop). */
export function pushLoginWithReturnTo(returnTo: string): void {
  router.replace({
    pathname: "/(auth)/login",
    params: { return_to: returnTo },
  } as Href);
}

/** When a payment/booking API rejects the session, send the user to sign in and resume. */
export async function redirectLoginIfAuthRequired(
  returnTo: string,
  err: unknown,
): Promise<boolean> {
  if (!isAuthRequiredApiError(err)) return false;
  if (await hasSupabaseAccessToken()) return false;
  pushLoginWithReturnTo(returnTo);
  return true;
}

/**
 * After phone / email OTP / OAuth sign-in:
 * - Ensure session is persisted (iOS/Android) before navigation / API.
 * - Incomplete onboarding → home (browse allowed); stash `return_to` for post-wizard resume.
 * - Completed → deep link via `return_to` or home.
 */
export async function navigateAfterCustomerAuth(returnTo: string | string[] | undefined): Promise<void> {
  return withAuthNavigationSpan("navigate_after_customer_auth", async () => {
    await supabase.auth.getSession();

    if (isBookingReturnTo(returnTo)) {
      const href = resolvePostLoginHref(returnTo);
      if (isSentryEnabled()) {
        authFlowBreadcrumb("router_replace", {
          to: "book_resume",
          href: typeof href === "object" ? JSON.stringify(href) : String(href),
        });
      }
      router.replace(href);
      return;
    }

    let completed = false;
    try {
      const res = await api.get<{ completed?: boolean }>("/api/me/onboarding/complete");
      completed = !res.error && res.data?.completed === true;
      if (isSentryEnabled()) {
        authFlowBreadcrumb("onboarding_complete_fetch", {
          completed,
          hasError: !!res.error,
        });
      }
    } catch (e) {
      completed = false;
      if (isSentryEnabled()) {
        authFlowBreadcrumb("onboarding_complete_fetch", {
          completed: false,
          hasError: true,
          message: e instanceof Error ? e.message : String(e),
        });
      }
    }

    if (!completed) {
      await stashPostOnboardingHref(returnTo);
      if (isSentryEnabled()) {
        authFlowBreadcrumb("router_replace", { to: "home", reason: "onboarding_incomplete" });
      }
      router.replace("/(app)/(tabs)/home" as Href);
      return;
    }
    const href = resolvePostLoginHref(returnTo);
    if (isSentryEnabled()) {
      authFlowBreadcrumb("router_replace", {
        to: "app",
        href:
          typeof href === "object" ? JSON.stringify(href) : String(href),
      });
    }
    router.replace(href);
  });
}

/** Fresh email/password signups: stash deep link, then home (onboarding deferred until account actions). */
export async function navigateAfterNewCustomerSignup(returnTo: string | string[] | undefined): Promise<void> {
  return withAuthNavigationSpan("navigate_after_new_customer_signup", async () => {
    await supabase.auth.getSession();

    if (isBookingReturnTo(returnTo)) {
      const href = resolvePostLoginHref(returnTo);
      if (isSentryEnabled()) {
        authFlowBreadcrumb("router_replace", {
          to: "book_resume_signup",
          href: typeof href === "object" ? JSON.stringify(href) : String(href),
        });
      }
      router.replace(href);
      return;
    }

    await stashPostOnboardingHref(returnTo);
    if (isSentryEnabled()) {
      authFlowBreadcrumb("router_replace", { to: "home", reason: "new_signup" });
    }
    router.replace("/(app)/(tabs)/home" as Href);
  });
}
