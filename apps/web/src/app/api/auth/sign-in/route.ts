/**
 * Proxy sign-in API route
 *
 * Handles email/password sign-in on the server to avoid CORS and 502 issues
 * when the browser calls Supabase directly. Session cookies are set by the
 * Supabase server client and returned in the response.
 */

import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { getSupabaseServer } from "@/lib/supabase/server";
import {
  checkSignInPasswordRateLimit,
  noteSignInPasswordFailure,
} from "@/lib/rate-limit/sign-in-password";
import { jsonRateLimited } from "@/lib/rate-limit/rate-limit-response";
import { hashIpForLog, logAuthMetric } from "@/lib/auth/auth-metrics";
import { getClientIp } from "@/lib/rate-limit/sign-in-password";
import { noteAuthAttemptAndShouldChallenge, authCaptchaConfigured } from "@/lib/auth/auth-risk";
import { verifyAuthCaptcha } from "@/lib/auth/verify-auth-captcha";
import {
  SUPABASE_CAPTCHA_CHALLENGE_MESSAGE,
  captchaTokenFromBody,
  isSupabaseCaptchaRejection,
  verifyAuthCaptchaLocally,
} from "@/lib/auth/supabase-captcha";
import {
  REMEMBER_ME_COOKIE,
  REMEMBER_ME_MAX_AGE_SECONDS,
  rememberMeCookieOptions,
} from "@/lib/auth/remember-me";
import { checkAccountSignInGate, noteAccountSignInFailure } from "@/lib/rate-limit/sign-in-account";
import { isAdminHostRequest } from "@/lib/seo/admin-host";

export async function POST(request: NextRequest) {
  const rateLimit = await checkSignInPasswordRateLimit(request);
  if (rateLimit.allowed === false) {
    return jsonRateLimited(
      "Too many sign-in attempts. Please try again later.",
      rateLimit.retryAfterSeconds ?? 60,
      "sign-in",
    );
  }

  try {
    const body = await request.json();
    const email = typeof body.email === "string" ? body.email.trim() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const rememberMe = body.remember_me === true;

    if (!email || !password) {
      return NextResponse.json(
        { error: "Email and password are required" },
        { status: 400 }
      );
    }

    const accountGate = await checkAccountSignInGate(email);
    const { requireCaptcha: ipRequiresCaptcha } = await noteAuthAttemptAndShouldChallenge(request);
    const captchaConfigured = authCaptchaConfigured();
    const captchaToken = captchaTokenFromBody(body as Record<string, unknown>);
    const verifyLocally = verifyAuthCaptchaLocally();
    const needsAppCaptcha = (accountGate.requireCaptcha || ipRequiresCaptcha) && captchaConfigured;
    // Turnstile tokens are single-use. Forward them to GoTrue unless this server
    // is explicitly verifying Turnstile itself (Supabase Auth captcha off).
    if (needsAppCaptcha && !captchaToken) {
      if (ipRequiresCaptcha) {
        logAuthMetric("auth_captcha_required", {
          route: "sign-in",
          ip_hash: hashIpForLog(getClientIp(request)),
        });
      }
      return NextResponse.json(
        { error: SUPABASE_CAPTCHA_CHALLENGE_MESSAGE, captcha_required: true },
        { status: 400 },
      );
    }
    if (needsAppCaptcha && verifyLocally) {
      const captcha = await verifyAuthCaptcha(request, body);
      if (captcha.ok === false) {
        if (ipRequiresCaptcha) {
          logAuthMetric("auth_captcha_required", {
            route: "sign-in",
            ip_hash: hashIpForLog(getClientIp(request)),
          });
        }
        return NextResponse.json(
          { error: captcha.reason, captcha_required: true },
          { status: captcha.status },
        );
      }
    } else if (accountGate.locked && !captchaConfigured) {
      return jsonRateLimited(
        "Too many sign-in attempts. Please try again later.",
        accountGate.signal.retryAfterSeconds ?? 60,
        "sign-in-account",
      );
    }

    const supabase = await getSupabaseServer(
      undefined,
      rememberMe ? { cookieMaxAgeSeconds: REMEMBER_ME_MAX_AGE_SECONDS } : undefined,
    );
    const forwardCaptcha = Boolean(captchaToken) && !verifyLocally;
    const { data, error } = await supabase.auth.signInWithPassword({
      email,
      password,
      ...(forwardCaptcha ? { options: { captchaToken } } : {}),
    });

    if (error) {
      if (isSupabaseCaptchaRejection(error.message)) {
        return NextResponse.json(
          { error: SUPABASE_CAPTCHA_CHALLENGE_MESSAGE, captcha_required: true },
          { status: 401 },
        );
      }
      const code = (error as { code?: string }).code;
      if (
        code === "email_not_confirmed" ||
        error.message.toLowerCase().includes("email not confirmed")
      ) {
        return NextResponse.json(
          {
            error:
              "Please verify your email address before logging in. Check your inbox for the verification email.",
          },
          { status: 403 }
        );
      }
      const isInvalidCreds =
        error.message.toLowerCase().includes("invalid login credentials") ||
        error.message.toLowerCase().includes("invalid credentials");
      if (isInvalidCreds) {
        await noteAccountSignInFailure(email);
        const failLimit = await noteSignInPasswordFailure(request);
        if (failLimit.allowed === false) {
          return jsonRateLimited(
            "Too many failed sign-in attempts. Please try again later.",
            failLimit.retryAfterSeconds ?? 60,
            "sign-in-fail",
          );
        }
        return NextResponse.json(
          { error: "Invalid login credentials. Please check your email and password." },
          { status: 401 },
        );
      }
      return NextResponse.json({ error: error.message }, { status: 401 });
    }

    const cookieStore = await cookies();
    const secure = process.env.NODE_ENV === "production";
    if (rememberMe) {
      cookieStore.set(REMEMBER_ME_COOKIE, "1", rememberMeCookieOptions(secure));
    } else {
      cookieStore.set(REMEMBER_ME_COOKIE, "", { ...rememberMeCookieOptions(secure), maxAge: 0 });
    }

    const adminHost = await isAdminHostRequest();
    return NextResponse.json({
      data: {
        user: data.user,
        identities: data.user?.identities ?? [],
        session:
          adminHost || !data.session
            ? null
            : {
                access_token: data.session.access_token,
                refresh_token: data.session.refresh_token,
                expires_in: data.session.expires_in,
                expires_at: data.session.expires_at,
              },
        ...(adminHost ? { session_in_cookies: true as const } : {}),
      },
    });
  } catch (e) {
    console.error("Sign-in proxy error:", e);
    return NextResponse.json(
      { error: "Sign-in failed. Please try again." },
      { status: 500 }
    );
  }
}
