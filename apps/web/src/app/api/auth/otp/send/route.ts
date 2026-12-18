import { NextRequest, NextResponse } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { noteAuthAttemptAndShouldChallenge, authCaptchaConfigured } from "@/lib/auth/auth-risk";
import { verifyAuthCaptcha } from "@/lib/auth/verify-auth-captcha";
import { checkOtpSendRateLimit } from "@/lib/rate-limit/otp-send";
import { jsonRateLimited } from "@/lib/rate-limit/rate-limit-response";
import { hashIpForLog, logAuthMetric } from "@/lib/auth/auth-metrics";
import { getClientIp } from "@/lib/rate-limit/otp-send";
import { signupWalletCurrencyFromRequest } from "@/lib/auth/signup-wallet-currency";
import {
  SUPABASE_CAPTCHA_CHALLENGE_MESSAGE,
  captchaTokenFromBody,
  isSupabaseCaptchaRejection,
  verifyAuthCaptchaLocally,
} from "@/lib/auth/supabase-captcha";

const GENERIC_SEND_ERROR = "Unable to send a verification code. Please try again.";

/**
 * POST /api/auth/otp/send
 * Send email or SMS OTP. Requires Turnstile when the IP looks repeat-risky.
 */
export async function POST(request: NextRequest) {
  let body: Record<string, unknown> = {};
  try {
    const parsed = await request.json();
    if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: GENERIC_SEND_ERROR }, { status: 400 });
  }

  const email = typeof body.email === "string" ? body.email.trim() : "";
  const phone = typeof body.phone === "string" ? body.phone.trim() : "";
  if ((email && phone) || (!email && !phone)) {
    return NextResponse.json({ error: GENERIC_SEND_ERROR }, { status: 400 });
  }

  const identity = email || phone;
  const sendLimit = await checkOtpSendRateLimit(request, identity);
  if (sendLimit.allowed === false) {
    return jsonRateLimited(GENERIC_SEND_ERROR, sendLimit.retryAfterSeconds ?? 60, "otp-send");
  }

  const captchaToken = captchaTokenFromBody(body);
  const verifyLocally = verifyAuthCaptchaLocally();
  const { requireCaptcha } = await noteAuthAttemptAndShouldChallenge(request);
  if (requireCaptcha && authCaptchaConfigured() && !captchaToken) {
    logAuthMetric("auth_captcha_required", {
      route: "otp-send",
      ip_hash: hashIpForLog(getClientIp(request)),
    });
    return NextResponse.json(
      { error: SUPABASE_CAPTCHA_CHALLENGE_MESSAGE, captcha_required: true },
      { status: 400 },
    );
  }
  if (requireCaptcha && authCaptchaConfigured() && verifyLocally) {
    const captcha = await verifyAuthCaptcha(request, body);
    if (captcha.ok === false) {
      logAuthMetric("auth_captcha_required", {
        route: "otp-send",
        ip_hash: hashIpForLog(getClientIp(request)),
      });
      return NextResponse.json(
        { error: captcha.reason, captcha_required: true },
        { status: captcha.status },
      );
    }
  }

  try {
    const supabase = await getSupabaseServer(request);
    const signupCurrency = await signupWalletCurrencyFromRequest(request);
    const captchaOptions =
      captchaToken && !verifyLocally ? { captchaToken } : {};
    if (email) {
      const { error } = await supabase.auth.signInWithOtp({
        email,
        options: { shouldCreateUser: true, data: { currency: signupCurrency }, ...captchaOptions },
      });
      if (error) {
        if (isSupabaseCaptchaRejection(error.message)) {
          return NextResponse.json(
            { error: SUPABASE_CAPTCHA_CHALLENGE_MESSAGE, captcha_required: true },
            { status: 400 },
          );
        }
        return NextResponse.json({ error: GENERIC_SEND_ERROR }, { status: 400 });
      }
    } else {
      const { error } = await supabase.auth.signInWithOtp({
        phone,
        options: {
          channel: "sms",
          shouldCreateUser: true,
          data: { currency: signupCurrency },
          ...captchaOptions,
        },
      });
      if (error) {
        if (isSupabaseCaptchaRejection(error.message)) {
          return NextResponse.json(
            { error: SUPABASE_CAPTCHA_CHALLENGE_MESSAGE, captcha_required: true },
            { status: 400 },
          );
        }
        return NextResponse.json({ error: GENERIC_SEND_ERROR }, { status: 400 });
      }
    }

    return NextResponse.json({ data: { sent: true } });
  } catch {
    return NextResponse.json({ error: GENERIC_SEND_ERROR }, { status: 500 });
  }
}
