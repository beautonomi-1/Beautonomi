import { useState, useEffect, useCallback, useMemo } from "react";
import { View, Text, TextInput, TouchableOpacity, Alert, ActivityIndicator, Modal, ScrollView, Pressable, FlatList, Linking, Platform } from "react-native";
import { AppKeyboardAvoidingView as KeyboardAvoidingView } from "@/components/AppKeyboardAvoidingView";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { router, useLocalSearchParams } from "expo-router";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useAuth } from "@/providers/AuthProvider";
import { useScreenTracking } from "@/hooks/useScreenTracking";
import { useResponsive } from "@/hooks/useResponsive";
import { coerceMobileUiLanguage, normalizeLanguageCode, useTranslation } from "@beautonomi/i18n";
import { Colors } from "@/constants/colors";
import { RADIUS_INPUT, RADIUS_BUTTON } from "@/constants/layout";
import { BeautonomiWordmark } from "@/components/BeautonomiWordmark";
import { webCookiePolicyUrl, webCustomerEulaUrl, webPrivacyPolicyUrl } from "@/lib/legal-web";
import { api } from "@/lib/api-client";
import { haptic } from "@/lib/haptics";
import { verticalFlatListPerf } from "@/lib/flatListPerformance";
import { trackLogin, trackSignUp } from "@/lib/analytics";
import { changeLanguage } from "@/lib/i18n";
import {
  normalizeSupabaseAuthPhone,
  normalizeSupabaseSmsOtpToken,
  isCompleteOtpForLength,
  isCompleteSupabaseSmsOtp,
  SUPABASE_AUTH_OTP_LENGTH,
  SUPABASE_EMAIL_OTP_RESEND_COOLDOWN_SECONDS,
  SUPABASE_SMS_OTP_RESEND_COOLDOWN_SECONDS,
} from "@/lib/supabase-sms-otp";
import { useConfigBundle } from "@/providers/ConfigBundleProvider";
import { DEFAULT_AUTH } from "@/lib/config-bundle";
import { OtpDigitRow } from "@/components/OtpDigitRow";
import { AppleAuthButton } from "@/components/auth/AppleAuthButton";
import { AuthTurnstile, useAuthCaptcha } from "@/components/auth/AuthTurnstile";
import { getDeviceDefaultCountryDial } from "@/lib/device-default-country-dial";
import { navigateAfterCustomerAuth, navigateAfterNewCustomerSignup } from "@/lib/customer-auth-routing";
import { isBookingReturnTo } from "@/lib/book-draft";
import { resolvePostLoginHref } from "@/lib/post-login-href";
import { writeSignupPhoneHandoff } from "@/lib/auth/signup-phone-handoff";
import { logLoginSuccessBreadcrumb } from "@/lib/sentry";
import { getSocialAuthConfig } from "@/lib/third-party-config";
import {
  completeAppReviewDemoSignIn,
  isAppReviewDemoEmail,
  isAppReviewDemoPhone,
} from "@/lib/auth/app-review-demo";

const PRIMARY = Colors.primary;
const PRIMARY_LIGHT = "rgba(255,0,119,0.06)";
const PENDING_SIGNUP_SOURCE_KEY = "beautonomi_pending_signup_source";
const PENDING_PREFERRED_LANGUAGE_KEY = "beautonomi_pending_preferred_language";

async function applyPendingSignupPreferences() {
  const [pendingSource, pendingLang] = await Promise.all([
    AsyncStorage.getItem(PENDING_SIGNUP_SOURCE_KEY),
    AsyncStorage.getItem(PENDING_PREFERRED_LANGUAGE_KEY),
  ]);
  if (!pendingSource && !pendingLang) return;
  const payload: { signup_source?: string; preferred_language?: string } = {};
  if (pendingSource) payload.signup_source = pendingSource;
  const coercedLang = pendingLang
    ? coerceMobileUiLanguage(normalizeLanguageCode(pendingLang))
    : null;
  if (coercedLang) payload.preferred_language = coercedLang;
  try {
    await api.patch("/api/me/profile", payload);
    if (coercedLang) await changeLanguage(coercedLang);
    await Promise.all([
      pendingSource ? AsyncStorage.removeItem(PENDING_SIGNUP_SOURCE_KEY) : Promise.resolve(),
      pendingLang ? AsyncStorage.removeItem(PENDING_PREFERRED_LANGUAGE_KEY) : Promise.resolve(),
    ]);
  } catch {
    // Keep pending keys for a later login attempt
  }
}

const COUNTRY_CODES = [
  { code: "+27", flag: "🇿🇦", label: "South Africa (+27)", phoneLen: 9 },
  { code: "+254", flag: "🇰🇪", label: "Kenya (+254)", phoneLen: 9 },
  { code: "+233", flag: "🇬🇭", label: "Ghana (+233)", phoneLen: 9 },
  { code: "+234", flag: "🇳🇬", label: "Nigeria (+234)", phoneLen: 10 },
  { code: "+20", flag: "🇪🇬", label: "Egypt (+20)", phoneLen: 10 },
  { code: "+255", flag: "🇹🇿", label: "Tanzania (+255)", phoneLen: 9 },
  { code: "+256", flag: "🇺🇬", label: "Uganda (+256)", phoneLen: 9 },
  { code: "+260", flag: "🇿🇲", label: "Zambia (+260)", phoneLen: 9 },
  { code: "+263", flag: "🇿🇼", label: "Zimbabwe (+263)", phoneLen: 9 },
  { code: "+267", flag: "🇧🇼", label: "Botswana (+267)", phoneLen: 7 },
  { code: "+258", flag: "🇲🇿", label: "Mozambique (+258)", phoneLen: 9 },
  { code: "+264", flag: "🇳🇦", label: "Namibia (+264)", phoneLen: 8 },
  { code: "+212", flag: "🇲🇦", label: "Morocco (+212)", phoneLen: 9 },
  { code: "+216", flag: "🇹🇳", label: "Tunisia (+216)", phoneLen: 8 },
  { code: "+1", flag: "🇺🇸", label: "USA (+1)", phoneLen: 10 },
  { code: "+44", flag: "🇬🇧", label: "UK (+44)", phoneLen: 10 },
  { code: "+91", flag: "🇮🇳", label: "India (+91)", phoneLen: 10 },
  { code: "+971", flag: "🇦🇪", label: "UAE (+971)", phoneLen: 9 },
  { code: "+966", flag: "🇸🇦", label: "Saudi Arabia (+966)", phoneLen: 9 },
  { code: "+61", flag: "🇦🇺", label: "Australia (+61)", phoneLen: 9 },
  { code: "+49", flag: "🇩🇪", label: "Germany (+49)", phoneLen: 11 },
  { code: "+33", flag: "🇫🇷", label: "France (+33)", phoneLen: 9 },
  { code: "+351", flag: "🇵🇹", label: "Portugal (+351)", phoneLen: 9 },
  { code: "+55", flag: "🇧🇷", label: "Brazil (+55)", phoneLen: 11 },
];

function stripLeadingZero(digits: string): string {
  return digits.replace(/^0+/, "");
}

function getPhoneLengthIssue(digits: string, countryCode: string): { expectedLen: number; country: string } | null {
  const raw = digits.replace(/\D/g, "");
  if (!raw) return null;
  const clean = stripLeadingZero(raw);
  const country = COUNTRY_CODES.find((c) => c.code === countryCode);
  const expectedLen = country?.phoneLen ?? 9;
  if (clean.length < expectedLen - 1 || clean.length > expectedLen) {
    return { expectedLen, country: `${country?.flag ?? ""} ${countryCode}`.trim() };
  }
  return null;
}

/**
 * §QA 2026-05: with the unified passwordless flow, OTP sign-in auto-creates
 * accounts (`shouldCreateUser: true`) so this branch is mostly defensive —
 * it still fires when the platform admin has explicitly disabled signups
 * ("signups not allowed" / "signup is disabled") so the user gets a clear
 * "create an account first" path rather than a raw red Alert.
 */
function isUserNotFoundOtpError(message: string | undefined | null): boolean {
  if (!message) return false;
  const m = message.toLowerCase();
  return (
    m.includes("user not found") ||
    m.includes("signups not allowed") ||
    m.includes("signup is disabled") ||
    m.includes("otp is disabled") ||
    (m.includes("should_create_user") && m.includes("false"))
  );
}

export default function LoginScreen() {
  useScreenTracking("Login");
  const params = useLocalSearchParams<{
    deactivated?: string;
    suspended?: string;
    deletion_scheduled?: string;
    return_to?: string | string[];
    ref?: string;
  }>();
  const { t } = useTranslation();
  const al = useCallback(
    (key: string, opts?: Record<string, unknown>) =>
      t(`customer.mobile.screens.authLogin.${key}`, opts) as string,
    [t],
  );
  const returnTo = useMemo(() => {
    const raw = params.return_to;
    const value = Array.isArray(raw) ? raw[0] : raw;
    return typeof value === "string" ? value.trim() : undefined;
  }, [params.return_to]);
  const bookingLogin = Boolean(returnTo && isBookingReturnTo(returnTo));
  const [holdCountdownLabel, setHoldCountdownLabel] = useState<string | null>(null);
  useEffect(() => {
    if (!bookingLogin || !returnTo) return;
    const q = returnTo.includes("?") ? returnTo.split("?")[1] : "";
    const holdId = new URLSearchParams(q).get("hold_id");
    if (!holdId) return;
    let cancelled = false;
    const tick = async () => {
      const res = await api.get<{ expires_at?: string | null }>(
        `/api/public/booking-holds/${encodeURIComponent(holdId)}`,
      );
      if (cancelled) return;
      const exp = res.data?.expires_at;
      if (!exp) {
        setHoldCountdownLabel(null);
        return;
      }
      const ms = new Date(exp).getTime() - Date.now();
      if (ms <= 0) {
        setHoldCountdownLabel(al("holdExpired"));
        return;
      }
      const min = Math.max(1, Math.ceil(ms / 60_000));
      setHoldCountdownLabel(al("holdCountdown", { minutes: min }));
    };
    void tick();
    const id = setInterval(() => void tick(), 15_000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [bookingLogin, returnTo, al]);
  const statusMessage =
    params.suspended === "1"
      ? al("accountSuspended")
      : params.deletion_scheduled === "1"
        ? al("accountDeletionScheduled")
        : params.deactivated === "1"
          ? al("accountDeactivated")
          : null;
  const phoneLengthError = useCallback(
    (digits: string, cc: string) => {
      const issue = getPhoneLengthIssue(digits, cc);
      if (!issue) return null;
      return t("customer.mobile.screens.authLogin.phoneLengthHint", {
        digits: issue.expectedLen,
        country: issue.country,
      });
    },
    [t],
  );
  const {
    signInWithOtp,
    verifyOtp,
    signInWithOtpEmail,
    verifyOtpEmail,
    signInWithOAuth,
    signInWithEmail,
    signUpWithEmail,
    verifySignupEmailOtp,
    resendSignupConfirmationEmail,
  } = useAuth();
  const captcha = useAuthCaptcha();

  const { bundle: configBundle } = useConfigBundle();
  const auth = configBundle?.auth ?? DEFAULT_AUTH;
  const emailOtpLen = auth.email_otp_length;
  const emailOtpExpiryMin = Math.max(1, Math.round(auth.email_otp_expiration_seconds / 60));
  const smsOtpLen = auth.sms_otp_length;
  const smsOtpExpiryMin = Math.max(1, Math.round(auth.sms_otp_expiration_seconds / 60));

  // Referral: `/login?ref=` (web query or universal link) → signup with ref
  useEffect(() => {
    const raw = params.ref;
    const ref = (Array.isArray(raw) ? raw[0] : raw)?.trim();
    if (ref) {
      router.replace({ pathname: "/(auth)/signup", params: { ref } } as never);
    }
  }, [params.ref]);

  // Deep link: if app opened with signup?ref=, go to signup with ref (native cold start)
  useEffect(() => {
    if (Platform.OS === "web") return;
    Linking.getInitialURL().then((url) => {
      if (!url) return;
      const path = url.includes("?") ? url.slice(0, url.indexOf("?")) : url;
      const query = url.includes("?") ? url.slice(url.indexOf("?") + 1) : "";
      const ref = new URLSearchParams(query).get("ref")?.trim();
      if ((path.endsWith("signup") || path.includes("/signup")) && ref) {
        router.replace({ pathname: "/(auth)/signup", params: { ref } } as never);
      }
    });
  }, []);

  const [countryCode, setCountryCode] = useState(getDeviceDefaultCountryDial);
  const [phoneNumber, setPhoneNumber] = useState("");
  const [phoneError, setPhoneError] = useState<string | null>(null);
  const [token, setToken] = useState("");
  const [otpSent, setOtpSent] = useState(false);
  const [pendingPhone, setPendingPhone] = useState<string>("");
  const [loading, setLoading] = useState(false);
  const [showCountryPicker, setShowCountryPicker] = useState(false);
  const [countrySearch, setCountrySearch] = useState("");
  const [showEmailForm, setShowEmailForm] = useState(false);
  const [isSignup, setIsSignup] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [fullName, setFullName] = useState("");
  const [emailOtpMode, setEmailOtpMode] = useState(false);
  const [emailOtpSent, setEmailOtpSent] = useState(false);
  const [emailOtpCode, setEmailOtpCode] = useState("");
  const [pendingEmailOtp, setPendingEmailOtp] = useState("");
  /** After password signup when Supabase requires confirmation — shows inline OTP step. */
  const [awaitingSignupVerification, setAwaitingSignupVerification] = useState(false);
  const [signupOtpCode, setSignupOtpCode] = useState("");
  const [verifyingSignupOtp, setVerifyingSignupOtp] = useState(false);
  const [resendingSignupOtp, setResendingSignupOtp] = useState(false);
  const [signupOtpResendCooldown, setSignupOtpResendCooldown] = useState(0);
  const [signupOtpError, setSignupOtpError] = useState<string | null>(null);
  const [socialAuth, setSocialAuth] = useState<{ google: boolean; apple: boolean }>({
    google: true,
    apple: true,
  });

  // §UX-audit 2026-04: inline "code sent" feedback + resend cooldown so
  // users who miss the SMS don't have to restart the flow with a fresh
  // number. Cooldown is a simple seconds counter ticked in useEffect.
  const [otpResendIn, setOtpResendIn] = useState(0); // seconds remaining
  const [emailOtpResendIn, setEmailOtpResendIn] = useState(0);
  const [resendingOtp, setResendingOtp] = useState(false);
  const [resendingEmailOtp, setResendingEmailOtp] = useState(false);

  useEffect(() => {
    if (otpResendIn <= 0) return;
    const id = setInterval(() => setOtpResendIn((s) => (s > 0 ? s - 1 : 0)), 1000);
    return () => clearInterval(id);
  }, [otpResendIn]);

  useEffect(() => {
    if (emailOtpResendIn <= 0) return;
    const id = setInterval(() => setEmailOtpResendIn((s) => (s > 0 ? s - 1 : 0)), 1000);
    return () => clearInterval(id);
  }, [emailOtpResendIn]);

  useEffect(() => {
    if (signupOtpResendCooldown <= 0) return;
    const id = setInterval(
      () => setSignupOtpResendCooldown((s) => (s > 0 ? s - 1 : 0)),
      1000,
    );
    return () => clearInterval(id);
  }, [signupOtpResendCooldown]);

  useEffect(() => {
    getSocialAuthConfig().then(setSocialAuth).catch(() => {
      setSocialAuth({ google: true, apple: true });
    });
  }, []);

  const fullPhone = `${countryCode}${stripLeadingZero(phoneNumber.replace(/\D/g, ""))}`.trim();
  const hasSocialAuth = socialAuth.google || socialAuth.apple;
  const showAltAfterPhone =
    hasSocialAuth || (!auth.phone_provider_enabled && auth.email_provider_enabled);
  const selectedCountry = COUNTRY_CODES.find((c) => c.code === countryCode);

  useEffect(() => {
    if (auth.email_provider_enabled) return;
    if (!showEmailForm) return;
    setShowEmailForm(false);
    setEmailOtpMode(false);
    setEmailOtpSent(false);
    setEmailOtpCode("");
    setPendingEmailOtp("");
  }, [auth.email_provider_enabled, showEmailForm]);

  useEffect(() => {
    if (auth.phone_provider_enabled) return;
    if (!otpSent) return;
    if (showEmailForm) return;
    setOtpSent(false);
    setToken("");
    setPendingPhone("");
  }, [auth.phone_provider_enabled, otpSent, showEmailForm]);

  useEffect(() => {
    if (auth.phone_provider_enabled || !auth.email_provider_enabled) return;
    setShowEmailForm(true);
  }, [auth.email_provider_enabled, auth.phone_provider_enabled]);

  const filteredCountries = countrySearch
    ? COUNTRY_CODES.filter((c) => c.label.toLowerCase().includes(countrySearch.toLowerCase()))
    : COUNTRY_CODES;

  const goToSignup = useCallback(() => {
    const rt = params.return_to;
    const returnTo = Array.isArray(rt) ? rt[0] : rt;
    const refParam = typeof params.ref === "string" ? params.ref.trim() : undefined;
    router.push(
      {
        pathname: "/(auth)/signup",
        params: {
          ...(returnTo ? { return_to: returnTo } : {}),
          ...(refParam ? { ref: refParam } : {}),
        },
      } as never,
    );
  }, [params.ref, params.return_to]);

  function handlePhoneChange(text: string) {
    const digits = text.replace(/[^\d\s]/g, "");
    setPhoneNumber(digits);
    if (digits.replace(/\s/g, "").length > 0) {
      setPhoneError(phoneLengthError(digits, countryCode));
    } else {
      setPhoneError(null);
    }
  }

  async function handleSendOtp() {
    if (!auth.phone_provider_enabled) {
      Alert.alert(al("notAvailableTitle"), al("phoneSignInDisabled"));
      return;
    }
    if (!phoneNumber.trim()) {
      Alert.alert(al("errorTitle"), al("enterPhone"));
      return;
    }
    const err = phoneLengthError(phoneNumber, countryCode);
    if (err) {
      Alert.alert(al("invalidPhoneTitle"), err);
      return;
    }
    const raw = fullPhone.startsWith("+") ? fullPhone : `+${fullPhone}`;
    const e164 = normalizeSupabaseAuthPhone(raw);
    setLoading(true);
    try {
      if (isAppReviewDemoPhone(e164)) {
        setPendingPhone(e164);
        setOtpSent(true);
        setToken("");
        setOtpResendIn(SUPABASE_SMS_OTP_RESEND_COOLDOWN_SECONDS);
        haptic.success();
        return;
      }
      if (captcha.guard()) return;
      const { error, captchaRequired } = await signInWithOtp(e164, captcha.token);
      captcha.note(captchaRequired);
      if (error) {
        // §QA 2026-05: with the unified flow, OTP auto-creates accounts.
        // This branch only fires when the platform admin disabled signups
        // ("signups not allowed" / "signup is disabled") — funnel the user
        // to the signup screen with prefilled phone instead of a dead-end.
        if (isUserNotFoundOtpError(error.message)) {
          const refParam = typeof params.ref === "string" ? params.ref.trim() : undefined;
          Alert.alert(
            al("noAccountPhoneTitle"),
            al("noAccountPhoneBody"),
            [
              { text: al("tryAnotherNumber"), style: "cancel" },
              {
                text: t("auth.signup"),
                onPress: () =>
                  router.push({
                    pathname: "/(auth)/signup",
                    params: {
                      ...(returnTo ? { return_to: returnTo } : {}),
                      ...(refParam ? { ref: refParam } : {}),
                      phone: e164,
                    },
                  } as never),
              },
            ],
          );
          return;
        }
        Alert.alert(al("errorTitle"), error.message);
        return;
      }
      setPendingPhone(e164);
      setOtpSent(true);
      setToken("");
      // §UX-audit 2026-04: replaced the blocking "Check your phone" Alert
      // with an inline success state (banner above the OTP input) and
      // start the 30s resend cooldown. Less jarring, faster to act on.
      setOtpResendIn(SUPABASE_SMS_OTP_RESEND_COOLDOWN_SECONDS);
      haptic.success();
    } finally {
      setLoading(false);
    }
  }

  async function handleResendOtp() {
    if (otpResendIn > 0 || resendingOtp) return;
    const phoneToSend = pendingPhone || fullPhone;
    if (!phoneToSend) return;
    setResendingOtp(true);
    try {
      if (isAppReviewDemoPhone(phoneToSend)) {
        setToken("");
        setOtpResendIn(SUPABASE_SMS_OTP_RESEND_COOLDOWN_SECONDS);
        haptic.light();
        return;
      }
      if (captcha.guard()) return;
      const { error, captchaRequired } = await signInWithOtp(phoneToSend, captcha.token);
      captcha.note(captchaRequired);
      if (error) {
        Alert.alert(al("couldntResendTitle"), error.message);
        return;
      }
      setOtpResendIn(SUPABASE_SMS_OTP_RESEND_COOLDOWN_SECONDS);
      haptic.light();
    } finally {
      setResendingOtp(false);
    }
  }

  async function handleResendEmailOtp() {
    if (emailOtpResendIn > 0 || resendingEmailOtp) return;
    const emailToSend = pendingEmailOtp || email.trim();
    if (!emailToSend) return;
    setResendingEmailOtp(true);
    try {
      if (isAppReviewDemoEmail(emailToSend)) {
        setEmailOtpCode("");
        setEmailOtpResendIn(SUPABASE_EMAIL_OTP_RESEND_COOLDOWN_SECONDS);
        haptic.light();
        return;
      }
      if (captcha.guard()) return;
      const { error, captchaRequired } = await signInWithOtpEmail(emailToSend, captcha.token);
      captcha.note(captchaRequired);
      if (error) {
        Alert.alert(al("couldntResendTitle"), error.message);
        return;
      }
      setEmailOtpResendIn(SUPABASE_EMAIL_OTP_RESEND_COOLDOWN_SECONDS);
      haptic.light();
    } finally {
      setResendingEmailOtp(false);
    }
  }

  async function handleVerifyOtp(otpOverride?: string) {
    const otpToken = normalizeSupabaseSmsOtpToken(otpOverride ?? token);
    if (!isCompleteOtpForLength(otpToken, smsOtpLen)) {
      Alert.alert(al("errorTitle"), t("customer.mobile.screens.authLogin.enterSmsOtp", { digits: smsOtpLen }));
      return;
    }
    const phoneToVerify = pendingPhone || fullPhone;
    const raw = phoneToVerify.startsWith("+") ? phoneToVerify : `+${phoneToVerify}`;
    const e164 = normalizeSupabaseAuthPhone(raw);
    setLoading(true);
    try {
      if (isAppReviewDemoPhone(e164)) {
        await completeAppReviewDemoSignIn({ phone: e164, otp: otpToken });
        trackLogin("phone");
        await writeSignupPhoneHandoff(e164);
        await applyPendingSignupPreferences();
        logLoginSuccessBreadcrumb("phone_otp_app_review");
        await navigateAfterCustomerAuth(params.return_to);
        return;
      }
      const { error } = await verifyOtp(e164, otpToken);
      if (error) {
        Alert.alert(al("errorTitle"), error.message);
        return;
      }
      trackLogin("phone");
      await writeSignupPhoneHandoff(e164);
      await applyPendingSignupPreferences();
      logLoginSuccessBreadcrumb("phone_otp");
      await navigateAfterCustomerAuth(params.return_to);
    } catch (e) {
      Alert.alert(al("errorTitle"), e instanceof Error ? e.message : al("genericErrorBody"));
    } finally {
      setLoading(false);
    }
  }

  async function handleSendEmailOtp() {
    if (!auth.email_provider_enabled) {
      Alert.alert(al("notAvailableTitle"), al("emailSignInDisabled"));
      return;
    }
    const trimmed = email.trim();
    if (!trimmed) {
      Alert.alert(al("errorTitle"), al("enterEmail"));
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
      Alert.alert(al("errorTitle"), al("validEmail"));
      return;
    }
    setLoading(true);
    try {
      if (isAppReviewDemoEmail(trimmed)) {
        setPendingEmailOtp(trimmed);
        setEmailOtpSent(true);
        setEmailOtpCode("");
        setEmailOtpResendIn(SUPABASE_EMAIL_OTP_RESEND_COOLDOWN_SECONDS);
        haptic.success();
        return;
      }
      if (captcha.guard()) return;
      const { error, captchaRequired } = await signInWithOtpEmail(trimmed, captcha.token);
      captcha.note(captchaRequired);
      if (error) {
        // §QA 2026-05: with the unified flow, email OTP auto-creates
        // accounts. This branch only fires when the platform admin disabled
        // signups — funnel to /signup with the typed email pre-filled.
        if (isUserNotFoundOtpError(error.message)) {
          const refParam = typeof params.ref === "string" ? params.ref.trim() : undefined;
          Alert.alert(
            al("noAccountEmailTitle"),
            al("noAccountEmailBody"),
            [
              { text: al("tryAnotherEmail"), style: "cancel" },
              {
                text: t("auth.signup"),
                onPress: () =>
                  router.push({
                    pathname: "/(auth)/signup",
                    params: {
                      ...(returnTo ? { return_to: returnTo } : {}),
                      ...(refParam ? { ref: refParam } : {}),
                      email: trimmed,
                    },
                  } as never),
              },
            ],
          );
          return;
        }
        Alert.alert(al("errorTitle"), error.message);
        return;
      }
      setPendingEmailOtp(trimmed);
      setEmailOtpSent(true);
      setEmailOtpCode("");
      // §UX-audit 2026-04: inline banner + resend cooldown instead of
      // blocking "Check your email" alert.
      setEmailOtpResendIn(SUPABASE_EMAIL_OTP_RESEND_COOLDOWN_SECONDS);
      haptic.success();
    } finally {
      setLoading(false);
    }
  }

  async function handleVerifyEmailOtp(otpOverride?: string) {
    const otpToken = normalizeSupabaseSmsOtpToken(otpOverride ?? emailOtpCode);
    if (!isCompleteOtpForLength(otpToken, emailOtpLen)) {
      Alert.alert(al("errorTitle"), t("customer.mobile.screens.authLogin.enterEmailOtp", { digits: emailOtpLen }));
      return;
    }
    const addr = pendingEmailOtp || email.trim();
    setLoading(true);
    try {
      if (isAppReviewDemoEmail(addr)) {
        await completeAppReviewDemoSignIn({ email: addr, otp: otpToken });
        trackLogin("email");
        await applyPendingSignupPreferences();
        logLoginSuccessBreadcrumb("email_otp_app_review");
        await navigateAfterCustomerAuth(params.return_to);
        return;
      }
      const { error } = await verifyOtpEmail(addr, otpToken);
      if (error) {
        Alert.alert(al("errorTitle"), error.message);
        return;
      }
      trackLogin("email");
      await applyPendingSignupPreferences();
      logLoginSuccessBreadcrumb("email_otp");
      await navigateAfterCustomerAuth(params.return_to);
    } catch (e) {
      Alert.alert(al("errorTitle"), e instanceof Error ? e.message : al("genericErrorBody"));
    } finally {
      setLoading(false);
    }
  }

  async function handleSocialOAuth(provider: "google" | "apple") {
    setLoading(true);
    try {
      const { error } = await signInWithOAuth(provider);
      if (error) {
        Alert.alert(
          al("signInFailedTitle"),
          error.message + (error.message.includes("not enabled") ? al("oauthEnableHint") : ""),
        );
        return;
      }
      trackLogin(provider);
      await applyPendingSignupPreferences();
      logLoginSuccessBreadcrumb(`oauth_${provider}`);
      await navigateAfterCustomerAuth(params.return_to);
    } catch {
      Alert.alert(al("signInFailedTitle"), al("signInFailedBody"));
    } finally {
      setLoading(false);
    }
  }

  async function handleEmailSubmit() {
    const trimmed = email.trim();
    if (!trimmed) {
      Alert.alert(al("errorTitle"), al("enterEmail"));
      return;
    }
    if (!isSignup && isAppReviewDemoEmail(trimmed)) {
      setEmailOtpMode(true);
      setPassword("");
      await handleSendEmailOtp();
      return;
    }
    if (!password.trim()) {
      Alert.alert(al("errorTitle"), al("enterPassword"));
      return;
    }
    if (password.length < 8) {
      Alert.alert(al("errorTitle"), al("passwordMin8"));
      return;
    }
    if (isSignup && !fullName.trim()) {
      Alert.alert(al("errorTitle"), al("enterFullName"));
      return;
    }
    setLoading(true);
    try {
      if (captcha.guard()) return;
      const result = isSignup
        ? await signUpWithEmail(email.trim(), password.trim(), fullName.trim(), captcha.token)
        : await signInWithEmail(email.trim(), password.trim(), captcha.token);
      captcha.note(result.captchaRequired);
      if (result.error) {
        Alert.alert(al("errorTitle"), result.error.message);
        return;
      }
      if (result.requiresConfirmation) {
        if (isSignup) trackSignUp("email");
        // §QA 2026-05: replace the dead-end "check your email link" alert with an
        // inline OTP verification step (numeric code from the Supabase "Confirm signup"
        // template). Keep `isSignup` true so the back/edit affordances stay accurate.
        setSignupOtpCode("");
        setSignupOtpError(null);
        setSignupOtpResendCooldown(SUPABASE_EMAIL_OTP_RESEND_COOLDOWN_SECONDS);
        setAwaitingSignupVerification(true);
        return;
      }
      if (isSignup) trackSignUp("email");
      else trackLogin("email");
      await applyPendingSignupPreferences();
      if (isSignup) {
        logLoginSuccessBreadcrumb("email_signup");
        await navigateAfterNewCustomerSignup(params.return_to);
      } else {
        logLoginSuccessBreadcrumb("email_password");
        await navigateAfterCustomerAuth(params.return_to);
      }
    } catch {
      Alert.alert(al("errorTitle"), al("genericErrorBody"));
    } finally {
      setLoading(false);
    }
  }

  async function handleVerifySignupOtp(codeOverride?: string) {
    const token = normalizeSupabaseSmsOtpToken(codeOverride ?? signupOtpCode);
    if (!isCompleteSupabaseSmsOtp(token)) return;
    setVerifyingSignupOtp(true);
    setSignupOtpError(null);
    try {
      const { error } = await verifySignupEmailOtp(email.trim(), token);
      if (error) {
        setSignupOtpError(error.message);
        return;
      }
      await applyPendingSignupPreferences();
      logLoginSuccessBreadcrumb("email_signup");
      await navigateAfterNewCustomerSignup(params.return_to);
    } catch (e) {
      setSignupOtpError(e instanceof Error ? e.message : al("genericErrorBody"));
    } finally {
      setVerifyingSignupOtp(false);
    }
  }

  async function handleResendSignupOtp() {
    if (signupOtpResendCooldown > 0 || resendingSignupOtp) return;
    setResendingSignupOtp(true);
    setSignupOtpError(null);
    try {
      if (captcha.guard()) return;
      const { error, captchaRequired } = await resendSignupConfirmationEmail(email.trim(), captcha.token);
      captcha.note(captchaRequired);
      if (error) {
        setSignupOtpError(error.message);
        return;
      }
      setSignupOtpCode("");
      setSignupOtpResendCooldown(SUPABASE_EMAIL_OTP_RESEND_COOLDOWN_SECONDS);
    } catch (e) {
      setSignupOtpError(e instanceof Error ? e.message : al("genericErrorBody"));
    } finally {
      setResendingSignupOtp(false);
    }
  }

  const { contentPadding, contentMaxWidth, isTablet } = useResponsive();
  const insets = useSafeAreaInsets();
  const formNarrow = isTablet || Platform.OS === "web";
  const formStyle = {
    width: "100%" as const,
    ...(formNarrow ? { maxWidth: Math.min(420, contentMaxWidth), alignSelf: "center" as const } : {}),
  };
  const scrollContentStyle = {
    flexGrow: 1,
    justifyContent: "center" as const,
    paddingHorizontal: contentPadding,
    paddingTop: 48,
    paddingBottom: 48 + insets.bottom,
    ...(formNarrow ? { alignItems: "center" as const } : {}),
  };

  if (awaitingSignupVerification) {
    return (
      <SafeAreaView edges={["top", "left", "right"]} style={{ flex: 1, backgroundColor: Colors.white }}>
        <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding">
          <ScrollView
            style={{ flex: 1 }}
            contentContainerStyle={scrollContentStyle}
            keyboardShouldPersistTaps="handled"
            nestedScrollEnabled
            showsVerticalScrollIndicator={false}
          >
            <View style={formStyle}>
              <View
                style={{
                  borderWidth: 1,
                  borderColor: "#A7F3D0",
                  backgroundColor: "#ECFDF5",
                  borderRadius: 16,
                  padding: 20,
                }}
              >
                <View
                  style={{
                    alignSelf: "center",
                    width: 52,
                    height: 52,
                    borderRadius: 26,
                    backgroundColor: "#D1FAE5",
                    alignItems: "center",
                    justifyContent: "center",
                    marginBottom: 14,
                  }}
                >
                  <Ionicons name="checkmark-circle" size={28} color="#059669" />
                </View>
                <Text style={{ textAlign: "center", fontSize: 18, fontWeight: "700", color: "#111827", marginBottom: 6 }}>
                  {al("verifyYourEmail")}
                </Text>
                <Text style={{ textAlign: "center", fontSize: 13, color: "#4B5563", marginBottom: 4 }}>
                  {t("customer.mobile.screens.authLogin.signupOtpSentPrefix", { digits: SUPABASE_AUTH_OTP_LENGTH })}
                </Text>
                <Text style={{ textAlign: "center", fontSize: 14, fontWeight: "600", color: "#111827", marginBottom: 16 }}>
                  {email.trim()}
                </Text>

                <OtpDigitRow
                  value={signupOtpCode}
                  onChange={(v) => {
                    setSignupOtpCode(v);
                    if (signupOtpError) setSignupOtpError(null);
                  }}
                  onComplete={(code) => {
                    if (!verifyingSignupOtp && isCompleteSupabaseSmsOtp(code)) {
                      void handleVerifySignupOtp(code);
                    }
                  }}
                  disabled={verifyingSignupOtp}
                  autoFocus
                  accessibilityLabelPrefix={al("signupVerificationCodeA11y")}
                />

                {signupOtpError ? (
                  <Text style={{ marginTop: 12, textAlign: "center", fontSize: 12, color: "#EF4444" }}>
                    {signupOtpError}
                  </Text>
                ) : null}

                {captcha.required || !captcha.siteKeyConfigured ? (
                  <AuthTurnstile resetKey={captcha.resetKey} onToken={captcha.setToken} prompted={captcha.prompted} />
                ) : null}

                <TouchableOpacity
                  onPress={() => void handleVerifySignupOtp()}
                  disabled={verifyingSignupOtp || !isCompleteSupabaseSmsOtp(signupOtpCode)}
                  style={{
                    marginTop: 16,
                    backgroundColor: PRIMARY,
                    borderRadius: RADIUS_BUTTON,
                    paddingVertical: 14,
                    alignItems: "center",
                    opacity: verifyingSignupOtp || !isCompleteSupabaseSmsOtp(signupOtpCode) ? 0.6 : 1,
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={al("verifyAndContinueA11y")}
                >
                  {verifyingSignupOtp ? (
                    <ActivityIndicator color="#fff" />
                  ) : (
                    <Text style={{ color: "#fff", fontSize: 15, fontWeight: "700" }}>{al("verifyAndContinue")}</Text>
                  )}
                </TouchableOpacity>

                <TouchableOpacity
                  onPress={() => void handleResendSignupOtp()}
                  disabled={resendingSignupOtp || signupOtpResendCooldown > 0}
                  style={{
                    marginTop: 10,
                    backgroundColor: "#fff",
                    borderRadius: RADIUS_BUTTON,
                    borderWidth: 1,
                    borderColor: "#A7F3D0",
                    paddingVertical: 12,
                    alignItems: "center",
                    opacity: resendingSignupOtp || signupOtpResendCooldown > 0 ? 0.6 : 1,
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={al("resendVerificationCodeA11y")}
                >
                  {resendingSignupOtp ? (
                    <ActivityIndicator color={PRIMARY} />
                  ) : signupOtpResendCooldown > 0 ? (
                    <Text style={{ color: "#374151", fontSize: 14, fontWeight: "600" }}>
                      {t("customer.mobile.screens.authLogin.resendCodeInSeconds", { seconds: signupOtpResendCooldown })}
                    </Text>
                  ) : (
                    <Text style={{ color: "#374151", fontSize: 14, fontWeight: "600" }}>
                      {al("resendVerificationCode")}
                    </Text>
                  )}
                </TouchableOpacity>

                <TouchableOpacity
                  onPress={() => {
                    setAwaitingSignupVerification(false);
                    setSignupOtpCode("");
                    setSignupOtpError(null);
                  }}
                  style={{ marginTop: 14, alignItems: "center" }}
                  accessibilityRole="button"
                  accessibilityLabel={al("goBackEditSignupA11y")}
                >
                  <Text style={{ color: "#6B7280", fontSize: 13 }}>{al("wrongEmailGoBack")}</Text>
                </TouchableOpacity>
              </View>

              <Text style={{ fontSize: 11, color: "#9CA3AF", textAlign: "center", marginTop: 14 }}>
                No code in your inbox? The Supabase &quot;Confirm signup&quot; template must include {"{{ .Token }}"}.
              </Text>
            </View>
          </ScrollView>
        </KeyboardAvoidingView>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView
      edges={["top", "left", "right"]}
      style={{ flex: 1, backgroundColor: Colors.white }}
    >
    <KeyboardAvoidingView
      style={{ flex: 1, backgroundColor: Colors.white }}
      behavior="padding"
      keyboardVerticalOffset={0}
    >
      <ScrollView
        style={{ flex: 1, backgroundColor: Colors.white }}
        contentContainerStyle={scrollContentStyle}
        keyboardShouldPersistTaps="handled"
        nestedScrollEnabled
        showsVerticalScrollIndicator={false}
      >
        <View style={formStyle}>
        {/* Logo accent */}
        <View style={{ alignItems: "center", marginBottom: 8 }}>
          <View
            style={{
              width: 56,
              height: 56,
              borderRadius: 28,
              backgroundColor: PRIMARY_LIGHT,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            <BeautonomiWordmark size={28} color={PRIMARY} showText={false} />
          </View>
        </View>

        <Text
          style={{ textAlign: "center", fontSize: 28, fontWeight: "800", color: "#111827", marginBottom: 6, letterSpacing: -0.3 }}
          accessibilityRole="header"
        >
          {al("welcomeBack")}
        </Text>
        <Text style={{ textAlign: "center", fontSize: 15, color: "#6B7280", lineHeight: 22, marginBottom: bookingLogin ? 10 : 28 }}>
          {bookingLogin ? al("bookingLoginSubtitle") : al("loginSubtitle")}
        </Text>
        {bookingLogin && holdCountdownLabel ? (
          <Text style={{ textAlign: "center", fontSize: 13, color: "#B45309", fontWeight: "600", marginBottom: 12 }}>
            {holdCountdownLabel}
          </Text>
        ) : null}
        {bookingLogin && returnTo ? (
          <TouchableOpacity
            onPress={() => router.replace(resolvePostLoginHref(returnTo) as never)}
            style={{ marginBottom: 16, paddingVertical: 6 }}
            accessibilityRole="link"
          >
            <Text style={{ textAlign: "center", fontSize: 14, fontWeight: "600", color: PRIMARY }}>
              {al("backToBooking")}
            </Text>
          </TouchableOpacity>
        ) : null}

        <Text style={{ textAlign: "center", fontSize: 12, color: "#6B7280", marginBottom: 18 }}>
          {al("continueWithPhoneEmailSocial")}
        </Text>

        {statusMessage ? (
          <View
            style={{
              backgroundColor: params.suspended === "1" ? "#FEF2F2" : "#FFFBEB",
              borderWidth: 1,
              borderColor: params.suspended === "1" ? "#FECACA" : "#FDE68A",
              borderRadius: 12,
              padding: 14,
              marginBottom: 16,
              flexDirection: "row",
              alignItems: "flex-start",
            }}
          >
            <Ionicons
              name="information-circle"
              size={20}
              color={params.suspended === "1" ? "#DC2626" : "#D97706"}
              style={{ marginTop: 1, marginEnd: 10 }}
            />
            <Text
              style={{
                flex: 1,
                fontSize: 14,
                color: params.suspended === "1" ? "#991B1B" : "#92400E",
                lineHeight: 20,
              }}
            >
              {statusMessage}
            </Text>
          </View>
        ) : null}

        {auth.email_provider_enabled && auth.phone_provider_enabled && !otpSent && !isSignup ? (
          <View
            style={{
              flexDirection: "row",
              borderRadius: 14,
              backgroundColor: "#F3F4F6",
              padding: 4,
              marginBottom: 24,
            }}
            accessibilityRole="tablist"
            accessibilityLabel={al("loginMethodSelectionA11y")}
          >
            {([
              { key: "phone", label: al("methodPhone") },
              { key: "email", label: al("methodEmail") },
            ] as const).map((item) => {
              const selected = item.key === "email" ? showEmailForm : !showEmailForm;
              return (
                <TouchableOpacity
                  key={item.key}
                  onPress={() => {
                    setShowEmailForm(item.key === "email");
                    setEmailOtpMode(item.key === "email" && isAppReviewDemoEmail(email));
                    setEmailOtpSent(false);
                    setEmailOtpCode("");
                    setPendingEmailOtp("");
                    setPhoneError(null);
                  }}
                  style={{
                    flex: 1,
                    paddingVertical: 12,
                    borderRadius: 11,
                    backgroundColor: selected ? Colors.white : "transparent",
                    ...(selected
                      ? Platform.select({
                          web: { boxShadow: "0 1px 3px rgba(0,0,0,0.08)" },
                          default: {
                            shadowColor: "#000",
                            shadowOpacity: 0.08,
                            shadowRadius: 3,
                            shadowOffset: { width: 0, height: 1 },
                            elevation: 1,
                          },
                        })
                      : {}),
                  }}
                  accessibilityRole="tab"
                  accessibilityState={{ selected }}
                  accessibilityLabel={item.label}
                >
                  <Text
                    style={{
                      textAlign: "center",
                      fontSize: 14,
                      fontWeight: selected ? "700" : "500",
                      color: selected ? PRIMARY : "#6B7280",
                    }}
                  >
                    {item.label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
        ) : null}

        {otpSent && auth.phone_provider_enabled ? (
          <>
            <Text style={{ fontSize: 13, fontWeight: "600", color: "#374151", marginBottom: 8 }}>
              {t("auth.verifyCode")}
            </Text>
            <Text style={{ fontSize: 12, color: Colors.gray[500], marginBottom: 12 }}>
              {t("customer.mobile.screens.authLogin.smsOtpSentTo", { digits: smsOtpLen })}{" "}
              <Text style={{ fontWeight: "600", color: Colors.gray[700] }}>{pendingPhone}</Text>
            </Text>
            {/* §UX-audit 2026-04: inline success banner — replaces the Alert.alert. */}
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                backgroundColor: "#ECFDF5",
                borderColor: "#A7F3D0",
                borderWidth: 1,
                borderRadius: 12,
                paddingVertical: 10,
                paddingHorizontal: 12,
                marginBottom: 12,
              }}
              accessibilityRole="alert"
              accessibilityLabel={t("customer.mobile.screens.authLogin.smsCodeSentA11y", { digits: smsOtpLen, phone: pendingPhone })}
            >
              <Ionicons name="checkmark-circle" size={18} color="#059669" />
              <Text style={{ flex: 1, color: "#065F46", fontSize: 13, lineHeight: 18 }}>
                {isAppReviewDemoPhone(pendingPhone)
                  ? al("appReviewDemoHint")
                  : t("customer.mobile.screens.authLogin.codeSentValidMinutes", { minutes: smsOtpExpiryMin })}
              </Text>
            </View>
            <OtpDigitRow
              length={smsOtpLen}
              value={token}
              onChange={setToken}
              onComplete={(code) => {
                if (!loading && isCompleteOtpForLength(code, smsOtpLen)) void handleVerifyOtp(code);
              }}
              disabled={loading}
              autoFocus
              smsAutofill
              accessibilityLabelPrefix={al("loginVerificationCodeA11y")}
            />

            {captcha.required || !captcha.siteKeyConfigured ? (
              <AuthTurnstile resetKey={captcha.resetKey} onToken={captcha.setToken} prompted={captcha.prompted} />
            ) : null}

            <TouchableOpacity
              onPress={() => void handleVerifyOtp()}
              disabled={loading || !isCompleteOtpForLength(token, smsOtpLen) || captcha.blocked || captcha.configurationBlocked}
              style={{
                backgroundColor: PRIMARY,
                borderRadius: RADIUS_BUTTON,
                paddingVertical: 16,
                alignItems: "center",
                opacity: loading ? 0.7 : 1,
                marginBottom: 12,
              }}
              accessibilityRole="button"
              accessibilityLabel={al("verifyCodeA11y")}
              accessibilityState={{ disabled: loading }}
            >
              {loading ? (
                <ActivityIndicator color="white" />
              ) : (
                <Text style={{ color: "#fff", fontSize: 16, fontWeight: "700" }}>{al("verifyButton")}</Text>
              )}
            </TouchableOpacity>

            {/* §UX-audit 2026-04: resend + cooldown row. */}
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 12, marginBottom: 4 }}>
              <TouchableOpacity
                onPress={() => void handleResendOtp()}
                disabled={loading || resendingOtp || otpResendIn > 0 || captcha.blocked || captcha.configurationBlocked}
                style={{ paddingVertical: 8, minHeight: 44, justifyContent: "center" }}
                accessibilityRole="button"
                accessibilityLabel={
                  otpResendIn > 0
                    ? t("customer.mobile.screens.authLogin.resendBlockingSecondsA11y", { seconds: otpResendIn })
                    : al("resendVerificationCodeA11y")
                }
                accessibilityState={{ disabled: loading || resendingOtp || otpResendIn > 0 }}
              >
                {resendingOtp ? (
                  <ActivityIndicator size="small" color={Colors.gray[500]} />
                ) : (
                  <Text style={{ fontSize: 14, color: otpResendIn > 0 ? Colors.gray[400] : PRIMARY, fontWeight: "600" }}>
                    {otpResendIn > 0
                      ? t("customer.mobile.screens.authLogin.resendCountdown", { seconds: otpResendIn })
                      : al("resendCode")}
                  </Text>
                )}
              </TouchableOpacity>
              <Text style={{ color: Colors.gray[300] }}>·</Text>
              <TouchableOpacity
                onPress={() => { setOtpSent(false); setToken(""); setPendingPhone(""); setOtpResendIn(0); }}
                disabled={loading}
                style={{ paddingVertical: 8, minHeight: 44, justifyContent: "center" }}
                accessibilityRole="button"
                accessibilityLabel={al("useDifferentNumberA11y")}
              >
                <Text style={{ fontSize: 14, color: Colors.gray[600] }}>{al("useDifferentNumber")}</Text>
              </TouchableOpacity>
            </View>
          </>
        ) : showEmailForm ? (
          <>
            {isSignup ? (
              <Text style={{ textAlign: "center", fontSize: 18, fontWeight: "700", color: "#111827", marginBottom: 20 }}>
                {al("createAccountTitle")}
              </Text>
            ) : null}

            {isSignup && (
              <>
                <Text style={{ fontSize: 13, fontWeight: "600", color: "#374151", marginBottom: 6 }}>{al("fullNameLabel")}</Text>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    borderWidth: 1,
                    borderColor: Colors.gray[200],
                    borderRadius: RADIUS_INPUT,
                    backgroundColor: Colors.gray[50],
                    paddingHorizontal: 16,
                    marginBottom: 16,
                  }}
                >
                  <Ionicons name="person-outline" size={18} color={Colors.gray[400]} />
                  <TextInput
                    style={{ flex: 1, paddingVertical: 14, paddingHorizontal: 10, fontSize: 15, color: "#111827" }}
                    placeholder={al("namePlaceholder")}
                    placeholderTextColor="#9CA3AF"
                    value={fullName}
                    onChangeText={setFullName}
                    autoCapitalize="words"
                    accessibilityLabel={al("fullNameA11y")}
                  />
                </View>
              </>
            )}

            <Text style={{ fontSize: 13, fontWeight: "600", color: "#374151", marginBottom: 6 }}>{al("emailLabel")}</Text>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                borderWidth: 1,
                borderColor: Colors.gray[200],
                borderRadius: RADIUS_INPUT,
                backgroundColor: Colors.gray[50],
                paddingHorizontal: 16,
                marginBottom: 16,
              }}
            >
              <Ionicons name="mail-outline" size={18} color={Colors.gray[400]} />
              <TextInput
                style={{ flex: 1, paddingVertical: 14, paddingHorizontal: 10, fontSize: 15, color: Colors.gray[900] }}
                placeholder={al("emailPlaceholder")}
                placeholderTextColor="#9CA3AF"
                value={email}
                onChangeText={(t) => {
                  setEmail(t);
                  if (isAppReviewDemoEmail(t)) {
                    setEmailOtpMode(true);
                    setPassword("");
                    setEmailOtpSent(false);
                    setEmailOtpCode("");
                    setPendingEmailOtp("");
                  }
                }}
                keyboardType="email-address"
                autoCapitalize="none"
                autoComplete="email"
                textContentType="emailAddress"
                importantForAutofill="yes"
                accessibilityLabel={al("emailA11y")}
              />
            </View>

            {(isSignup || !emailOtpMode) && (
              <>
                <Text style={{ fontSize: 13, fontWeight: "600", color: "#374151", marginBottom: 6 }}>{al("passwordLabel")}</Text>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    borderWidth: 1,
                    borderColor: Colors.gray[200],
                    borderRadius: RADIUS_INPUT,
                    backgroundColor: Colors.gray[50],
                    paddingHorizontal: 16,
                    marginBottom: 20,
                  }}
                >
                  <Ionicons name="lock-closed-outline" size={18} color={Colors.gray[400]} />
                  <TextInput
                    style={{ flex: 1, paddingVertical: 14, paddingHorizontal: 10, fontSize: 15, color: Colors.gray[900] }}
                    placeholder={isSignup ? al("passwordSignupPlaceholder") : al("passwordLoginPlaceholder")}
                    placeholderTextColor="#9CA3AF"
                    value={password}
                    onChangeText={setPassword}
                    secureTextEntry={!showPassword}
                    autoComplete={isSignup ? "new-password" : "current-password"}
                    textContentType={isSignup ? "newPassword" : "password"}
                    importantForAutofill="yes"
                    accessibilityLabel={al("passwordA11y")}
                  />
                  <TouchableOpacity
                    onPress={() => setShowPassword((v) => !v)}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  >
                    <Ionicons name={showPassword ? "eye-off-outline" : "eye-outline"} size={20} color="#6B7280" />
                  </TouchableOpacity>
                </View>
              </>
            )}

            {!isSignup && emailOtpMode && emailOtpSent && (
              <>
                <Text style={{ fontSize: 13, fontWeight: "600", color: "#374151", marginBottom: 8 }}>
                  {al("verificationCodeLabel")}
                </Text>
                <Text style={{ fontSize: 12, color: Colors.gray[500], marginBottom: 12 }}>
                  {t("customer.mobile.screens.authLogin.emailOtpSentLead", { digits: emailOtpLen })}{" "}
                  <Text style={{ fontWeight: "600", color: Colors.gray[700] }}>
                    {pendingEmailOtp || email.trim()}
                  </Text>{" "}
                  {t("customer.mobile.screens.authLogin.emailOtpValidFor", { minutes: emailOtpExpiryMin })}
                </Text>
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    backgroundColor: "#ECFDF5",
                    borderColor: "#A7F3D0",
                    borderWidth: 1,
                    borderRadius: 12,
                    paddingVertical: 10,
                    paddingHorizontal: 12,
                    marginBottom: 12,
                  }}
                  accessibilityRole="alert"
                >
                  <Ionicons name="checkmark-circle" size={18} color="#059669" />
                  <Text style={{ flex: 1, color: "#065F46", fontSize: 13 }}>
                    {isAppReviewDemoEmail(pendingEmailOtp || email)
                      ? al("appReviewDemoHint")
                      : al("codeSentCheckInbox")}
                  </Text>
                </View>
                <OtpDigitRow
                  length={emailOtpLen}
                  value={emailOtpCode}
                  onChange={setEmailOtpCode}
                  onComplete={(code) => {
                    if (!loading && isCompleteOtpForLength(code, emailOtpLen)) void handleVerifyEmailOtp(code);
                  }}
                  disabled={loading}
                  autoFocus
                  accessibilityLabelPrefix={al("emailVerificationCodeA11y")}
                />
                {captcha.required || !captcha.siteKeyConfigured ? (
                  <AuthTurnstile resetKey={captcha.resetKey} onToken={captcha.setToken} prompted={captcha.prompted} />
                ) : null}
                <TouchableOpacity
                  onPress={() => void handleVerifyEmailOtp()}
                  disabled={loading || !isCompleteOtpForLength(emailOtpCode, emailOtpLen)}
                  style={{
                    backgroundColor: PRIMARY,
                    borderRadius: RADIUS_INPUT,
                    paddingVertical: 16,
                    alignItems: "center",
                    opacity: loading ? 0.7 : 1,
                    marginBottom: 12,
                    marginTop: 8,
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={al("verifyEmailCodeA11y")}
                >
                  {loading ? (
                    <ActivityIndicator color="white" />
                  ) : (
                    <Text style={{ color: "#fff", fontSize: 16, fontWeight: "700" }}>{al("verifyButton")}</Text>
                  )}
                </TouchableOpacity>

                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 12 }}>
                  <TouchableOpacity
                    onPress={() => void handleResendEmailOtp()}
                    disabled={loading || resendingEmailOtp || emailOtpResendIn > 0}
                    style={{ paddingVertical: 8, minHeight: 44, justifyContent: "center" }}
                    accessibilityRole="button"
                    accessibilityLabel={
                      emailOtpResendIn > 0
                        ? t("customer.mobile.screens.authLogin.resendBlockingSecondsA11y", {
                            seconds: emailOtpResendIn,
                          })
                        : al("resendVerificationCodeA11y")
                    }
                    accessibilityState={{ disabled: loading || resendingEmailOtp || emailOtpResendIn > 0 }}
                  >
                    {resendingEmailOtp ? (
                      <ActivityIndicator size="small" color={Colors.gray[500]} />
                    ) : (
                      <Text style={{ fontSize: 14, color: emailOtpResendIn > 0 ? Colors.gray[400] : PRIMARY, fontWeight: "600" }}>
                        {emailOtpResendIn > 0
                          ? t("customer.mobile.screens.authLogin.resendCountdown", { seconds: emailOtpResendIn })
                          : al("resendCode")}
                      </Text>
                    )}
                  </TouchableOpacity>
                  <Text style={{ color: Colors.gray[300] }}>·</Text>
                  <TouchableOpacity
                    onPress={() => {
                      setEmailOtpSent(false);
                      setEmailOtpCode("");
                      setPendingEmailOtp("");
                      setEmailOtpResendIn(0);
                    }}
                    disabled={loading}
                    style={{ paddingVertical: 8, minHeight: 44, justifyContent: "center" }}
                    accessibilityRole="button"
                    accessibilityLabel={al("useDifferentEmailA11y")}
                  >
                    <Text style={{ fontSize: 14, color: Colors.gray[600] }}>{al("useDifferentEmail")}</Text>
                  </TouchableOpacity>
                </View>
              </>
            )}

            {!isSignup && emailOtpMode && !emailOtpSent && (
              <>
                <Text style={{ fontSize: 12, color: Colors.gray[500], marginBottom: 12 }}>
                  {t("customer.mobile.screens.authLogin.emailOtpIntro", {
                    digits: emailOtpLen,
                    minutes: emailOtpExpiryMin,
                    minuteWord:
                      emailOtpExpiryMin === 1 ? al("minuteSingular") : al("minutePlural"),
                  })}
                </Text>
                {captcha.required || !captcha.siteKeyConfigured ? (
                  <AuthTurnstile resetKey={captcha.resetKey} onToken={captcha.setToken} prompted={captcha.prompted} />
                ) : null}
                <TouchableOpacity
                  onPress={handleSendEmailOtp}
                  disabled={loading || captcha.blocked || captcha.configurationBlocked}
                  style={{
                    backgroundColor: PRIMARY,
                    borderRadius: RADIUS_INPUT,
                    paddingVertical: 16,
                    alignItems: "center",
                    opacity: loading ? 0.7 : 1,
                    marginBottom: 12,
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={al("sendEmailCodeA11y")}
                >
                  {loading ? (
                    <ActivityIndicator color="white" />
                  ) : (
                    <Text style={{ color: "#fff", fontSize: 16, fontWeight: "700" }}>{al("sendCode")}</Text>
                  )}
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={() => {
                    setEmailOtpMode(false);
                    setEmailOtpSent(false);
                    setEmailOtpCode("");
                    setPendingEmailOtp("");
                  }}
                  disabled={loading}
                  style={{ paddingVertical: 8 }}
                >
                  <Text style={{ textAlign: "center", fontSize: 14, color: "#6B7280" }}>{al("usePasswordInstead")}</Text>
                </TouchableOpacity>
              </>
            )}

            {(captcha.required || !captcha.siteKeyConfigured) && (isSignup || !emailOtpMode) ? (
              <AuthTurnstile resetKey={captcha.resetKey} onToken={captcha.setToken} prompted={captcha.prompted} />
            ) : null}

            {(isSignup || !emailOtpMode) && (
              <TouchableOpacity
                onPress={handleEmailSubmit}
                disabled={loading || captcha.blocked || captcha.configurationBlocked}
                style={{
                  backgroundColor: PRIMARY,
                  borderRadius: RADIUS_INPUT,
                  paddingVertical: 16,
                  alignItems: "center",
                  opacity: loading ? 0.7 : 1,
                  marginBottom: 12,
                }}
                accessibilityRole="button"
                accessibilityLabel={isSignup ? t("auth.signup") : t("auth.login")}
                accessibilityState={{ disabled: loading }}
              >
                {loading ? (
                  <ActivityIndicator color="white" />
                ) : (
                  <Text style={{ color: "#fff", fontSize: 16, fontWeight: "700" }}>
                    {isSignup ? t("auth.signup") : t("auth.login")}
                  </Text>
                )}
              </TouchableOpacity>
            )}

            {!isSignup && !emailOtpMode && (
              <>
                <TouchableOpacity
                  onPress={() =>
                    router.push({
                      pathname: "/(auth)/forgot-password",
                      ...(returnTo ? { params: { return_to: returnTo } } : {}),
                    } as never)
                  }
                  style={{ paddingVertical: 8 }}
                  accessibilityRole="link"
                  accessibilityLabel={al("forgotPasswordA11y")}
                >
                  <Text style={{ textAlign: "center", fontSize: 14, color: PRIMARY, fontWeight: "600" }}>
                    {al("forgotPasswordPrompt")}
                  </Text>
                </TouchableOpacity>
                {auth.email_provider_enabled && (
                  <TouchableOpacity
                    onPress={() => {
                      setEmailOtpMode(true);
                      setPassword("");
                      setEmailOtpSent(false);
                      setEmailOtpCode("");
                      setPendingEmailOtp("");
                    }}
                    disabled={loading}
                    style={{ paddingVertical: 8 }}
                  >
                    <Text style={{ textAlign: "center", fontSize: 14, color: "#6B7280" }}>
                      {al("signInWithEmailCodeLead")}{" "}
                      <Text style={{ fontWeight: "700", color: PRIMARY }}>{al("emailCodeHighlight")}</Text>
                      {al("signInWithEmailCodeTrail")}
                    </Text>
                  </TouchableOpacity>
                )}
              </>
            )}

            <TouchableOpacity
              onPress={() => {
                setIsSignup(!isSignup);
                setEmailOtpMode(false);
                setEmailOtpSent(false);
                setEmailOtpCode("");
                setPendingEmailOtp("");
              }}
              disabled={loading}
              style={{ paddingVertical: 8 }}
            >
              <Text style={{ textAlign: "center", fontSize: 14, color: "#6B7280" }}>
                {isSignup ? `${al("alreadyHaveAccount")} ` : `${al("dontHaveAccount")} `}
                <Text style={{ fontWeight: "700", color: PRIMARY }}>
                  {isSignup ? t("auth.login") : t("auth.signup")}
                </Text>
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              onPress={() => {
                setShowEmailForm(false);
                setEmail("");
                setPassword("");
                setFullName("");
                setEmailOtpMode(false);
                setEmailOtpSent(false);
                setEmailOtpCode("");
                setPendingEmailOtp("");
              }}
              disabled={loading}
              style={{ paddingVertical: 8 }}
            >
              <Text style={{ textAlign: "center", fontSize: 14, color: "#6B7280", textDecorationLine: "underline" }}>
                {al("back")}
              </Text>
            </TouchableOpacity>
          </>
        ) : (
          <>
            {auth.phone_provider_enabled && (
              <>
            {/* Phone input with country code */}
            <Text style={{ fontSize: 13, fontWeight: "600", color: "#374151", marginBottom: 6 }}>{al("phoneNumberLabel")}</Text>
            <View
              style={{
                flexDirection: "row",
                borderWidth: 1,
                borderColor: phoneError ? "#EF4444" : "#E5E7EB",
                borderRadius: RADIUS_INPUT,
                overflow: "hidden",
                marginBottom: phoneError ? 4 : 12,
              }}
            >
              <TouchableOpacity
                onPress={() => { setShowCountryPicker(true); setCountrySearch(""); }}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  backgroundColor: "#F3F4F6",
                  paddingHorizontal: 12,
                  borderRightWidth: 1,
                  borderRightColor: "#E5E7EB",
                }}
                accessibilityRole="button"
                accessibilityLabel={t("customer.mobile.screens.authLogin.countryCodeA11y", { country: selectedCountry?.label ?? countryCode })}
              >
                <Text style={{ fontSize: 18, marginEnd: 4 }}>{selectedCountry?.flag ?? "🌍"}</Text>
                <Text style={{ fontSize: 15, fontWeight: "600", color: "#111827", marginEnd: 4 }}>{countryCode}</Text>
                <Ionicons name="chevron-down" size={14} color="#6B7280" />
              </TouchableOpacity>
              <TextInput
                style={{
                  flex: 1,
                  backgroundColor: "#FAFAFA",
                  paddingHorizontal: 14,
                  paddingVertical: 14,
                  fontSize: 15,
                  color: "#111827",
                }}
                placeholder={al("nationalPhonePlaceholder")}
                placeholderTextColor="#9CA3AF"
                value={phoneNumber}
                onChangeText={handlePhoneChange}
                keyboardType="phone-pad"
                accessibilityLabel={al("phoneA11y")}
                textContentType="telephoneNumber"
                autoComplete="tel-national"
                returnKeyType="send"
                importantForAutofill="yes"
              />
            </View>
            {phoneError ? (
              <Text style={{ fontSize: 12, color: "#EF4444", marginBottom: 8 }}>{phoneError}</Text>
            ) : null}
            <Text style={{ fontSize: 12, color: "#6B7280", marginBottom: 10, lineHeight: 18 }}>
              {t("customer.mobile.components.phoneInput.nationalNumberHint")}
            </Text>

            <Text style={{ fontSize: 12, color: "#6B7280", marginBottom: 20, lineHeight: 18 }}>
              {t("customer.mobile.screens.authLogin.smsDisclaimer", {
                digits: smsOtpLen,
                minutes: smsOtpExpiryMin,
                minuteWord:
                  smsOtpExpiryMin === 1 ? al("minuteSingular") : al("minutePlural"),
              })}{" "}
              <Text
                style={{ fontWeight: "600", color: "#111827", textDecorationLine: "underline" }}
                onPress={() => Linking.openURL(webPrivacyPolicyUrl()).catch(() => {})}
              >
                {al("privacyLink")}
              </Text>
              {" · "}
              <Text
                style={{ fontWeight: "600", color: "#111827", textDecorationLine: "underline" }}
                onPress={() => Linking.openURL(webCustomerEulaUrl()).catch(() => {})}
              >
                {al("termsLink")}
              </Text>
              {" · "}
              <Text
                style={{ fontWeight: "600", color: "#111827", textDecorationLine: "underline" }}
                onPress={() => Linking.openURL(webCookiePolicyUrl()).catch(() => {})}
              >
                {al("cookiesLink")}
              </Text>
            </Text>

            {captcha.required || !captcha.siteKeyConfigured ? (
              <AuthTurnstile resetKey={captcha.resetKey} onToken={captcha.setToken} prompted={captcha.prompted} />
            ) : null}

            <TouchableOpacity
              onPress={handleSendOtp}
              disabled={loading || captcha.blocked || captcha.configurationBlocked}
              style={{
                backgroundColor: PRIMARY,
                borderRadius: RADIUS_INPUT,
                paddingVertical: 16,
                alignItems: "center",
                opacity: loading ? 0.7 : 1,
                marginBottom: 24,
              }}
              accessibilityRole="button"
              accessibilityLabel={al("continuePhoneA11y")}
              accessibilityState={{ disabled: loading }}
            >
              {loading ? (
                <ActivityIndicator color="white" />
              ) : (
                <Text style={{ color: "#fff", fontSize: 16, fontWeight: "700" }}>{al("continueCta")}</Text>
              )}
            </TouchableOpacity>
              </>
            )}

            {showAltAfterPhone && (
              <>
                {auth.phone_provider_enabled && (
                <View style={{ flexDirection: "row", alignItems: "center", marginBottom: 24 }}>
                  <View style={{ flex: 1, height: 1, backgroundColor: "#E5E7EB" }} />
                  <Text style={{ marginHorizontal: contentPadding, fontSize: 13, color: "#9CA3AF" }}>{al("orDivider")}</Text>
                  <View style={{ flex: 1, height: 1, backgroundColor: "#E5E7EB" }} />
                </View>
                )}

                {hasSocialAuth && (
                  <>
                    {socialAuth.google && (
                      <TouchableOpacity
                        onPress={() => void handleSocialOAuth("google")}
                        disabled={loading}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "center",
                          borderWidth: 1,
                          borderColor: "#E5E7EB",
                          borderRadius: RADIUS_INPUT,
                          paddingVertical: 14,
                          marginBottom: 12,
                          backgroundColor: "#fff",
                        }}
                        accessibilityRole="button"
                        accessibilityLabel={al("continueGoogleA11y")}
                      >
                        <Ionicons name="logo-google" size={20} color="#4285F4" style={{ marginEnd: 10 }} />
                        <Text style={{ fontSize: 15, color: "#111827", fontWeight: "500" }}>{al("continueGoogle")}</Text>
                      </TouchableOpacity>
                    )}

                    {socialAuth.apple && Platform.OS === "ios" ? (
                      <AppleAuthButton
                        onPress={() => void handleSocialOAuth("apple")}
                        disabled={loading}
                      />
                    ) : socialAuth.apple ? (
                      <TouchableOpacity
                        onPress={() => void handleSocialOAuth("apple")}
                        disabled={loading}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "center",
                          borderWidth: 1,
                          borderColor: "#E5E7EB",
                          borderRadius: RADIUS_INPUT,
                          paddingVertical: 14,
                          marginBottom: 12,
                          backgroundColor: "#fff",
                        }}
                        accessibilityRole="button"
                        accessibilityLabel={al("continueAppleA11y")}
                      >
                        <Ionicons name="logo-apple" size={20} color="#000" style={{ marginEnd: 10 }} />
                        <Text style={{ fontSize: 15, color: "#111827", fontWeight: "500" }}>{al("continueApple")}</Text>
                      </TouchableOpacity>
                    ) : null}
                  </>
                )}

                {auth.email_provider_enabled && !auth.phone_provider_enabled && (
                  <TouchableOpacity
                    onPress={() => setShowEmailForm(true)}
                    disabled={loading}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "center",
                      borderWidth: 1,
                      borderColor: "#E5E7EB",
                      borderRadius: RADIUS_INPUT,
                      paddingVertical: 14,
                      marginBottom: 12,
                      backgroundColor: "#fff",
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={al("continueEmailA11y")}
                  >
                    <Ionicons name="mail-outline" size={20} color="#6B7280" style={{ marginEnd: 10 }} />
                    <Text style={{ fontSize: 15, color: "#111827", fontWeight: "500" }}>{al("continueEmail")}</Text>
                  </TouchableOpacity>
                )}
              </>
            )}

            {/* Sign up link */}
            <View style={{ marginTop: 16 }}>
              <TouchableOpacity
                onPress={goToSignup}
                accessibilityRole="link"
              >
                <Text style={{ textAlign: "center", fontSize: 14, color: "#6B7280" }}>
                  {al("dontHaveAccount")}{" "}
                  <Text style={{ fontWeight: "700", color: PRIMARY }}>{al("signUpCta")}</Text>
                </Text>
              </TouchableOpacity>
            </View>

            <TouchableOpacity
              onPress={() => router.replace("/(app)/(tabs)/home" as never)}
              style={{ marginTop: 20, paddingVertical: 8 }}
              accessibilityRole="link"
              accessibilityLabel={al("browseWithoutAccountA11y")}
            >
              <Text style={{ textAlign: "center", fontSize: 14, fontWeight: "600", color: "#6B7280" }}>
                {al("browseWithoutAccount")}
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              onPress={() => router.push("/(auth)/safety-and-age" as never)}
              style={{ marginTop: 8, paddingVertical: 8 }}
              accessibilityRole="link"
              accessibilityLabel={t("customer.mobile.screens.authSafetyAndAge.linkLabel")}
            >
              <Text style={{ textAlign: "center", fontSize: 14, fontWeight: "600", color: PRIMARY }}>
                {t("customer.mobile.screens.authSafetyAndAge.linkLabel")}
              </Text>
            </TouchableOpacity>
          </>
        )}
        </View>
      </ScrollView>

      {/* Country code picker modal */}
      <Modal
        visible={showCountryPicker}
        transparent
        animationType="slide"
        onRequestClose={() => setShowCountryPicker(false)}
      >
        <Pressable
          style={{ flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(0,0,0,0.4)" }}
          onPress={() => setShowCountryPicker(false)}
        >
          <Pressable
            style={{ backgroundColor: "#fff", borderTopLeftRadius: 24, borderTopRightRadius: 24, maxHeight: "70%" }}
            onPress={(e) => e.stopPropagation()}
          >
            <View style={{ alignItems: "center", paddingTop: 12, paddingBottom: 4 }}>
              <View style={{ width: 40, height: 4, borderRadius: 2, backgroundColor: "#D1D5DB" }} />
            </View>
            <View style={{ paddingHorizontal: contentPadding, paddingVertical: 12, borderBottomWidth: 1, borderColor: "#F3F4F6" }}>
              <Text style={{ textAlign: "center", fontWeight: "700", fontSize: 17, color: "#111827", marginBottom: 12 }}>
                {t("customer.mobile.components.phoneInput.selectCountryTitle")}
              </Text>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  backgroundColor: "#F3F4F6",
                  borderRadius: 10,
                  paddingHorizontal: 12,
                }}
              >
                <Ionicons name="search" size={16} color="#9CA3AF" />
                <TextInput
                  style={{ flex: 1, paddingVertical: 10, paddingHorizontal: 8, fontSize: 15, color: "#111827" }}
                  placeholder={t("customer.mobile.components.phoneInput.searchCountry")}
                  placeholderTextColor="#9CA3AF"
                  value={countrySearch}
                  onChangeText={setCountrySearch}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
              </View>
            </View>
            <FlatList
              {...verticalFlatListPerf}
              data={filteredCountries}
              keyExtractor={(c) => c.code}
              keyboardShouldPersistTaps="handled"
              renderItem={({ item: c }) => (
                <TouchableOpacity
                  onPress={() => {
                    setCountryCode(c.code);
                    setShowCountryPicker(false);
                    setPhoneError(phoneNumber.trim() ? phoneLengthError(phoneNumber, c.code) : null);
                  }}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    paddingVertical: 14,
                    paddingHorizontal: contentPadding,
                    borderBottomWidth: 1,
                    borderColor: "#F9FAFB",
                  }}
                >
                  <Text style={{ fontSize: 20, marginEnd: 12 }}>{c.flag}</Text>
                  <Text
                    style={{
                      flex: 1,
                      fontSize: 15,
                      color: countryCode === c.code ? PRIMARY : "#111827",
                      fontWeight: countryCode === c.code ? "700" : "400",
                    }}
                  >
                    {c.label}
                  </Text>
                  {countryCode === c.code && <Ionicons name="checkmark-circle" size={20} color={PRIMARY} />}
                </TouchableOpacity>
              )}
            />
          </Pressable>
        </Pressable>
      </Modal>
    </KeyboardAvoidingView>
    </SafeAreaView>
  );
}
