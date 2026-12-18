"use client";
import React, { useState, useEffect, useMemo } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { FaApple, FaGoogle } from "react-icons/fa6";
import { CiMail } from "react-icons/ci";
import { AlertCircle, CheckCircle2, Eye, EyeOff, Loader2 } from "lucide-react";
import { useAuth } from "@/providers/AuthProvider";
import {
  signIn as signInAuth,
  signUp as signUpAuth,
  signInWithOAuth,
  resendVerificationEmail,
  buildEmailConfirmationRedirectUrl,
} from "@/lib/supabase/auth";
import { writeSignupPhoneHandoff } from "@/lib/auth/signup-phone-handoff";
import { friendlyAuthErrorMessage } from "@/lib/auth/friendly-auth-errors";
import { OtpDigitInput } from "@/components/ui/otp-digit-input";
import {
  SUPABASE_AUTH_OTP_LENGTH,
  normalizeSupabaseAuthPhone,
  normalizeSupabaseSmsOtpToken,
  isCompleteSupabaseSmsOtp,
  SUPABASE_EMAIL_OTP_RESEND_COOLDOWN_SECONDS,
  SUPABASE_SMS_OTP_RESEND_COOLDOWN_SECONDS,
} from "@/lib/supabase/auth-sms-otp";
import { fetcher } from "@/lib/http/fetcher";
import { toast } from "sonner";
import { useTranslation } from "@beautonomi/i18n";
import { supportedLanguages, preferredLanguageFromDevice, SIGNUP_SOURCE_OPTIONS } from "@beautonomi/i18n";
import { useConfigBundle } from "@/providers/ConfigBundleProvider";
import { PLATFORM_CONTACT_HREF } from "@/lib/routes/platform-contact";
import { RADIX_SELECT_NONE } from "@/lib/ui/select-radix-sentinels";
import { PhoneInput } from "@/components/ui/phone-input";
import { isCompleteE164 } from "@/lib/phone";
import { getSocialAuthConfig } from "@/lib/social-auth-config";
import { MarketingConsentCheckbox } from "@/components/auth/MarketingConsentCheckbox";
import { AccountLinkOffer } from "@/components/auth/AccountLinkOffer";
import { sendAuthOtp, verifyAuthOtp, lookupAccountLinkMethods, AuthOtpError } from "@/lib/auth/auth-otp-client";
import { AUTH_TURNSTILE_ENABLED, AuthTurnstile } from "@/components/auth/AuthTurnstile";
import { submitMarketingConsent } from "@/lib/auth/submit-marketing-consent";
import { PENDING_MARKETING_CONSENT_KEY } from "@/lib/auth/persist-marketing-consent";

const PENDING_SIGNUP_SOURCE_KEY = "beautonomi_pending_signup_source";
const PENDING_PREFERRED_LANGUAGE_KEY = "beautonomi_pending_preferred_language";
const REFERRAL_REF_KEY = "referral_ref";

function persistReferralRef(code: string | undefined) {
  if (typeof window === "undefined" || !code?.trim()) return;
  sessionStorage.setItem(REFERRAL_REF_KEY, code.trim());
}

function resolveEffectiveReferralCode(fromProp?: string, manual?: string): string | undefined {
  const fromUrl = fromProp?.trim();
  if (fromUrl) return fromUrl;
  const typed = manual?.trim();
  if (typed) return typed;
  if (typeof window !== "undefined") {
    const stored = sessionStorage.getItem(REFERRAL_REF_KEY)?.trim();
    if (stored) return stored;
  }
  return undefined;
}

async function attachReferralIfPresent(fromProp?: string, manual?: string) {
  const code = resolveEffectiveReferralCode(fromProp, manual);
  if (!code) return;
  persistReferralRef(code);
  try {
    await fetcher.post("/api/me/referrals/attach", { referral_code: code });
  } catch {
    // Non-blocking; attribution may already be set
  }
}

interface InlineSignupFormProps {
  redirectContext?: "provider" | "customer";
  /** Optional extra work after redirect (e.g. close a parent modal). Does not replace default navigation. */
  onAuthSuccess?: () => void;
  redirectUrl?: string;
  /** Referral code from signup?ref=CODE — attached after signup for attribution */
  referralCode?: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Visible circular consent control for signup only (do not change global Checkbox defaults). */
const SIGNUP_CONSENT_CHECKBOX_CLASS =
  "mt-0.5 h-6 w-6 shrink-0 rounded-full border-2 border-gray-400 data-[state=checked]:bg-primary data-[state=checked]:border-primary";

function getPasswordStrength(pw: string): { score: number; labelKey: "passwordWeak" | "passwordFair" | "passwordGood" | "passwordStrong"; color: string } {
  let score = 0;
  if (pw.length >= 8) score++;
  if (pw.length >= 12) score++;
  if (/[A-Z]/.test(pw)) score++;
  if (/[0-9]/.test(pw)) score++;
  if (/[^A-Za-z0-9]/.test(pw)) score++;
  if (score <= 1) return { score, labelKey: "passwordWeak", color: "bg-red-500" };
  if (score <= 2) return { score, labelKey: "passwordFair", color: "bg-amber-500" };
  if (score <= 3) return { score, labelKey: "passwordGood", color: "bg-blue-500" };
  return { score, labelKey: "passwordStrong", color: "bg-green-500" };
}

export default function InlineSignupForm({ redirectContext, onAuthSuccess, redirectUrl, referralCode }: InlineSignupFormProps) {
  const router = useRouter();
  const { refreshUser, role: _contextRole, user } = useAuth();
  const { bundle: configBundle } = useConfigBundle();
  const visibleLanguages = useMemo(() => supportedLanguages, []);
  
  const [isLoading, setIsLoading] = useState(false);
  /** false = unified welcome (phone OTP + social); true = email flows */
  const [showEmailForm, setShowEmailForm] = useState(false);
  const [signupEmailMode, setSignupEmailMode] = useState<"otp" | "password">("otp");
  const [signupPhoneOtpSent, setSignupPhoneOtpSent] = useState(false);
  const [signupPhoneOtpCode, setSignupPhoneOtpCode] = useState("");
  const [sentPhoneE164Signup, setSentPhoneE164Signup] = useState("");
  const [signupEmailOtpSent, setSignupEmailOtpSent] = useState(false);
  const [signupEmailOtpCode, setSignupEmailOtpCode] = useState("");
  const [sentEmailSignupOtp, setSentEmailSignupOtp] = useState("");
  /** Resend cooldowns: SMS vs email (email spacing matches Supabase ~60s guardrails). */
  const SIGNUP_SMS_RESEND_COOLDOWN_SECONDS = SUPABASE_SMS_OTP_RESEND_COOLDOWN_SECONDS;
  const SIGNUP_EMAIL_RESEND_COOLDOWN_SECONDS = SUPABASE_EMAIL_OTP_RESEND_COOLDOWN_SECONDS;
  const [signupPhoneResendCooldown, setSignupPhoneResendCooldown] = useState(0);
  const [signupEmailResendCooldown, setSignupEmailResendCooldown] = useState(0);
  const [signupPhoneResending, setSignupPhoneResending] = useState(false);
  const [signupEmailResending, setSignupEmailResending] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [fullName, setFullName] = useState("");
  const [phone, setPhone] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [showPasswordField, setShowPasswordField] = useState(false);
  const [showResendVerification, setShowResendVerification] = useState(false);
  /** Same UX as LoginModal — replaces signup steps after email-confirmation-required signup. */
  const [awaitingEmailVerification, setAwaitingEmailVerification] = useState(false);
  const [isResendingVerification, setIsResendingVerification] = useState(false);
  /** Numeric OTP entered on the signup-confirmation step (email/password flow). */
  const [passwordSignupOtpCode, setPasswordSignupOtpCode] = useState("");
  const [isVerifyingPasswordSignupOtp, setIsVerifyingPasswordSignupOtp] = useState(false);
  const [agreeTerms, setAgreeTerms] = useState(false);
  const [marketingConsent, setMarketingConsent] = useState(false);
  const [accountLinkOffer, setAccountLinkOffer] = useState<"google" | "email" | "apple" | "phone" | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const [preferredLanguage, setPreferredLanguage] = useState(() =>
    typeof navigator !== "undefined" ? preferredLanguageFromDevice(navigator.language) : "en",
  );
  const [signupSource, setSignupSource] = useState<string | null>(null);
  const [manualReferralCode, setManualReferralCode] = useState("");
  const [showReferralInput, setShowReferralInput] = useState(false);
  const [socialAuth, setSocialAuth] = useState<{ google: boolean; apple: boolean }>({
    google: true,
    apple: true,
  });
  const [captchaToken, setCaptchaToken] = useState<string | undefined>(undefined);
  const [captchaRequired, setCaptchaRequired] = useState(AUTH_TURNSTILE_ENABLED);
  const [captchaKey, setCaptchaKey] = useState(0);
  const consumeCaptcha = () => {
    setCaptchaToken(undefined);
    setCaptchaKey((key) => key + 1);
  };

  const noteSignupOtpError = (err: unknown): boolean => {
    if (
      err != null &&
      typeof err === "object" &&
      "captchaRequired" in err &&
      (err as { captchaRequired?: boolean }).captchaRequired
    ) {
      setCaptchaRequired(true);
    }
    consumeCaptcha();
    if (err instanceof AuthOtpError && err.status === 429 && err.retryAfterSeconds) {
      toast.error(t("web.auth.bookingReturn.rateLimitWait", { seconds: err.retryAfterSeconds }));
      return true;
    }
    return false;
  };

  const { t } = useTranslation();
  const fieldClass = "bg-gray-100 border-gray-200 text-[13px] text-gray-700 placeholder:text-gray-400";
  const labelClass = "text-xs font-medium text-gray-700 mb-2 block";

  // Apply pending signup_source / preferred_language when user becomes available (e.g. after email verification)
  useEffect(() => {
    if (!user?.id || typeof window === "undefined") return;
    const pendingSource = sessionStorage.getItem(PENDING_SIGNUP_SOURCE_KEY);
    const pendingLang = sessionStorage.getItem(PENDING_PREFERRED_LANGUAGE_KEY);
    if (!pendingSource && !pendingLang) return;
    const payload: { signup_source?: string; preferred_language?: string } = {};
    if (pendingSource) payload.signup_source = pendingSource;
    if (pendingLang) payload.preferred_language = pendingLang;
    fetcher.patch("/api/me/profile", payload).then(() => {
      sessionStorage.removeItem(PENDING_SIGNUP_SOURCE_KEY);
      sessionStorage.removeItem(PENDING_PREFERRED_LANGUAGE_KEY);
    }).catch(() => {});
    const pendingConsent = sessionStorage.getItem(PENDING_MARKETING_CONSENT_KEY);
    if (pendingConsent === "1" || pendingConsent === "0") {
      void submitMarketingConsent(pendingConsent === "1");
    }
  }, [user?.id]);

  useEffect(() => {
    getSocialAuthConfig().then(setSocialAuth).catch(() => {
      setSocialAuth({ google: true, apple: true });
    });
  }, []);

  useEffect(() => {
    if (referralCode?.trim()) {
      setManualReferralCode(referralCode.trim());
      setShowReferralInput(true);
      persistReferralRef(referralCode);
    }
  }, [referralCode]);

  useEffect(() => {
    if (signupPhoneResendCooldown <= 0) return;
    const id = window.setInterval(
      () => setSignupPhoneResendCooldown((s) => (s > 0 ? s - 1 : 0)),
      1000,
    );
    return () => window.clearInterval(id);
  }, [signupPhoneResendCooldown]);

  useEffect(() => {
    if (signupEmailResendCooldown <= 0) return;
    const id = window.setInterval(
      () => setSignupEmailResendCooldown((s) => (s > 0 ? s - 1 : 0)),
      1000,
    );
    return () => window.clearInterval(id);
  }, [signupEmailResendCooldown]);

  // §QA 2026-05: when the user becomes authenticated (e.g. OAuth round-trip lands
  // back on /signup, or the session loads after refresh), forward them to the right
  // onboarding destination instead of leaving them stranded on the signup form.
  useEffect(() => {
    if (!user) return;
    if (onAuthSuccess) {
      const t = setTimeout(() => onAuthSuccess(), 300);
      return () => clearTimeout(t);
    }
    const target =
      redirectUrl && redirectUrl.startsWith("/") && !redirectUrl.startsWith("//")
        ? redirectUrl
        : redirectContext === "provider"
          ? "/provider/onboarding"
          : "/onboarding";
    router.replace(target);
  }, [user, onAuthSuccess, redirectContext, redirectUrl, router]);

  // After login/signup: attach referral if ref was stored (e.g. from email verification return)
  useEffect(() => {
    if (!user?.id || typeof window === "undefined") return;
    const storedRef = sessionStorage.getItem("referral_ref");
    if (!storedRef?.trim()) return;
    sessionStorage.removeItem("referral_ref");
    fetcher.post("/api/me/referrals/attach", { referral_code: storedRef.trim() }).catch(() => {});
  }, [user?.id]);

  const handleEmailContinue = () => {
    setAwaitingEmailVerification(false);
    setError(null);
    if (!email?.trim()) {
      setError(t("web.auth.inlineSignup.emailRequired"));
      return;
    }
    if (!EMAIL_RE.test(email.trim())) {
      setError(t("web.auth.inlineSignup.invalidEmail"));
      return;
    }
    setShowPasswordField(true);
  };

  const handleEmailAuth = async () => {
    setError(null);
    setShowResendVerification(false);

    const trimmedEmail = email.trim();
    const trimmedPassword = password.trim();

    if (!trimmedEmail) {
      setError(t("web.auth.inlineSignup.emailRequired"));
      return;
    }
    if (!EMAIL_RE.test(trimmedEmail)) {
      setError(t("web.auth.inlineSignup.invalidEmail"));
      return;
    }
    if (!trimmedPassword) {
      setError(t("web.auth.inlineSignup.passwordRequired"));
      return;
    }
    if (trimmedPassword.length < 8) {
      setError(t("web.auth.inlineSignup.passwordMinLength"));
      return;
    }
    const strength = getPasswordStrength(trimmedPassword);
    if (strength.score < 2) {
      setError(t("web.auth.inlineSignup.passwordTooWeak"));
      return;
    }
    if (!agreeTerms) {
      setError(
        t("web.auth.inlineSignup.agreeTermsRequired")
      );
      return;
    }
    if (phone?.trim() && !isCompleteE164(phone)) {
      setError(t("web.auth.inlineSignup.invalidPhoneOrClear"));
      return;
    }

    setIsLoading(true);
    setError(null);
    setShowResendVerification(false);

    if (resolveEffectiveReferralCode(referralCode, manualReferralCode) && typeof window !== "undefined") {
      persistReferralRef(resolveEffectiveReferralCode(referralCode, manualReferralCode));
    }

    try {

      const userRole = redirectContext === "provider" ? "provider_owner" : "customer";

      const signupResult = await signUpAuth({
        email: trimmedEmail,
        password: trimmedPassword,
        fullName: fullName?.trim() || undefined,
        phone: phone?.trim() && isCompleteE164(phone) ? phone.trim() : undefined,
        role: userRole,
        emailRedirectTo: buildEmailConfirmationRedirectUrl({ redirectContext, redirectUrl }),
        captchaToken,
      });
      consumeCaptcha();

      if (signupResult?.session) {
        toast.success(t("web.auth.inlineSignup.accountCreated"));
        await refreshUser();
        try {
          await fetcher.patch("/api/me/profile", {
            signup_source: signupSource || undefined,
            preferred_language: preferredLanguage,
          });
        } catch {
          // Non-blocking
        }
        await attachReferralIfPresent(referralCode, manualReferralCode);
        await submitMarketingConsent(marketingConsent);
        await new Promise(resolve => setTimeout(resolve, 300));

        if (redirectContext === "provider") {
          router.push("/provider/onboarding");
        } else if (redirectUrl) {
          router.push(redirectUrl);
        } else {
          router.push("/onboarding");
        }
        onAuthSuccess?.();
      } else if (signupResult?.user) {
        try {
          const loginResult = await signInAuth({ email: trimmedEmail, password: trimmedPassword });
          
          if (loginResult?.session) {
            toast.success(t("web.auth.inlineSignup.accountCreated"));
            await refreshUser();
            try {
              await fetcher.patch("/api/me/profile", {
                signup_source: signupSource || undefined,
                preferred_language: preferredLanguage,
              });
            } catch {
              // Non-blocking
            }
            await attachReferralIfPresent(referralCode, manualReferralCode);
            await submitMarketingConsent(marketingConsent);
            await new Promise(resolve => setTimeout(resolve, 300));

            if (redirectContext === "provider") {
              router.push("/provider/onboarding");
            } else if (redirectUrl) {
              router.push(redirectUrl);
            } else {
              router.push("/onboarding");
            }
            onAuthSuccess?.();
          } else {
            throw new Error(t("web.auth.inlineSignup.emailVerificationRequired"));
          }
        } catch (loginError: any) {
          console.log("Auto-login after signup failed, email verification is required:", loginError);
          if (typeof window !== "undefined") {
            if (signupSource) sessionStorage.setItem(PENDING_SIGNUP_SOURCE_KEY, signupSource);
            sessionStorage.setItem(PENDING_PREFERRED_LANGUAGE_KEY, preferredLanguage);
            sessionStorage.setItem(PENDING_MARKETING_CONSENT_KEY, marketingConsent ? "1" : "0");
          }
          setPassword("");
          setShowPasswordField(false);
          setShowResendVerification(true);
          setError(null);
          setPasswordSignupOtpCode("");
          setSignupEmailResendCooldown(SIGNUP_EMAIL_RESEND_COOLDOWN_SECONDS);
          setAwaitingEmailVerification(true);
          toast.success(
            "We sent a verification code to your email — enter it below to finish signing up.",
            { duration: 4500 },
          );
        }
      } else {
        throw new Error(t("web.auth.inlineSignup.createAccountFailed"));
      }
    } catch (error: any) {
      console.error("Auth error:", error);
      if (error?.captchaRequired) {
        setCaptchaRequired(true);
      }
      consumeCaptcha();
      const errorMessage = friendlyAuthErrorMessage(
        error.message || t("web.auth.inlineSignup.authFailed"),
        "email",
        t,
      );
      const lowerErrorMessage = errorMessage.toLowerCase();
      
      if (lowerErrorMessage.includes("email not confirmed") || 
          lowerErrorMessage.includes("email_not_confirmed") ||
          lowerErrorMessage.includes("verify your email")) {
        setError(t("web.auth.inlineSignup.verifyEmailBeforeLogin"));
        setShowResendVerification(true);
      } else if (lowerErrorMessage.includes("invalid login credentials") || 
                 lowerErrorMessage.includes("invalid credentials")) {
        setError(t("web.auth.inlineSignup.invalidCredentials"));
        setShowResendVerification(true);
      } else if (
        lowerErrorMessage.includes("already registered") ||
        lowerErrorMessage.includes("user already") ||
        lowerErrorMessage.includes("already exists")
      ) {
        try {
          await fetcher.post("/api/auth/claim/start", { email: trimmedEmail });
          const link = await lookupAccountLinkMethods(trimmedEmail);
          setAccountLinkOffer(link.offer);
          setError(
            link.offer
              ? t("web.auth.inlineSignup.emailAlreadyRegistered")
              : t("web.auth.inlineSignup.claimAccountInbox"),
          );
          toast.success(t("web.auth.inlineSignup.checkEmailToClaim"));
        } catch {
          setError(errorMessage);
          toast.error(errorMessage);
        }
      } else {
        setError(errorMessage);
        if (lowerErrorMessage.includes("email")) {
          setShowResendVerification(true);
        } else {
          setShowResendVerification(false);
        }
      }
      toast.error(errorMessage);
    } finally {
      setIsLoading(false);
    }
  };

  const handleResendVerification = async () => {
    if (
      captchaRequired &&
      Boolean(process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY) &&
      !captchaToken
    ) {
      return;
    }
    if (!email) {
      toast.error(t("web.auth.inlineSignup.enterEmailFirst"));
      return;
    }
    if (signupEmailResendCooldown > 0) return;

    setIsResendingVerification(true);
    try {
      await resendVerificationEmail(
        email.trim(),
        buildEmailConfirmationRedirectUrl({ redirectContext, redirectUrl }),
        captchaToken,
      );
      consumeCaptcha();
      toast.success(t("web.auth.inlineSignup.verificationEmailSent"));
      setSignupEmailResendCooldown(SIGNUP_EMAIL_RESEND_COOLDOWN_SECONDS);
      setShowResendVerification(false);
    } catch (error: any) {
      console.error("Error resending verification email:", error);
      if (error?.captchaRequired) {
        setCaptchaRequired(true);
      }
      consumeCaptcha();
      const errorMessage = error.message || t("web.auth.inlineSignup.sendVerificationFailed");
      const lowerError = errorMessage.toLowerCase();
      if (lowerError.includes("user not found") || 
          lowerError.includes("email not found") ||
          lowerError.includes("no user found")) {
        toast.error(t("web.auth.inlineSignup.noAccountForEmail"));
      } else if (lowerError.includes("already verified") || 
                 lowerError.includes("email already confirmed")) {
        toast.error(t("web.auth.inlineSignup.emailAlreadyVerified"));
        setShowResendVerification(false);
      } else {
        toast.error(errorMessage + t("web.auth.inlineSignup.tryAgainSuffix"));
      }
    } finally {
      setIsResendingVerification(false);
    }
  };

  /**
   * Verify the numeric OTP from the Supabase "Confirm signup" email and continue onboarding —
   * replaces the previous click-the-link-and-come-back step for email/password signup.
   */
  const handleVerifyPasswordSignupOtp = async (codeOverride?: string) => {
    const token = normalizeSupabaseSmsOtpToken(codeOverride ?? passwordSignupOtpCode);
    const trimmedEmail = email.trim();
    if (!trimmedEmail || !isCompleteSupabaseSmsOtp(token)) return;
    setIsVerifyingPasswordSignupOtp(true);
    setError(null);
    try {
      await verifyAuthOtp({ email: trimmedEmail, token, type: "signup" });
      toast.success(t("web.auth.inlineSignup.emailVerifiedWelcome"));
      setAwaitingEmailVerification(false);
      setShowResendVerification(false);
      setPasswordSignupOtpCode("");
      await finishOtpSignupSession();
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : t("web.auth.inlineSignup.invalidOrExpiredCode");
      setError(msg);
      toast.error(msg);
    } finally {
      setIsVerifyingPasswordSignupOtp(false);
    }
  };

  const finishOtpSignupSession = async (opts?: { verifiedPhoneE164?: string }) => {
    await refreshUser();
    try {
      await fetcher.patch("/api/me/profile", {
        signup_source: signupSource || undefined,
        preferred_language: preferredLanguage,
      });
    } catch {
      // Non-blocking
    }
    await attachReferralIfPresent(referralCode, manualReferralCode);
    await submitMarketingConsent(marketingConsent);
    if (opts?.verifiedPhoneE164) {
      writeSignupPhoneHandoff(opts.verifiedPhoneE164);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    if (redirectContext === "provider") {
      router.push("/provider/onboarding");
    } else if (redirectUrl) {
      router.push(redirectUrl);
    } else {
      router.push("/onboarding");
    }
    onAuthSuccess?.();
  };

  const handlePhoneSendSignupOtp = async () => {
    setError(null);
    if (!agreeTerms) {
      setError(
        t("web.auth.inlineSignup.agreeTermsRequired"),
      );
      return;
    }
    const trimmed = phone.replace(/\s/g, "").trim();
    if (!isCompleteE164(trimmed)) {
      setError(t("web.auth.inlineSignup.validPhoneWithCountry"));
      return;
    }
    setIsLoading(true);
    try {
      const normalized = normalizeSupabaseAuthPhone(trimmed);
      await sendAuthOtp({ phone: normalized, captchaToken });
      consumeCaptcha();
      setSentPhoneE164Signup(normalized);
      setSignupPhoneOtpSent(true);
      setSignupPhoneOtpCode("");
      setSignupPhoneResendCooldown(SIGNUP_SMS_RESEND_COOLDOWN_SECONDS);
      toast.success(t("web.auth.inlineSignup.checkPhoneForCode"));
    } catch (e: unknown) {
      if (noteSignupOtpError(e)) return;
      const msg = e instanceof Error ? e.message : t("web.auth.inlineSignup.sendCodeFailed");
      setError(msg);
      toast.error(msg);
    } finally {
      setIsLoading(false);
    }
  };

  const handleResendPhoneSignupOtp = async () => {
    if (!sentPhoneE164Signup || signupPhoneResendCooldown > 0) return;
    setSignupPhoneResending(true);
    setError(null);
    try {
      await sendAuthOtp({ phone: sentPhoneE164Signup, captchaToken });
      consumeCaptcha();
      setSignupPhoneOtpCode("");
      setSignupPhoneResendCooldown(SIGNUP_SMS_RESEND_COOLDOWN_SECONDS);
      toast.success(t("web.auth.inlineSignup.newCodeSent"));
    } catch (e: unknown) {
      if (noteSignupOtpError(e)) return;
      const msg = e instanceof Error ? e.message : t("web.auth.inlineSignup.resendCodeFailed");
      setError(msg);
      toast.error(msg);
    } finally {
      setSignupPhoneResending(false);
    }
  };

  const handleResendEmailSignupOtp = async () => {
    if (!sentEmailSignupOtp || signupEmailResendCooldown > 0) return;
    setSignupEmailResending(true);
    setError(null);
    try {
      await sendAuthOtp({ email: sentEmailSignupOtp, captchaToken });
      consumeCaptcha();
      setSignupEmailOtpCode("");
      setSignupEmailResendCooldown(SIGNUP_EMAIL_RESEND_COOLDOWN_SECONDS);
      toast.success(t("web.auth.inlineSignup.newCodeSent"));
    } catch (e: unknown) {
      if (noteSignupOtpError(e)) return;
      const msg = e instanceof Error ? e.message : t("web.auth.inlineSignup.resendCodeFailed");
      setError(msg);
      toast.error(msg);
    } finally {
      setSignupEmailResending(false);
    }
  };

  const handleVerifyPhoneSignupOtp = async (codeOverride?: string) => {
    const token = normalizeSupabaseSmsOtpToken(codeOverride ?? signupPhoneOtpCode);
    if (!sentPhoneE164Signup || !isCompleteSupabaseSmsOtp(token)) return;
    setIsLoading(true);
    setError(null);
    try {
      await verifyAuthOtp({ phone: sentPhoneE164Signup, token, type: "sms" });
      toast.success(t("web.auth.inlineSignup.accountReady"));
      await finishOtpSignupSession({ verifiedPhoneE164: sentPhoneE164Signup });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : t("web.auth.inlineSignup.invalidCode");
      setError(msg);
      toast.error(msg);
    } finally {
      setIsLoading(false);
    }
  };

  const handleEmailSendSignupOtp = async () => {
    setError(null);
    if (!agreeTerms) {
      setError(
        t("web.auth.inlineSignup.agreeTermsRequired"),
      );
      return;
    }
    const trimmedEmail = email.trim();
    if (!trimmedEmail || !EMAIL_RE.test(trimmedEmail)) {
      setError(t("web.auth.inlineSignup.invalidEmail"));
      return;
    }
    setIsLoading(true);
    try {
      await sendAuthOtp({ email: trimmedEmail, captchaToken });
      consumeCaptcha();
      setSentEmailSignupOtp(trimmedEmail);
      setSignupEmailOtpSent(true);
      setSignupEmailOtpCode("");
      setSignupEmailResendCooldown(SIGNUP_EMAIL_RESEND_COOLDOWN_SECONDS);
      toast.success(t("web.auth.inlineSignup.checkEmailForCode"));
    } catch (e: unknown) {
      if (noteSignupOtpError(e)) return;
      const msg = e instanceof Error ? e.message : t("web.auth.inlineSignup.sendEmailCodeFailed");
      setError(msg);
      toast.error(msg);
    } finally {
      setIsLoading(false);
    }
  };

  const handleVerifyEmailSignupOtp = async (codeOverride?: string) => {
    const token = normalizeSupabaseSmsOtpToken(codeOverride ?? signupEmailOtpCode);
    if (!sentEmailSignupOtp || !isCompleteSupabaseSmsOtp(token)) return;
    setIsLoading(true);
    setError(null);
    try {
      await verifyAuthOtp({ email: sentEmailSignupOtp, token, type: "email" });
      toast.success(t("web.auth.inlineSignup.accountReady"));
      await finishOtpSignupSession();
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : t("web.auth.inlineSignup.invalidCode");
      setError(msg);
      toast.error(msg);
    } finally {
      setIsLoading(false);
    }
  };

  const handleSocialOAuth = async (provider: "google" | "apple") => {
    if (!agreeTerms) {
      setError(
        t("web.auth.inlineSignup.agreeTermsRequired"),
      );
      return;
    }
    setIsLoading(true);
    setError(null);
    if (typeof window !== "undefined") {
      sessionStorage.setItem(PENDING_MARKETING_CONSENT_KEY, marketingConsent ? "1" : "0");
    }

    try {
      // Route OAuth through the dedicated /auth/callback handler so the server can
      // exchange the code, persist the session via cookies, and forward the user to
      // the correct onboarding destination based on persona. Returning to
      // /signup?type=... lands the user on the same form with an active session
      // but no redirect — the previous behaviour silently stranded users.
      const origin = typeof window !== "undefined" ? window.location.origin : "";
      const next =
        redirectUrl && redirectUrl.startsWith("/") && !redirectUrl.startsWith("//")
          ? redirectUrl
          : redirectContext === "provider"
            ? "/provider/onboarding"
            : "/onboarding";
      const callbackUrl = `${origin}/auth/callback?next=${encodeURIComponent(next)}`;
      await signInWithOAuth(provider, callbackUrl);
      toast.info(
        provider === "google" ? t("web.auth.inlineSignup.redirectingGoogle") : t("web.auth.inlineSignup.redirectingApple"),
      );
    } catch (error: any) {
      console.error("OAuth error:", error);
      const label = provider === "google" ? t("web.auth.inlineSignup.google") : t("web.auth.inlineSignup.apple");
      setError(error.message || t("web.auth.inlineSignup.signInWithFailed", { label }));
      toast.error(error.message || t("web.auth.inlineSignup.signInWithFailed", { label }));
      setIsLoading(false);
    }
  };

  const signInHref = redirectContext === "provider" ? "/provider" : "/login";

  return (
    <div className="w-full">
      {showEmailForm && awaitingEmailVerification ? (
        <>
          <h2 className="text-xl sm:text-2xl font-bold mb-2">{t("web.auth.inlineSignup.checkYourEmail")}</h2>
          <p className="text-sm text-gray-500 mb-6 sm:mb-8">{t("web.auth.inlineSignup.confirmAddressToContinue")}</p>
        </>
      ) : (
        <h2 className="text-xl sm:text-2xl font-bold mb-6 sm:mb-8">{t("web.auth.inlineSignup.welcome")}</h2>
      )}
      {!awaitingEmailVerification && (
        <p className="text-sm text-gray-500 mb-4 -mt-2">
          {t("web.auth.inlineSignup.createAccountHint")}
        </p>
      )}

      {/* Error Message */}
      {error && !awaitingEmailVerification && (
        <div className="mb-4 p-3 bg-red-50 border border-red-200 rounded-lg">
          <div className="flex items-start gap-2">
            <AlertCircle className="h-5 w-5 text-red-600 flex-shrink-0 mt-0.5" />
            <div className="flex-1">
              <p className="text-sm text-red-600">{error}</p>
              {showResendVerification && (
                <div className="mt-2">
                  <p className="text-xs text-gray-600 mb-1">
                    {t("web.auth.inlineSignup.haventVerifiedEmail")}
                  </p>
                  <button
                    onClick={handleResendVerification}
                    disabled={isResendingVerification}
                    className="text-sm text-blue-600 underline hover:text-blue-800 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {isResendingVerification ? t("web.auth.inlineSignup.sending") : t("web.auth.inlineSignup.resendVerificationEmail")}
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {captchaRequired && !awaitingEmailVerification ? (
        <div className="mb-4">
          <AuthTurnstile key={captchaKey} onToken={setCaptchaToken} />
        </div>
      ) : null}

      {/* Unified welcome — phone OTP, social, email code */}
      {!showEmailForm && !awaitingEmailVerification && (
        <>
          {(showReferralInput || manualReferralCode || referralCode) ? (
            <div className="mb-4">
              <Label htmlFor="signup-referral-code" className={labelClass}>
                {t("web.auth.inlineSignup.referralCode")} <span className="text-gray-400 font-normal">{t("web.auth.inlineSignup.optional")}</span>
              </Label>
              <Input
                id="signup-referral-code"
                value={manualReferralCode}
                onChange={(e) => {
                  const next = e.target.value.toUpperCase().replace(/\s/g, "");
                  setManualReferralCode(next);
                  persistReferralRef(next);
                }}
                placeholder={t("web.auth.inlineSignup.referralPlaceholder")}
                className={fieldClass}
                autoCapitalize="characters"
                autoComplete="off"
              />
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setShowReferralInput(true)}
              className="mb-4 text-sm text-primary font-medium hover:underline"
            >
              {t("web.auth.inlineSignup.haveReferralCode")}
            </button>
          )}

          {!agreeTerms && (
            <p className="text-xs text-gray-600 mb-3" aria-live="polite">
              {t("web.auth.inlineSignup.tickBoxToContinue")}
            </p>
          )}
          <div className="mb-4 flex items-start gap-3">
            <Checkbox
              id="signup-agree-terms-unified"
              checked={agreeTerms}
              onCheckedChange={(c) => setAgreeTerms(c === true)}
              className={SIGNUP_CONSENT_CHECKBOX_CLASS}
              aria-describedby="signup-terms-unified-text"
            />
            <label htmlFor="signup-agree-terms-unified" id="signup-terms-unified-text" className="text-xs text-gray-600 cursor-pointer leading-relaxed">
              {t("web.auth.inlineSignup.agreePrefix")}{" "}
              <Link href="/terms-and-condition" className="text-primary font-medium underline hover:no-underline" target="_blank" rel="noopener noreferrer">
                {t("web.auth.inlineSignup.termsOfService")}
              </Link>{" "}
              {t("web.auth.inlineSignup.and")}{" "}
              <Link href="/privacy-policy" className="text-primary font-medium underline hover:no-underline" target="_blank" rel="noopener noreferrer">
                {t("web.auth.inlineSignup.privacyPolicy")}
              </Link>
              .
            </label>
          </div>
          <MarketingConsentCheckbox
            id="signup-marketing-unified"
            checked={marketingConsent}
            onCheckedChange={setMarketingConsent}
          />

          {socialAuth.google && (
            <Button
              variant="outline"
              className="w-full mb-3 flex items-center justify-start gap-3 px-4 h-12 hover:bg-gray-50 border-gray-300 text-base"
              onClick={() => void handleSocialOAuth("google")}
              disabled={isLoading || !agreeTerms}
            >
              <FaGoogle className="text-lg" />
              <span>{t("auth.continueWithGoogle")}</span>
            </Button>
          )}
          {socialAuth.apple && (
            <Button
              variant="outline"
              className="w-full mb-3 flex items-center justify-start gap-3 px-4 h-12 hover:bg-gray-50 border-gray-300 text-base"
              onClick={() => void handleSocialOAuth("apple")}
              disabled={isLoading || !agreeTerms}
            >
              <FaApple className="text-lg" />
              <span>{t("auth.continueWithApple")}</span>
            </Button>
          )}

          <div className="flex items-center my-6">
            <div className="flex-grow border-t border-gray-300" />
            <span className="flex-shrink mx-4 text-sm text-gray-600">{t("web.auth.inlineSignup.or")}</span>
            <div className="flex-grow border-t border-gray-300" />
          </div>

          {!signupPhoneOtpSent ? (
            <>
              <div className="mb-4">
                <PhoneInput
                  inputId="inline-signup-phone"
                  label={t("web.auth.inlineSignup.phoneNumber")}
                  value={phone}
                  onChange={setPhone}
                  placeholder={t("web.auth.inlineSignup.phonePlaceholder")}
                  required
                />
              </div>
              <p className="text-xs text-gray-600 mb-4">
                {t("web.auth.inlineSignup.smsCodeHint", { digits: SUPABASE_AUTH_OTP_LENGTH })}{" "}
                <Link href="/privacy-policy" className="font-semibold underline hover:text-primary">
                  {t("web.auth.inlineSignup.privacyPolicy")}
                </Link>
              </p>
              <Button
                className="w-full bg-gradient-to-r from-primary to-primary-hover hover:from-primary-hover hover:to-primary text-white h-12 text-base font-medium mb-4"
                onClick={() => void handlePhoneSendSignupOtp()}
                disabled={isLoading || !agreeTerms}
              >
{isLoading ? t("web.auth.inlineSignup.sendingEllipsis") : t("web.auth.inlineSignup.textMeACode")}
              </Button>
            </>
          ) : (
            <div className="space-y-4 mb-4">
              <p className="text-sm text-gray-600">
                {t("web.auth.inlineSignup.enterCodeSentTo", { digits: SUPABASE_AUTH_OTP_LENGTH })}{" "}
                <span className="font-semibold text-gray-900">{sentPhoneE164Signup}</span>
              </p>
              <OtpDigitInput
                value={signupPhoneOtpCode}
                onChange={setSignupPhoneOtpCode}
                onComplete={(code) => {
                  if (!isLoading && isCompleteSupabaseSmsOtp(code)) void handleVerifyPhoneSignupOtp(code);
                }}
                disabled={isLoading}
                autoFocus
                label={t("web.auth.inlineSignup.phoneOtpLabel")}
                length={SUPABASE_AUTH_OTP_LENGTH}
              />
              <div className="flex items-center justify-end text-xs">
                <button
                  type="button"
                  onClick={() => void handleResendPhoneSignupOtp()}
                  disabled={signupPhoneResending || isLoading || signupPhoneResendCooldown > 0}
                  className="font-medium text-primary hover:underline disabled:opacity-50 disabled:no-underline"
                >
                  {signupPhoneResending
                    ? t("web.auth.inlineSignup.resending")
                    : signupPhoneResendCooldown > 0
                      ? t("web.auth.inlineSignup.resendInSeconds", { seconds: signupPhoneResendCooldown })
                      : t("web.auth.inlineSignup.resendCode")}
                </button>
              </div>
              <Button
                className="w-full bg-gradient-to-r from-primary to-primary-hover hover:from-primary-hover hover:to-primary text-white h-12 text-base font-medium"
                onClick={() => void handleVerifyPhoneSignupOtp()}
                disabled={isLoading || !isCompleteSupabaseSmsOtp(signupPhoneOtpCode)}
              >
{isLoading ? t("web.auth.inlineSignup.verifying") : t("web.auth.inlineSignup.verifyAndContinue")}
              </Button>
              <button
                type="button"
                className="w-full text-sm text-gray-500 hover:text-gray-700"
                onClick={() => {
                  setSignupPhoneOtpSent(false);
                  setSignupPhoneOtpCode("");
                  setSentPhoneE164Signup("");
                  setSignupPhoneResendCooldown(0);
                  setError(null);
                }}
              >
                {t("web.auth.inlineSignup.useDifferentNumber")}
              </button>
            </div>
          )}

          <div className="flex items-center my-6">
            <div className="flex-grow border-t border-gray-300" />
            <span className="flex-shrink mx-4 text-sm text-gray-600">{t("web.auth.inlineSignup.or")}</span>
            <div className="flex-grow border-t border-gray-300" />
          </div>
          <Button
            variant="outline"
            className="w-full mb-3 flex items-center justify-start gap-3 px-4 h-12 hover:bg-gray-50 border-gray-300 text-base"
            onClick={() => {
              setShowEmailForm(true);
              setSignupEmailMode("otp");
              setSignupEmailOtpSent(false);
              setSignupEmailOtpCode("");
              setSentEmailSignupOtp("");
              setError(null);
            }}
            disabled={isLoading || !agreeTerms}
          >
            <CiMail className="text-lg" />
            <span>{t("web.auth.inlineSignup.continueWithEmailCode")}</span>
          </Button>
          <Button
            variant="outline"
            className="w-full mb-3 flex items-center justify-start gap-3 px-4 h-12 hover:bg-gray-50 border-gray-300 text-base"
            onClick={() => {
              setShowEmailForm(true);
              setSignupEmailMode("password");
              setShowPasswordField(false);
              setSignupEmailOtpSent(false);
              setError(null);
            }}
            disabled={isLoading || !agreeTerms}
          >
            <span>{t("web.auth.inlineSignup.signUpWithEmailPassword")}</span>
          </Button>
          <div className="text-center mt-6">
            <button
              type="button"
              onClick={() => {
                window.open(PLATFORM_CONTACT_HREF, "_blank");
              }}
              className="text-sm text-gray-600 hover:text-gray-900 underline"
            >
              {t("web.auth.inlineSignup.needHelp")}
            </button>
          </div>
        </>
      )}

      {showEmailForm && awaitingEmailVerification && (
        <div className="rounded-2xl border border-emerald-100 bg-emerald-50/70 px-4 py-7 sm:px-6 sm:py-8 mb-6">
          <div className="mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-full bg-emerald-100">
            <CheckCircle2 className="h-8 w-8 text-emerald-600" aria-hidden />
          </div>
          <p className="text-center text-[15px] font-semibold text-gray-900 mb-2">{t("web.auth.inlineSignup.verifyYourEmail")}</p>
          <p className="text-center text-[13px] leading-relaxed text-gray-600 mb-4">
            {t("web.auth.inlineSignup.sentCodeTo", { digits: SUPABASE_AUTH_OTP_LENGTH })}
          </p>
          <p className="text-center text-sm font-semibold text-gray-900 break-all mb-5 px-1">{email.trim()}</p>
          <p className="text-[13px] leading-relaxed text-gray-600 mb-5 text-center">
            {redirectContext === "provider"
              ? t("web.auth.inlineSignup.enterCodeToFinishProvider")
              : t("web.auth.inlineSignup.enterCodeToFinish")}
          </p>
          <OtpDigitInput
            value={passwordSignupOtpCode}
            onChange={(v) => {
              setPasswordSignupOtpCode(v);
              if (error) setError(null);
            }}
            onComplete={(code) => {
              if (!isVerifyingPasswordSignupOtp && isCompleteSupabaseSmsOtp(code)) {
                void handleVerifyPasswordSignupOtp(code);
              }
            }}
            disabled={isVerifyingPasswordSignupOtp}
            autoFocus
            label={t("web.auth.inlineSignup.signupOtpLabel")}
            length={SUPABASE_AUTH_OTP_LENGTH}
            className="mb-4"
          />
          {error && (
            <p className="mb-4 text-center text-xs text-red-600" role="alert">
              {error}
            </p>
          )}
          {captchaRequired ? (
            <div className="mb-4">
              <AuthTurnstile key={captchaKey} onToken={setCaptchaToken} />
            </div>
          ) : null}
          <div className="flex flex-col gap-3">
            <Button
              type="button"
              className="inline-flex w-full rounded-2xl bg-gradient-to-r from-primary to-primary-hover text-white min-h-[48px] text-[15px] font-semibold shadow-lg shadow-pink-200/40"
              onClick={() => void handleVerifyPasswordSignupOtp()}
              disabled={isVerifyingPasswordSignupOtp || !isCompleteSupabaseSmsOtp(passwordSignupOtpCode)}
              aria-busy={isVerifyingPasswordSignupOtp}
            >
              {isVerifyingPasswordSignupOtp ? (
                <>
                  <Loader2 className="me-2 h-4 w-4 animate-spin inline" aria-hidden />
                  {t("web.auth.inlineSignup.verifying")}
                </>
              ) : (
                t("web.auth.inlineSignup.verifyAndContinue")
              )}
            </Button>
            <Button
              type="button"
              variant="outline"
              className="w-full rounded-2xl border-emerald-200 bg-white min-h-[48px] text-[15px] font-semibold"
              onClick={() => void handleResendVerification()}
              disabled={isResendingVerification || !email.trim() || signupEmailResendCooldown > 0}
            >
              {isResendingVerification ? (
                <>
                  <Loader2 className="me-2 h-4 w-4 animate-spin inline" aria-hidden />
                  {t("web.auth.inlineSignup.sendingEllipsis")}
                </>
              ) : signupEmailResendCooldown > 0 ? (
                t("web.auth.inlineSignup.resendCodeInSeconds", { seconds: signupEmailResendCooldown })
              ) : (
                t("web.auth.inlineSignup.resendVerificationCode")
              )}
            </Button>
            <button
              type="button"
              className="w-full py-3 text-[15px] text-gray-600 hover:text-gray-900 font-medium rounded-xl active:bg-gray-100"
              onClick={() => {
                setAwaitingEmailVerification(false);
                setShowPasswordField(false);
                setPassword("");
                setPasswordSignupOtpCode("");
                setError(null);
                setShowResendVerification(false);
              }}
            >
              {t("web.auth.inlineSignup.wrongEmailGoBack")}
            </button>
            <p className="mt-1 text-center text-[11px] leading-relaxed text-gray-500">
              {t("web.auth.inlineSignup.noCodeHintBefore")}{" "}
              <code className="text-[10px]">{"{{ .Token }}"}</code>
              {t("web.auth.inlineSignup.noCodeHintAfter")}{" "}
              <Link href={signInHref} className="text-primary underline font-medium">
                {t("web.auth.inlineSignup.signIn")}
              </Link>{" "}
              {t("web.auth.inlineSignup.noCodeHintEnd")}
            </p>
          </div>
        </div>
      )}

      {/* Email code signup */}
      {showEmailForm && signupEmailMode === "otp" && !awaitingEmailVerification && (
        <>
          <button
            type="button"
            className="mb-4 text-sm font-semibold text-primary hover:underline"
            onClick={() => {
              setShowEmailForm(false);
              setSignupEmailOtpSent(false);
              setSignupEmailOtpCode("");
              setSentEmailSignupOtp("");
              setError(null);
            }}
          >
            {t("web.auth.inlineSignup.backToPhoneSocial")}
          </button>
          {!signupEmailOtpSent ? (
            <>
              <div className="mb-4">
                <Label className={labelClass}>{t("web.auth.inlineSignup.email")}</Label>
                <Input
                  type="email"
                  className={`${fieldClass} h-12`}
                  placeholder={t("web.auth.inlineSignup.emailPlaceholder")}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  autoComplete="email"
                  inputMode="email"
                />
              </div>
              <div className="mb-4">
                <Label className={labelClass}>{t("auth.preferredLanguage")}</Label>
                <Select value={preferredLanguage} onValueChange={setPreferredLanguage}>
                  <SelectTrigger className={`w-full h-12 rounded-lg ${fieldClass}`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {visibleLanguages.map((lang) => (
                      <SelectItem key={lang.code} value={lang.code}>
                        {lang.nativeName}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="mb-4">
                <Label className={labelClass}>
{t("auth.howHearAboutUs")} <span className="text-gray-500 font-normal">{t("web.auth.inlineSignup.optional")}</span>
                </Label>
                <Select
                  value={signupSource ?? RADIX_SELECT_NONE}
                  onValueChange={(v) => setSignupSource(v === RADIX_SELECT_NONE ? null : v)}
                >
                  <SelectTrigger className={`w-full h-12 rounded-lg ${fieldClass}`}>
                    <SelectValue placeholder={t("auth.signupSourceSkip")} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={RADIX_SELECT_NONE}>{t("auth.signupSourceSkip")}</SelectItem>
                    {SIGNUP_SOURCE_OPTIONS.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {t(opt.labelKey)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="mb-4 flex items-start gap-3">
                <Checkbox
                  id="signup-agree-terms-email-otp"
                  checked={agreeTerms}
                  onCheckedChange={(c) => setAgreeTerms(c === true)}
                  className={SIGNUP_CONSENT_CHECKBOX_CLASS}
                  aria-describedby="signup-terms-email-otp-text"
                />
                <label
                  htmlFor="signup-agree-terms-email-otp"
                  id="signup-terms-email-otp-text"
                  className="text-xs text-gray-600 cursor-pointer leading-relaxed"
                >
                  {t("web.auth.inlineSignup.agreePrefix")}{" "}
                  <Link href="/terms-and-condition" className="text-primary font-medium underline hover:no-underline" target="_blank" rel="noopener noreferrer">
                    {t("web.auth.inlineSignup.termsOfService")}
                  </Link>{" "}
                  {t("web.auth.inlineSignup.and")}{" "}
                  <Link href="/privacy-policy" className="text-primary font-medium underline hover:no-underline" target="_blank" rel="noopener noreferrer">
                    {t("web.auth.inlineSignup.privacyPolicy")}
                  </Link>
                  .
                </label>
              </div>
              <MarketingConsentCheckbox
                id="signup-marketing-email-otp"
                checked={marketingConsent}
                onCheckedChange={setMarketingConsent}
              />
              <p className="text-xs text-gray-500 mb-4">
                {t("web.auth.inlineSignup.emailOtpInboxHint", { digits: SUPABASE_AUTH_OTP_LENGTH })}
              </p>
              <Button
                className="w-full bg-gradient-to-r from-primary to-primary-hover hover:from-primary-hover hover:to-primary text-white h-12 text-base font-medium mb-4"
                onClick={() => void handleEmailSendSignupOtp()}
                disabled={isLoading || !email?.trim() || !agreeTerms}
              >
{isLoading ? t("web.auth.inlineSignup.sendingEllipsis") : t("web.auth.inlineSignup.sendEmailCode")}
              </Button>
            </>
          ) : (
            <div className="space-y-4">
              <p className="text-sm text-gray-600">
                {t("web.auth.inlineSignup.enterCodeSentTo", { digits: SUPABASE_AUTH_OTP_LENGTH })}{" "}
                <span className="font-semibold text-gray-900">{sentEmailSignupOtp}</span>
              </p>
              <OtpDigitInput
                value={signupEmailOtpCode}
                onChange={setSignupEmailOtpCode}
                onComplete={(code) => {
                  if (!isLoading && isCompleteSupabaseSmsOtp(code)) void handleVerifyEmailSignupOtp(code);
                }}
                disabled={isLoading}
                autoFocus
                label={t("web.auth.inlineSignup.emailOtpLabel")}
                length={SUPABASE_AUTH_OTP_LENGTH}
              />
              <div className="flex items-center justify-end text-xs">
                <button
                  type="button"
                  onClick={() => void handleResendEmailSignupOtp()}
                  disabled={signupEmailResending || isLoading || signupEmailResendCooldown > 0}
                  className="font-medium text-primary hover:underline disabled:opacity-50 disabled:no-underline"
                >
                  {signupEmailResending
                    ? t("web.auth.inlineSignup.resending")
                    : signupEmailResendCooldown > 0
                      ? t("web.auth.inlineSignup.resendInSeconds", { seconds: signupEmailResendCooldown })
                      : t("web.auth.inlineSignup.resendCode")}
                </button>
              </div>
              <Button
                className="w-full bg-gradient-to-r from-primary to-primary-hover hover:from-primary-hover hover:to-primary text-white h-12 text-base font-medium"
                onClick={() => void handleVerifyEmailSignupOtp()}
                disabled={isLoading || !isCompleteSupabaseSmsOtp(signupEmailOtpCode)}
              >
{isLoading ? t("web.auth.inlineSignup.verifying") : t("web.auth.inlineSignup.verifyAndContinue")}
              </Button>
              <button
                type="button"
                className="w-full text-sm text-gray-500 hover:text-gray-700"
                onClick={() => {
                  setSignupEmailOtpSent(false);
                  setSignupEmailOtpCode("");
                  setSentEmailSignupOtp("");
                  setSignupEmailResendCooldown(0);
                  setError(null);
                }}
              >
                {t("web.auth.inlineSignup.useDifferentEmail")}
              </button>
            </div>
          )}
        </>
      )}

      {/* Email + password signup (legacy path) */}
      {showEmailForm && signupEmailMode === "password" && !awaitingEmailVerification && (
        <>
          <button
            type="button"
            className="mb-4 text-sm font-semibold text-primary hover:underline"
            onClick={() => {
              setShowEmailForm(false);
              setShowPasswordField(false);
              setPassword("");
              setError(null);
            }}
          >
            {t("web.auth.inlineSignup.backToPhoneSocial")}
          </button>
          {!showPasswordField && (
            <>
              <div className="mb-4">
                <Label className={labelClass}>{t("web.auth.inlineSignup.email")}</Label>
                <Input
                  type="email"
                  className={`${fieldClass} h-12`}
                  placeholder={t("web.auth.inlineSignup.emailFieldPlaceholder")}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  autoComplete="email"
                  inputMode="email"
                />
              </div>
              <div className="mb-6">
                <Label className={labelClass}>{t("auth.preferredLanguage")}</Label>
                <Select value={preferredLanguage} onValueChange={setPreferredLanguage}>
                  <SelectTrigger className={`w-full h-12 rounded-lg ${fieldClass}`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {visibleLanguages.map((lang) => (
                      <SelectItem key={lang.code} value={lang.code}>
                        {lang.nativeName}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <Button
                className="w-full bg-gradient-to-r from-primary to-primary-hover hover:from-primary-hover hover:to-primary text-white h-12 text-base font-medium mb-6"
                onClick={handleEmailContinue}
                disabled={isLoading || !email?.trim()}
              >
                {t("web.auth.inlineSignup.continue")}
              </Button>
            </>
          )}

          {/* Step 2: Password Input */}
          {showPasswordField && (
            <>
              <div className="mb-4">
                <Label className={labelClass}>{t("web.auth.inlineSignup.password")}</Label>
                <div className="relative">
                  <Input
                    type={showPassword ? "text" : "password"}
                    className={`${fieldClass} h-12 pe-10`}
                    placeholder={t("web.auth.inlineSignup.passwordPlaceholder")}
                    value={password}
                    onChange={(e) => {
                      setPassword(e.target.value);
                      if (error) {
                        setError(null);
                        setShowResendVerification(false);
                      }
                    }}
                    autoComplete="new-password"
                    aria-describedby="password-strength"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-500 hover:text-gray-700 rounded p-1 focus:outline-none focus:ring-2 focus:ring-primary/30"
                    aria-label={showPassword ? t("web.auth.inlineSignup.hidePassword") : t("web.auth.inlineSignup.showPassword")}
                  >
                    {showPassword ? <EyeOff className="h-5 w-5" /> : <Eye className="h-5 w-5" />}
                  </button>
                </div>
                {password.length > 0 && (
                  <div id="password-strength" className="mt-2" role="status">
                    <div className="flex gap-1">
                      {[1, 2, 3, 4, 5].map((i) => (
                        <div
                          key={i}
                          className={`h-1 flex-1 rounded-full ${i <= getPasswordStrength(password).score ? getPasswordStrength(password).color : "bg-gray-200"}`}
                        />
                      ))}
                    </div>
                    <p className="mt-1 text-xs text-gray-500">
                      {t("web.auth.inlineSignup.strength", { label: t(`auth.${getPasswordStrength(password).labelKey}`) })}
                      {getPasswordStrength(password).score < 2 && password.length >= 8 && (
                        <span className="text-amber-600">{t("web.auth.inlineSignup.addComplexityHint")}</span>
                      )}
                    </p>
                  </div>
                )}
              </div>
              <div className="mb-4">
                <Label className={labelClass}>
{t("auth.howHearAboutUs")} <span className="text-gray-500 font-normal">{t("web.auth.inlineSignup.optional")}</span>
                </Label>
                <Select
                  value={signupSource ?? RADIX_SELECT_NONE}
                  onValueChange={(v) => setSignupSource(v === RADIX_SELECT_NONE ? null : v)}
                >
                  <SelectTrigger className={`w-full h-12 rounded-lg ${fieldClass}`}>
                    <SelectValue placeholder={t("auth.signupSourceSkip")} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={RADIX_SELECT_NONE}>{t("auth.signupSourceSkip")}</SelectItem>
                    {SIGNUP_SOURCE_OPTIONS.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {t(opt.labelKey)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="mb-4 flex items-start gap-3">
                <Checkbox
                  id="signup-agree-terms"
                  checked={agreeTerms}
                  onCheckedChange={(c) => setAgreeTerms(c === true)}
                  className={SIGNUP_CONSENT_CHECKBOX_CLASS}
                  aria-describedby="signup-terms-text"
                />
                <label htmlFor="signup-agree-terms" id="signup-terms-text" className="text-xs text-gray-600 cursor-pointer leading-relaxed">
                  {t("web.auth.inlineSignup.agreePrefix")}{" "}
                  <Link href="/terms-and-condition" className="text-primary font-medium underline hover:no-underline" target="_blank" rel="noopener noreferrer">
                    {t("web.auth.inlineSignup.termsOfService")}
                  </Link>{" "}
                  {t("web.auth.inlineSignup.and")}{" "}
                  <Link href="/privacy-policy" className="text-primary font-medium underline hover:no-underline" target="_blank" rel="noopener noreferrer">
                    {t("web.auth.inlineSignup.privacyPolicy")}
                  </Link>
                  .
                </label>
              </div>
              <MarketingConsentCheckbox
                id="signup-marketing-password"
                checked={marketingConsent}
                onCheckedChange={setMarketingConsent}
              />
              <AccountLinkOffer
                offer={accountLinkOffer}
                disabled={isLoading}
                onGoogle={() => void handleSocialOAuth("google")}
                onEmailCode={() => {
                  setShowEmailForm(true);
                  setSignupEmailMode("otp");
                  setAccountLinkOffer(null);
                  setError(null);
                }}
              />
              <Button 
                className="w-full bg-gradient-to-r from-primary to-primary-hover hover:from-primary-hover hover:to-primary text-white h-12 text-base font-medium mb-4"
                onClick={handleEmailAuth}
                disabled={isLoading || !password || !agreeTerms}
              >
{isLoading ? t("web.auth.inlineSignup.creatingAccount") : t("web.auth.inlineSignup.signUp")}
              </Button>
              <div className="text-center space-y-2">
                <button
                  onClick={() => {
                    setShowPasswordField(false);
                    setError(null);
                  }}
                  className="block w-full text-sm text-gray-600 hover:text-gray-900 underline"
                >
                  {t("web.auth.inlineSignup.back")}
                </button>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
