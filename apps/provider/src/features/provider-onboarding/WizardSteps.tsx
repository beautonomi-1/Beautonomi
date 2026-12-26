import { type ComponentProps, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  useTranslation,
  BOOKING_POLICY_PRESETS,
  DEFAULT_BOOKING_POLICY_PRESET,
  ONBOARDING_POLICY_MORE_PRESETS,
  ONBOARDING_POLICY_PRIMARY_PRESETS,
  type BookingPolicyPresetId,
} from "@beautonomi/i18n";
import * as Location from "expo-location";
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ActivityIndicator,
  FlatList,
  Switch,
  Alert,
  Modal,
  Pressable,
  Image,
  Platform,
  useWindowDimensions,
} from "react-native";
import { Image as ExpoImage } from "expo-image";
import * as ImagePicker from "expo-image-picker";
import * as Haptics from "expo-haptics";
import { AppDateTimePicker } from "@/components/ui/AppDateTimePicker";
import { Ionicons } from "@expo/vector-icons";
import { api } from "@/lib/api-client";
import { supabase } from "@/lib/supabase/client";
import {
  isCompleteSupabaseSmsOtp,
  normalizeSupabaseAuthPhone,
  normalizeSupabaseSmsOtpToken,
  SUPABASE_AUTH_OTP_LENGTH,
  SUPABASE_EMAIL_OTP_RESEND_COOLDOWN_SECONDS,
} from "@/lib/supabase-sms-otp";
import {
  COUNTRY_CODES,
  type CountryCodeOption,
  composeE164FromNational,
  splitPhoneForNationalInput,
  validateNationalPhoneDigits,
} from "@/lib/phone-country-codes";
import { appendUploadFile } from "@/lib/form-data-file";
import {
  appleDisplayNameFallback,
  composeLegalDobIso,
  countryFilterIso2FromStorage,
  daysInMonth,
  formatLegalDobDisplay,
  isApplePrimaryIdentity,
  isMailableEmail,
  LEGAL_DOB_MONTHS,
  legalDobYearRange,
  parseLegalDobIso,
  resolveGlobalCategoryIconUri,
  validateLegalDobParts,
} from "@beautonomi/utils";
import { getDeviceDefaultCountryDial } from "@/lib/phone";
import { stripHtmlToPlainText } from "@/lib/htmlPlainText";
import { AddressAutocomplete, type ParsedAddress } from "@/components/ui/AddressAutocomplete";
import { AddressCountryPicker } from "@/components/AddressCountryPicker";
import { StaticMapImage } from "@/components/ui/StaticMapImage";
import { AddressMapPinModal } from "@/components/AddressMapPinModal";
import { useTrackedRestorableOverlay } from "@/hooks/useTrackedRestorableOverlay";
import { reverseGeocodeCoordinates } from "@/lib/reverse-geocode-address";
import { OtpDigitRow } from "@/components/OtpDigitRow";
import { twStyle } from "@/lib/twStyle";
import { Colors } from "@/constants/colors";
import { getBackendUrl } from "@/config/public-env";
import { getTenantDefaultCurrency } from "@/lib/config-bundle";
import { useConfigBundle } from "@/providers/ConfigBundleProvider";
import { useInAppBanner } from "@/providers/InAppBannerProvider";
import { verificationPolicyFromBundle } from "@/lib/verification/policy";
import {
  TravelFeesEditor,
  formatTravelFeesSummary,
  type PlatformTravelLimits,
} from "@/features/travel-fees/TravelFeesEditor";
import { verticalFlatListPerf } from "@/lib/flatListPerformance";
import { ensureForegroundLocationPermission, PERMISSION_COPY } from "@/lib/native-permissions";
import { useImagePicker } from "@/hooks/useImagePicker";
import { useApi } from "@/hooks/useApi";
import { useOnboardingWizard } from "./OnboardingWizardContext";
import { useAuth } from "@/providers/AuthProvider";
import { isAppReviewDemoUserId, APP_REVIEW_DEMO_EMAIL, APP_REVIEW_DEMO_PHONE } from "@/lib/auth/app-review-demo";
import { defaultBillingPeriod } from "@/lib/subscription/start-paid-checkout";
import { filterPricingPlansForOnboarding } from "@/lib/pricing/onboarding-pricing-plan-filter";
import { shouldUseAppleIap } from "@/lib/iap/platform";
import { OnboardingTextField } from "./OnboardingTextField";
import { FocusAwareTextInput } from "./FocusAwareTextInput";
import { KeyboardDoneAccessory } from "./KeyboardDoneAccessory";
import { useOnboardingScroll } from "./OnboardingScrollContext";
import { useAutoFocus } from "./useAutoFocus";
import { coerceOwnerPhoneToE164ForForm, isValidOwnerPhoneE164, phoneNumbersMatchProfile } from "./onboarding-phone";
import { DEFAULT_COUNTRY_NAME, zoneSuggestInvalidationPatch } from "./state";
import type { BusinessType, OnboardingServiceAddon, TeamSize, TerminalOwnershipStatus, TerminalVendor, TerminalCountRange, TerminalActiveUsageStatus, TerminalInterestLevel } from "./types";
import { ServiceFormFields } from "@/features/catalogue/ServiceFormFields";
import {
  defaultOnboardingFormState,
  formStateToOnboardingService,
  onboardingServiceToFormState,
} from "@/features/catalogue/onboarding-service-adapter";
import {
  FALLBACK_AVAILABILITY_OPTIONS,
  FALLBACK_DURATION_OPTIONS,
  FALLBACK_EXTRA_TIME_OPTIONS,
  FALLBACK_PRICE_TYPE_OPTIONS,
  FALLBACK_TAX_RATE_OPTIONS,
  type ServiceFormState,
} from "@/features/catalogue/service-form-state";
import type { RefDataOption } from "@/features/catalogue/types";
import { DirectionalIcon } from "@/components/ui/DirectionalIcon";
import { alertAfterSheetsHidden } from "@/lib/after-modal-settled";

const labelCls = "mb-1.5 text-[13px] font-semibold tracking-wide text-slate-800";
const inputCls =
  "rounded-[1.5rem] border border-slate-200 bg-white px-5 py-4 text-base text-slate-900 shadow-sm";

const KEYBOARD_ACCESSORY = {
  phone: "provider-onboarding-phone",
  vat: "provider-onboarding-vat",
  addonPrice: "provider-onboarding-addon-price",
  addonDuration: "provider-onboarding-addon-duration",
  software: "provider-onboarding-software",
  payroll: "provider-onboarding-payroll",
} as const;

function useOw() {
  const { t } = useTranslation();
  return useCallback(
    (key: string, opts?: Record<string, unknown>) =>
      t(`provider.mobile.screens.onboardingWizard.${key}`, opts) as string,
    [t],
  );
}

// ─── Step 1: Team size ───────────────────────────────────────────────────────

type TeamSizeOpt = {
  id: TeamSize;
  title: string;
  sub: string;
  icon: ComponentProps<typeof Ionicons>["name"];
};

function Step1TeamSize() {
  const { formData, updateFormData } = useOnboardingWizard();
  const ow = useOw();
  const opts: TeamSizeOpt[] = [
    {
      id: "freelancer",
      title: ow("teamSize.freelancerTitle"),
      sub: ow("teamSize.freelancerSub"),
      icon: "person-outline",
    },
{ id: "small", title: ow("teamSize.smallTitle"), sub: ow("teamSize.smallSub"), icon: "people-outline" },
{ id: "medium", title: ow("teamSize.mediumTitle"), sub: ow("teamSize.mediumSub"), icon: "business-outline" },
    {
      id: "large",
      title: ow("teamSize.largeTitle"),
      sub: ow("teamSize.largeSub"),
      icon: "storefront-outline",
    },
  ];
  return (
    <View style={twStyle("gap-4")}>
      <View style={twStyle("mb-2 rounded-[1.5rem] bg-slate-50 px-5 py-4")}>
        <Text style={twStyle("text-[15px] leading-[22px] text-slate-600")}>
          {ow("teamSize.intro")}
        </Text>
      </View>
      {opts.map((o) => {
        const sel = formData.team_size === o.id;
        return (
          <TouchableOpacity
            key={o.id}
            onPress={() => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              updateFormData({
                team_size: o.id,
                business_type: o.id === "freelancer" ? "mobile" : "salon",
              });
            }}
            style={twStyle(
              `rounded-[1.5rem] border p-5 flex-row items-center gap-4 ${sel ? "border-primary bg-primary/10 shadow-sm" : "border-slate-100 bg-white shadow-sm"}`
            )}
            accessibilityRole="button"
            accessibilityLabel={o.title}
            accessibilityState={{ selected: sel }}
          >
            <View
              style={twStyle(
                `h-12 w-12 items-center justify-center rounded-full ${sel ? "bg-primary" : "bg-slate-50"}`
              )}
            >
              <Ionicons name={o.icon} size={22} color={sel ? "#fff" : "#64748b"} />
            </View>
            <View style={twStyle("flex-1")}>
              <Text
                style={twStyle(
                  `text-[17px] font-semibold ${sel ? "text-slate-900" : "text-slate-800"}`
                )}
              >
                {o.title}
              </Text>
              <Text style={twStyle("mt-1 text-[14px] text-slate-500")}>{o.sub}</Text>
            </View>
            {sel ? (
              <Ionicons name="checkmark-circle" size={24} color={Colors.primary} />
            ) : (
              <View style={twStyle("h-6 w-6 rounded-full border-2 border-slate-200")} />
            )}
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

// ─── Step 2: Identity ────────────────────────────────────────────────────────

function DobFieldsSection({
  dateOfBirth,
  onChange,
}: {
  dateOfBirth?: string;
  onChange: (iso: string) => void;
}) {
  const ow = useOw();
  const parts = parseLegalDobIso(dateOfBirth);
  const [day, setDay] = useState<number | null>(parts.day);
  const [month, setMonth] = useState<number | null>(parts.month);
  const [year, setYear] = useState<number | null>(parts.year);
  const [showDay, setShowDay] = useState(false);
  const [showMonth, setShowMonth] = useState(false);
  const [showYear, setShowYear] = useState(false);

  useEffect(() => {
    const p = parseLegalDobIso(dateOfBirth);
    setDay(p.day);
    setMonth(p.month);
    setYear(p.year);
  }, [dateOfBirth]);

  const commit = useCallback(
    (next: { day: number | null; month: number | null; year: number | null }) => {
      const iso = composeLegalDobIso(next);
      onChange(iso);
      if (iso) {
        void api.patch("/api/me/profile", { date_of_birth: iso }).catch(() => {
          /* saved on submit if offline */
        });
      }
    },
    [onChange],
  );

  const years = useMemo(() => legalDobYearRange({ minAge: 18, maxAge: 100 }), []);
  const monthLabel = month != null ? ow(`dob.months.${month}`) : ow("dob.month");
  const maxDay = year != null && month != null ? daysInMonth(year, month) : 31;
  const dayOptions = Array.from({ length: maxDay }, (_, i) => i + 1);
  const dobError =
    day != null && month != null && year != null
      ? validateLegalDobParts({ day, month, year }, { minAge: 18 })
      : null;

  return (
    <View>
<Text style={twStyle(labelCls)}>{ow("dob.label")}</Text>
      <Text style={twStyle("mb-2 text-xs leading-5 text-gray-500")}>
{ow("dob.hint")}
      </Text>
      <View style={twStyle("flex-row gap-2")}>
        <TouchableOpacity
          onPress={() => {
            setShowDay(true);
            setShowMonth(false);
            setShowYear(false);
          }}
          style={twStyle("flex-1 rounded-xl border border-gray-200 bg-white px-3 py-3.5 flex-row items-center justify-between")}
          accessibilityRole="button"
accessibilityLabel={ow("dob.selectDayA11y")}
        >
          <Text style={twStyle(day != null ? "text-gray-900" : "text-gray-400")}>{day ?? ow("dob.day")}</Text>
          <Ionicons name="chevron-down" size={14} color="#9ca3af" />
        </TouchableOpacity>
        <TouchableOpacity
          onPress={() => {
            setShowMonth(true);
            setShowDay(false);
            setShowYear(false);
          }}
          style={twStyle("flex-[1.4] rounded-xl border border-gray-200 bg-white px-3 py-3.5 flex-row items-center justify-between")}
          accessibilityRole="button"
accessibilityLabel={ow("dob.selectMonthA11y")}
        >
          <Text style={twStyle(month != null ? "text-gray-900" : "text-gray-400")}>{monthLabel}</Text>
          <Ionicons name="chevron-down" size={14} color="#9ca3af" />
        </TouchableOpacity>
        <TouchableOpacity
          onPress={() => {
            setShowYear(true);
            setShowDay(false);
            setShowMonth(false);
          }}
          style={twStyle("flex-1 rounded-xl border border-gray-200 bg-white px-3 py-3.5 flex-row items-center justify-between")}
          accessibilityRole="button"
accessibilityLabel={ow("dob.selectYearA11y")}
        >
          <Text style={twStyle(year != null ? "text-gray-900" : "text-gray-400")}>{year ?? ow("dob.year")}</Text>
          <Ionicons name="chevron-down" size={14} color="#9ca3af" />
        </TouchableOpacity>
      </View>

      {showDay ? (
        <FlatList<number>
          {...verticalFlatListPerf}
          data={dayOptions}
          keyExtractor={(d: number) => String(d)}
          style={twStyle("mt-2 max-h-40 rounded-xl border border-gray-100 bg-white")}
          renderItem={({ item: d }: { item: number }) => (
            <TouchableOpacity
              style={twStyle("px-4 py-3 border-b border-gray-50")}
              onPress={() => {
                setDay(d);
                setShowDay(false);
                commit({ day: d, month, year });
              }}
            >
              <Text style={twStyle("text-base text-gray-900")}>{d}</Text>
            </TouchableOpacity>
          )}
        />
      ) : null}
      {showMonth ? (
        <FlatList<(typeof LEGAL_DOB_MONTHS)[number]>
          {...verticalFlatListPerf}
          data={LEGAL_DOB_MONTHS}
          keyExtractor={(m: (typeof LEGAL_DOB_MONTHS)[number]) => String(m.value)}
          style={twStyle("mt-2 max-h-48 rounded-xl border border-gray-100 bg-white")}
          renderItem={({ item: m }: { item: (typeof LEGAL_DOB_MONTHS)[number] }) => (
            <TouchableOpacity
              style={twStyle("px-4 py-3 border-b border-gray-50")}
              onPress={() => {
                setMonth(m.value);
                setShowMonth(false);
                const max = year != null ? daysInMonth(year, m.value) : 31;
                const nextDay = day != null && day > max ? max : day;
                if (nextDay !== day) setDay(nextDay);
                commit({ day: nextDay, month: m.value, year });
              }}
            >
<Text style={twStyle("text-base text-gray-900")}>{ow(`dob.months.${m.value}`)}</Text>
            </TouchableOpacity>
          )}
        />
      ) : null}
      {showYear ? (
        <FlatList<number>
          {...verticalFlatListPerf}
          data={years}
          keyExtractor={(y: number) => String(y)}
          style={twStyle("mt-2 max-h-48 rounded-xl border border-gray-100 bg-white")}
          renderItem={({ item: y }: { item: number }) => (
            <TouchableOpacity
              style={twStyle("px-4 py-3 border-b border-gray-50")}
              onPress={() => {
                setYear(y);
                setShowYear(false);
                const max = month != null ? daysInMonth(y, month) : 31;
                const nextDay = day != null && day > max ? max : day;
                if (nextDay !== day) setDay(nextDay);
                commit({ day: nextDay, month, year: y });
              }}
            >
              <Text style={twStyle("text-base text-gray-900")}>{y}</Text>
            </TouchableOpacity>
          )}
        />
      ) : null}

      {dateOfBirth && !dobError ? (
        <Text style={twStyle("mt-2 text-sm text-emerald-700")}>
          {formatLegalDobDisplay(dateOfBirth)}
        </Text>
      ) : null}
      {dobError ? <Text style={twStyle("mt-2 text-sm text-red-600")}>{dobError}</Text> : null}
    </View>
  );
}

const KEYBOARD_ACCESSORY_EMAIL = "step2-email-done";

function Step2Identity() {
  const ow = useOw();
  const { formData, updateFormData, loadingDraft } = useOnboardingWizard();
  const { user } = useAuth();
  const appleIdentity = isApplePrimaryIdentity(user);
  const demoIdentity = isAppReviewDemoUserId(user?.id);
  const skipIdentityFields = appleIdentity || demoIdentity;
  const onboardingScroll = useOnboardingScroll();
  const { bundle } = useConfigBundle();
  const identityVerificationRequired = verificationPolicyFromBundle(bundle).required_for_providers;
  const identityVerificationHint = identityVerificationRequired
    ? ow("identity.hintRequired")
    : ow("identity.hintOptional");
  const nameRef = useRef<TextInput>(null);
  const emailRef = useRef<TextInput>(null);
  const phoneRef = useRef<TextInput>(null);
  useAutoFocus(nameRef);
  const deviceDial = getDeviceDefaultCountryDial();

  useEffect(() => {
    if (loadingDraft || !user) return;
    if (appleIdentity) {
      const email = user.email?.trim();
      const patch: Partial<typeof formData> = {};
      if (email && isMailableEmail(email)) {
        if (formData.owner_email !== email) patch.owner_email = email;
        if (!formData.email_verified) patch.email_verified = true;
        if (formData.email !== email) patch.email = email;
      }
      if (!formData.owner_name?.trim()) {
        patch.owner_name = appleDisplayNameFallback(user);
      }
      if (Object.keys(patch).length > 0) updateFormData(patch);
      return;
    }
    if (demoIdentity) {
      const patch: Partial<typeof formData> = {};
      if (formData.owner_email !== APP_REVIEW_DEMO_EMAIL) patch.owner_email = APP_REVIEW_DEMO_EMAIL;
      if (formData.email !== APP_REVIEW_DEMO_EMAIL) patch.email = APP_REVIEW_DEMO_EMAIL;
      if (!formData.email_verified) patch.email_verified = true;
      if (formData.owner_phone !== APP_REVIEW_DEMO_PHONE) patch.owner_phone = APP_REVIEW_DEMO_PHONE;
      if (formData.phone !== APP_REVIEW_DEMO_PHONE) patch.phone = APP_REVIEW_DEMO_PHONE;
      if (!formData.phone_verified) patch.phone_verified = true;
      if (!formData.owner_name?.trim()) patch.owner_name = "Buntu";
      if (Object.keys(patch).length > 0) updateFormData(patch);
    }
  }, [
    appleIdentity,
    demoIdentity,
    formData.email,
    formData.email_verified,
    formData.owner_email,
    formData.owner_name,
    formData.owner_phone,
    formData.phone,
    formData.phone_verified,
    loadingDraft,
    updateFormData,
    user,
  ]);

  // ── Phone local state (keyboard-safe: only commit to context on blur) ──────
  const [countryCode, setCountryCode] = useState("+27");
  const [national, setNational] = useState("");
  const phoneFieldsSeeded = useRef(false);
  // Tracks last E.164 we committed to context, to avoid spurious OTP resets.
  const lastCommittedE164 = useRef("");
  const [countryModal, setCountryModal] = useState(false);
  useTrackedRestorableOverlay(
    "onboarding-country-code-picker",
    countryModal,
    () => setCountryModal(false),
    () => setCountryModal(true),
  );
  const [countrySearch, setCountrySearch] = useState("");

  // ── Phone OTP state ─────────────────────────────────────────────────────────
  const [sendingPhone, setSendingPhone] = useState(false);
  const [verifyingPhone, setVerifyingPhone] = useState(false);
  const [phoneCodeSent, setPhoneCodeSent] = useState(false);
  const [phoneOtp, setPhoneOtp] = useState("");
  const [pendingPhoneE164, setPendingPhoneE164] = useState("");
  const [phoneResendCooldown, setPhoneResendCooldown] = useState(0);

  // ── Email OTP state ─────────────────────────────────────────────────────────
  const [sendingEmail, setSendingEmail] = useState(false);
  const [verifyingEmail, setVerifyingEmail] = useState(false);
  const [emailCodeSent, setEmailCodeSent] = useState(false);
  const [emailOtp, setEmailOtp] = useState("");
  const [pendingEmail, setPendingEmail] = useState("");
  const [emailResendCooldown, setEmailResendCooldown] = useState(0);

  // ── Cooldown timers ──────────────────────────────────────────────────────────
  useEffect(() => {
    if (phoneResendCooldown <= 0) return;
    const t = setTimeout(() => setPhoneResendCooldown((c) => (c > 0 ? c - 1 : 0)), 1000);
    return () => clearTimeout(t);
  }, [phoneResendCooldown]);

  useEffect(() => {
    if (emailResendCooldown <= 0) return;
    const t = setTimeout(() => setEmailResendCooldown((c) => (c > 0 ? c - 1 : 0)), 1000);
    return () => clearTimeout(t);
  }, [emailResendCooldown]);

  useEffect(() => {
    if (!emailCodeSent || !onboardingScroll) return;
    const t = setTimeout(() => {
      onboardingScroll.scrollToFocusedInput(emailRef, { offset: 140 });
    }, 150);
    return () => clearTimeout(t);
  }, [emailCodeSent, onboardingScroll]);

  useEffect(() => {
    if (!phoneCodeSent || !onboardingScroll) return;
    const t = setTimeout(() => {
      onboardingScroll.scrollToFocusedInput(phoneRef, { offset: 140 });
    }, 150);
    return () => clearTimeout(t);
  }, [phoneCodeSent, onboardingScroll]);

  // ── Persist phone helpers ────────────────────────────────────────────────────
  const persistPhoneVerified = useCallback(async (phone: string) => {
    const res = await api.post("/api/me/phone/verify", { phone });
    if (res.error) throw new Error(ow("identity.phoneSaveFailed"));
    updateFormData({ phone_verified: true, owner_phone: phone, phone });
  }, [updateFormData, ow]);

  const persistEmailVerified = useCallback(async (email: string) => {
    const res = await api.post("/api/me/email/verify", { email });
    if (res.error) throw new Error(ow("identity.emailSaveFailed"));
    updateFormData({ email_verified: true, owner_email: email, email });
  }, [updateFormData, ow]);

  // ── Auto-detect already-confirmed contacts (run once after draft loads) ──────
  useEffect(() => {
    if (loadingDraft) return;
    let cancelled = false;
    (async () => {
      try {
        const { data: { user: authUser } } = await supabase.auth.getUser();
        if (cancelled || !authUser) return;

        const phoneConfirmedAt = (authUser as { phone_confirmed_at?: string | null }).phone_confirmed_at;
        const emailConfirmedAt = authUser.email_confirmed_at;

        // Auto-verify phone if already confirmed at signup
        if (!formData.phone_verified && authUser.phone && phoneConfirmedAt) {
          const authPhone = normalizeSupabaseAuthPhone(authUser.phone);
          const formPhone = formData.owner_phone
            ? normalizeSupabaseAuthPhone(coerceOwnerPhoneToE164ForForm(formData.owner_phone) || formData.owner_phone)
            : "";
          const phonesAlign = !formPhone || authPhone === formPhone || phoneNumbersMatchProfile(authUser.phone, formPhone);
          if (phonesAlign && !cancelled) {
            try { await persistPhoneVerified(authPhone); } catch { /* verify manually */ }
          }
        }

        // Auto-verify email if already confirmed (email/Google/Apple signups)
        if (!formData.email_verified && authUser.email && emailConfirmedAt && isMailableEmail(authUser.email)) {
          const authEmail = authUser.email.trim();
          const formEmail = formData.owner_email?.trim() || "";
          const emailsAlign = !formEmail || formEmail.toLowerCase() === authEmail.toLowerCase();
          if (emailsAlign && !cancelled) {
            try { await persistEmailVerified(authEmail); } catch { /* verify manually */ }
          }
        }
      } catch {
        // Non-fatal — user verifies manually
      }
    })();
    return () => { cancelled = true; };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- run once after draft loads
  }, [loadingDraft]);

  // ── Seed phone local fields from draft (once) ────────────────────────────────
  useEffect(() => {
    if (loadingDraft || phoneFieldsSeeded.current) return;
    phoneFieldsSeeded.current = true;
    const sp = splitPhoneForNationalInput(formData.owner_phone || "", deviceDial);
    setCountryCode(sp.countryCode);
    setNational(sp.nationalDisplay);
    lastCommittedE164.current = formData.owner_phone
      ? normalizeSupabaseAuthPhone(coerceOwnerPhoneToE164ForForm(formData.owner_phone) || formData.owner_phone)
      : "";
  }, [loadingDraft, formData.owner_phone, deviceDial]);

  // ── Commit phone to context on blur (NOT per-keystroke) ─────────────────────
  const commitPhoneToContext = useCallback(() => {
    const e164 = composeE164FromNational(countryCode, national);
    const next = e164 ? normalizeSupabaseAuthPhone(e164) : "";
    if (next === lastCommittedE164.current) return; // no change
    lastCommittedE164.current = next;
    const wasVerified = formData.phone_verified;
    const verifiedPhone = wasVerified ? normalizeSupabaseAuthPhone(formData.owner_phone || "") : "";
    const stillVerified = Boolean(wasVerified && next && next === verifiedPhone);
    updateFormData({ owner_phone: next, phone_verified: stillVerified });
    if (!stillVerified) {
      setPhoneCodeSent(false);
      setPhoneOtp("");
      setPendingPhoneE164("");
    }
  }, [countryCode, national, formData.phone_verified, formData.owner_phone, updateFormData]);

  // ── Phone OTP actions ────────────────────────────────────────────────────────
  const sendPhoneCode = async () => {
    // Commit any pending national digits first
    commitPhoneToContext();
    const e164 = composeE164FromNational(countryCode, national);
    const normalized = e164 ? normalizeSupabaseAuthPhone(e164) : "";
    if (!normalized || !isValidOwnerPhoneE164(normalized)) {
      alertAfterSheetsHidden(ow("identity.phoneTitle"), ow("identity.enterValidMobile"));
      return;
    }
    const err = validateNationalPhoneDigits(national, countryCode);
    if (err) { alertAfterSheetsHidden(ow("identity.phoneTitle"), err); return; }

    setSendingPhone(true);
    try {
      const { data: { user: authUser } } = await supabase.auth.getUser();
      const authPhone = authUser?.phone ? normalizeSupabaseAuthPhone(authUser.phone) : "";
      const phoneConfirmedAt = (authUser as { phone_confirmed_at?: string | null } | null)?.phone_confirmed_at;

      if (phoneConfirmedAt && authPhone === normalized) {
        await persistPhoneVerified(normalized);
        alertAfterSheetsHidden(ow("identity.verifiedTitle"), ow("identity.phoneVerifiedBody"));
        return;
      }

      const { error } = await supabase.auth.updateUser({ phone: normalized });
      if (error) throw error;
      setPendingPhoneE164(normalized);
      setPhoneOtp("");
      setPhoneCodeSent(true);
      setPhoneResendCooldown(30);
      alertAfterSheetsHidden(ow("identity.codeSentTitle"), ow("identity.phoneCodeSentBody", { count: SUPABASE_AUTH_OTP_LENGTH }));
    } catch (e) {
      alertAfterSheetsHidden(ow("identity.couldNotSendCode"), e instanceof Error ? e.message : ow("identity.tryAgain"));
    } finally {
      setSendingPhone(false);
    }
  };

  const verifyPhoneCode = async (codeOverride?: string) => {
    const token = normalizeSupabaseSmsOtpToken(codeOverride ?? phoneOtp);
    if (!pendingPhoneE164 || !isCompleteSupabaseSmsOtp(token)) {
      alertAfterSheetsHidden(ow("identity.codeTitle"), ow("identity.enterPhoneCodeSms", { count: SUPABASE_AUTH_OTP_LENGTH }));
      return;
    }
    setVerifyingPhone(true);
    try {
      const phone = normalizeSupabaseAuthPhone(pendingPhoneE164);
      const { error } = await supabase.auth.verifyOtp({ phone, token, type: "phone_change" });
      if (error) throw error;
      await persistPhoneVerified(phone);
      alertAfterSheetsHidden(ow("identity.verifiedTitle"), ow("identity.phoneVerifiedBody"));
    } catch (e) {
      alertAfterSheetsHidden(ow("identity.verificationFailed"), e instanceof Error ? e.message : ow("identity.tryAgain"));
    } finally {
      setVerifyingPhone(false);
    }
  };

  const handleStartChangePhone = () => {
    updateFormData({ phone_verified: false });
    setPhoneCodeSent(false);
    setPhoneOtp("");
    setPendingPhoneE164("");
    setPhoneResendCooldown(0);
  };

  // ── Email OTP actions ────────────────────────────────────────────────────────
  const sendEmailCode = async () => {
    const trimmedEmail = formData.owner_email?.trim() || "";
    if (!trimmedEmail || !isMailableEmail(trimmedEmail)) {
      alertAfterSheetsHidden(ow("identity.emailTitle"), ow("identity.enterValidEmail"));
      return;
    }
    setSendingEmail(true);
    try {
      const { data: { user: authUser } } = await supabase.auth.getUser();
      const confirmedEmail = authUser?.email?.trim() || "";
      const emailConfirmedAt = authUser?.email_confirmed_at;

      // No-op: email already confirmed in auth and matches what the user typed
      if (emailConfirmedAt && confirmedEmail.toLowerCase() === trimmedEmail.toLowerCase()) {
        await persistEmailVerified(confirmedEmail);
        alertAfterSheetsHidden(ow("identity.verifiedTitle"), ow("identity.emailVerifiedBody"));
        return;
      }

      // Send OTP to the new email via updateUser (no emailRedirectTo — numeric code only)
      const { error } = await supabase.auth.updateUser({ email: trimmedEmail });
      if (error) throw error;
      setPendingEmail(trimmedEmail);
      setEmailOtp("");
      setEmailCodeSent(true);
      setEmailResendCooldown(SUPABASE_EMAIL_OTP_RESEND_COOLDOWN_SECONDS);
      alertAfterSheetsHidden(ow("identity.codeSentTitle"), ow("identity.emailCodeSentBody", { count: SUPABASE_AUTH_OTP_LENGTH, email: trimmedEmail }));
    } catch (e) {
      alertAfterSheetsHidden(ow("identity.couldNotSendCode"), e instanceof Error ? e.message : ow("identity.tryAgain"));
    } finally {
      setSendingEmail(false);
    }
  };

  const verifyEmailCode = async (codeOverride?: string) => {
    const token = normalizeSupabaseSmsOtpToken(codeOverride ?? emailOtp);
    if (!pendingEmail || !isCompleteSupabaseSmsOtp(token)) {
      alertAfterSheetsHidden(ow("identity.codeTitle"), ow("identity.enterEmailCodeInbox", { count: SUPABASE_AUTH_OTP_LENGTH }));
      return;
    }
    setVerifyingEmail(true);
    try {
      const { error } = await supabase.auth.verifyOtp({ email: pendingEmail, token, type: "email_change" });
      if (error) throw error;
      await persistEmailVerified(pendingEmail);
      alertAfterSheetsHidden(ow("identity.verifiedTitle"), ow("identity.emailVerifiedBody"));
    } catch (e) {
      alertAfterSheetsHidden(ow("identity.verificationFailed"), e instanceof Error ? e.message : ow("identity.tryAgain"));
    } finally {
      setVerifyingEmail(false);
    }
  };

  const handleEmailChange = (t: string) => {
    const verifiedEmail = formData.email_verified ? (formData.owner_email || "").trim().toLowerCase() : "";
    const stillVerified = Boolean(formData.email_verified && t.trim().toLowerCase() === verifiedEmail);
    updateFormData({ owner_email: t, email_verified: stillVerified });
    if (!stillVerified) {
      setEmailCodeSent(false);
      setEmailOtp("");
      setPendingEmail("");
    }
  };

  const handleStartChangeEmail = () => {
    updateFormData({ email_verified: false });
    setEmailCodeSent(false);
    setEmailOtp("");
    setPendingEmail("");
    setEmailResendCooldown(0);
  };

  return (
    <View style={twStyle("gap-5")}>
      {appleIdentity ? (
        <View style={twStyle("rounded-[1.5rem] border border-gray-200 bg-gray-50 p-5")}>
          <View style={twStyle("mb-2 flex-row items-center gap-2")}>
            <Ionicons name="logo-apple" size={18} color="#111827" />
<Text style={twStyle("text-[15px] font-semibold text-gray-900")}>{ow("identity.signedInWithApple")}</Text>
          </View>
          <Text style={twStyle("text-[14px] text-gray-600")}>
{ow("identity.appleBody", { emailSuffix: formData.owner_email ? ` (${formData.owner_email})` : "" })}
          </Text>
        </View>
      ) : null}

      {demoIdentity && !appleIdentity ? (
        <View style={twStyle("rounded-[1.5rem] border border-gray-200 bg-gray-50 p-5")}>
<Text style={twStyle("text-[15px] font-semibold text-gray-900")}>{ow("identity.demoTitle")}</Text>
          <Text style={twStyle("text-[14px] text-gray-600 mt-1")}>
{ow("identity.demoBody")}
          </Text>
        </View>
      ) : null}

      {!skipIdentityFields ? (
      <>
      {/* Name */}
      <View>
<Text style={twStyle(labelCls)}>{ow("identity.fullName")}</Text>
        <Text style={twStyle("mb-2 text-xs leading-5 text-gray-500")}>
{ow("identity.fullNameHint")}
        </Text>
        <View style={twStyle("flex-row items-center overflow-hidden rounded-xl border border-gray-200 bg-white")}>
          <View style={twStyle("ps-3 pe-1")}>
            <Ionicons name="person-outline" size={18} color="#9ca3af" />
          </View>
          <FocusAwareTextInput
            ref={nameRef}
            value={formData.owner_name || ""}
            onChangeText={(t) => updateFormData({ owner_name: t })}
placeholder={ow("identity.yourNamePlaceholder")}
            placeholderTextColor="#9ca3af"
            style={twStyle("flex-1 py-3.5 pe-4 text-base text-gray-900")}
accessibilityLabel={ow("identity.fullName")}
            textContentType="name"
            autoComplete="name"
            returnKeyType="next"
            blurOnSubmit={false}
            onSubmitEditing={() => emailRef.current?.focus()}
          />
        </View>
      </View>

      {/* Email with OTP */}
      <View>
<Text style={twStyle(labelCls)}>{ow("identity.emailLabel")}</Text>
        {formData.email_verified ? (
          <View style={twStyle("mt-2 flex-row items-center gap-3 rounded-[1.5rem] border border-emerald-100 bg-emerald-50/50 p-5 shadow-sm")}>
            <View style={twStyle("flex h-8 w-8 items-center justify-center rounded-full bg-emerald-100")}>
              <Ionicons name="checkmark" size={18} color="#059669" />
            </View>
            <View style={twStyle("flex-1")}>
<Text style={twStyle("text-[15px] font-semibold text-emerald-900")}>{ow("identity.emailVerified")}</Text>
              <Text style={twStyle("text-[14px] text-emerald-700 mt-0.5")}>{formData.owner_email}</Text>
            </View>
            <TouchableOpacity
              onPress={handleStartChangeEmail}
              accessibilityRole="button"
accessibilityLabel={ow("identity.changeEmailA11y")}
              style={twStyle("bg-white px-3 py-1.5 rounded-full border border-emerald-200 shadow-sm")}
            >
<Text style={twStyle("text-[13px] font-semibold text-emerald-700")}>{ow("identity.change")}</Text>
            </TouchableOpacity>
          </View>
        ) : (
          <>
            <Text style={twStyle("mb-2 text-xs leading-5 text-gray-500")}>
{ow("identity.emailCodeHint", { count: SUPABASE_AUTH_OTP_LENGTH })}
            </Text>
            <View style={twStyle("flex-row items-center overflow-hidden rounded-xl border border-gray-200 bg-white")}>
              <View style={twStyle("ps-3 pe-1")}>
                <Ionicons name="mail-outline" size={18} color="#9ca3af" />
              </View>
              <FocusAwareTextInput
                ref={emailRef}
                value={formData.owner_email || ""}
                onChangeText={handleEmailChange}
placeholder={ow("identity.emailPlaceholder")}
                placeholderTextColor="#9ca3af"
                keyboardType="email-address"
                autoCapitalize="none"
                style={twStyle("flex-1 py-3.5 text-base text-gray-900")}
accessibilityLabel={ow("identity.emailAddressA11y")}
                textContentType="emailAddress"
                autoComplete="email"
                returnKeyType="next"
                blurOnSubmit={false}
                inputAccessoryViewID={KEYBOARD_ACCESSORY_EMAIL}
                onSubmitEditing={() => phoneRef.current?.focus()}
              />
              <KeyboardDoneAccessory
                nativeID={KEYBOARD_ACCESSORY_EMAIL}
                onNext={() => phoneRef.current?.focus()}
              />
            </View>
            <TouchableOpacity
              onPress={sendEmailCode}
              disabled={sendingEmail || emailResendCooldown > 0 || !isMailableEmail(formData.owner_email)}
              style={twStyle(
                `mt-3 flex-row items-center justify-center gap-2 rounded-xl py-3.5 ${sendingEmail || emailResendCooldown > 0 || !isMailableEmail(formData.owner_email) ? "bg-gray-200" : "bg-primary"}`
              )}
              accessibilityRole="button"
accessibilityLabel={emailCodeSent ? ow("identity.resendEmailCodeA11y") : ow("identity.sendEmailCodeA11y")}
              accessibilityState={{ disabled: sendingEmail || emailResendCooldown > 0 }}
            >
              <Ionicons
                name={emailCodeSent ? "refresh-outline" : "send-outline"}
                size={16}
                color={sendingEmail || emailResendCooldown > 0 ? "#6b7280" : "#fff"}
              />
              <Text style={twStyle(`font-semibold ${sendingEmail || emailResendCooldown > 0 ? "text-gray-600" : "text-white"}`)}>
{sendingEmail ? ow("identity.sending") : emailResendCooldown > 0 ? ow("identity.resendIn", { seconds: emailResendCooldown }) : emailCodeSent ? ow("identity.resendCode") : ow("identity.sendVerificationCode")}
              </Text>
            </TouchableOpacity>

            {emailCodeSent && (
              <View style={twStyle("mt-3 gap-3 rounded-2xl border-2 border-primary bg-rose-50 p-4")}>
                <View style={twStyle("flex-row items-center gap-2")}>
                  <Ionicons name="mail-open-outline" size={16} color={Colors.primary} />
<Text style={twStyle("text-sm font-semibold text-primary")}>{ow("identity.enterEmailCode")}</Text>
                </View>
                <OtpDigitRow
                  value={emailOtp}
                  onChange={setEmailOtp}
                  onComplete={(code) => { if (!verifyingEmail) void verifyEmailCode(code); }}
                  disabled={verifyingEmail}
                  autoFocus
accessibilityLabelPrefix={ow("identity.emailVerificationPrefix")}
                />
                <TouchableOpacity
                  onPress={() => void verifyEmailCode()}
                  disabled={verifyingEmail}
                  style={[
                    twStyle("flex-row items-center justify-center gap-2 rounded-xl py-3.5"),
                    { backgroundColor: Colors.primary, opacity: verifyingEmail ? 0.7 : 1 },
                  ]}
                  accessibilityRole="button"
accessibilityLabel={ow("identity.verifyEmail")}
                  accessibilityState={{ disabled: verifyingEmail }}
                >
                  {verifyingEmail ? (
                    <ActivityIndicator color="#fff" />
                  ) : (
                    <>
                      <Ionicons name="checkmark-outline" size={16} color="#fff" />
<Text style={twStyle("font-semibold text-white")}>{ow("identity.verifyEmail")}</Text>
                    </>
                  )}
                </TouchableOpacity>
              </View>
            )}
          </>
        )}
      </View>
      </>
      ) : null}

      {/* Phone with OTP */}
      <View>
<Text style={twStyle(labelCls)}>{ow("identity.mobileNumber")}</Text>
        {formData.phone_verified ? (
          <View style={twStyle("mt-2 flex-row items-center gap-3 rounded-[1.5rem] border border-emerald-100 bg-emerald-50/50 p-5 shadow-sm")}>
            <View style={twStyle("flex h-8 w-8 items-center justify-center rounded-full bg-emerald-100")}>
              <Ionicons name="checkmark" size={18} color="#059669" />
            </View>
            <View style={twStyle("flex-1")}>
<Text style={twStyle("text-[15px] font-semibold text-emerald-900")}>{ow("identity.phoneVerified")}</Text>
              <Text style={twStyle("text-[14px] text-emerald-700 mt-0.5")}>{formData.owner_phone}</Text>
            </View>
            <TouchableOpacity
              onPress={handleStartChangePhone}
              accessibilityRole="button"
accessibilityLabel={ow("identity.changePhoneA11y")}
              style={twStyle("bg-white px-3 py-1.5 rounded-full border border-emerald-200 shadow-sm")}
            >
<Text style={twStyle("text-[13px] font-semibold text-emerald-700")}>{ow("identity.change")}</Text>
            </TouchableOpacity>
          </View>
        ) : (
          <>
            <Text style={twStyle("mb-2 text-xs leading-5 text-gray-500")}>
{ow("identity.phoneHint")}
            </Text>
            <View style={twStyle("flex-row gap-2")}>
              <TouchableOpacity
                onPress={() => setCountryModal(true)}
                style={twStyle("flex-row items-center gap-1 rounded-xl border border-gray-200 bg-gray-50 px-3 py-3.5")}
                accessibilityRole="button"
accessibilityLabel={ow("identity.changeCountryCodeA11y")}
              >
                <Text style={twStyle("font-medium text-gray-800")}>
                  {countryCode.startsWith("+") ? countryCode : `+${countryCode}`}
                </Text>
                <Ionicons name="chevron-down" size={14} color="#6b7280" />
              </TouchableOpacity>
              <FocusAwareTextInput
                ref={phoneRef}
                value={national}
                onChangeText={(t) => setNational(t.replace(/[^\d\s]/g, ""))}
                onBlur={commitPhoneToContext}
placeholder={ow("identity.phonePlaceholder")}
                placeholderTextColor="#9ca3af"
                keyboardType="phone-pad"
                style={twStyle(`${inputCls} flex-1`)}
accessibilityLabel={ow("identity.mobileNumber")}
accessibilityHint={ow("identity.phoneA11yHint")}
                textContentType="telephoneNumber"
                autoComplete="tel"
                returnKeyType="done"
                inputAccessoryViewID={KEYBOARD_ACCESSORY.phone}
                onSubmitEditing={() => { commitPhoneToContext(); phoneRef.current?.blur(); }}
              />
              <KeyboardDoneAccessory nativeID={KEYBOARD_ACCESSORY.phone} />
            </View>

            <Modal visible={countryModal} animationType="slide" presentationStyle="pageSheet">
              <View style={twStyle("flex-1 bg-white p-4 pt-12")}>
<Text style={twStyle("text-lg font-bold text-gray-900")}>{ow("identity.selectCountryCode")}</Text>
                <FocusAwareTextInput
                  value={countrySearch}
                  onChangeText={setCountrySearch}
placeholder={ow("identity.searchCountryPlaceholder")}
                  style={twStyle("mt-3 rounded-xl border border-gray-200 bg-gray-50 px-3 py-2.5 text-base")}
accessibilityLabel={ow("identity.searchCountryA11y")}
                  returnKeyType="search"
                />
                <FlatList<CountryCodeOption>
                  {...verticalFlatListPerf}
                  data={COUNTRY_CODES.filter(
                    (c: CountryCodeOption) =>
                      !countrySearch.trim() ||
                      c.label.toLowerCase().includes(countrySearch.toLowerCase()) ||
                      c.code.replace(/\D/g, "").includes(countrySearch.replace(/\D/g, ""))
                  )}
                  keyExtractor={(c: CountryCodeOption) => c.code}
                  style={twStyle("mt-3 flex-1")}
                  renderItem={({ item: c }: { item: CountryCodeOption }) => (
                    <TouchableOpacity
                      style={twStyle("flex-row items-center gap-3 border-b border-gray-100 py-3")}
                      onPress={() => {
                        setCountryCode(c.code);
                        setCountryModal(false);
                        setCountrySearch("");
                      }}
                      accessibilityRole="button"
accessibilityLabel={ow("identity.useCountryCodeA11y", { label: c.label, code: c.code })}
                    >
                      <Text style={twStyle("text-xl")}>{c.flag}</Text>
                      <Text style={twStyle("flex-1 text-base text-gray-900")}>{c.label}</Text>
                      <Text style={twStyle("text-sm font-medium text-gray-500")}>{c.code}</Text>
                    </TouchableOpacity>
                  )}
                />
                <TouchableOpacity
                  onPress={() => setCountryModal(false)}
                  style={twStyle("items-center rounded-2xl bg-gray-100 py-3.5")}
                  accessibilityRole="button"
accessibilityLabel={ow("identity.closeCountryPickerA11y")}
                >
<Text style={twStyle("font-semibold text-gray-700")}>{ow("identity.close")}</Text>
                </TouchableOpacity>
              </View>
            </Modal>

            <TouchableOpacity
              onPress={sendPhoneCode}
              disabled={sendingPhone || phoneResendCooldown > 0}
              style={twStyle(
                `mt-3 flex-row items-center justify-center gap-2 rounded-xl py-3.5 ${sendingPhone || phoneResendCooldown > 0 ? "bg-gray-200" : "bg-primary"}`
              )}
              accessibilityRole="button"
accessibilityLabel={phoneCodeSent ? ow("identity.resendPhoneCodeA11y") : ow("identity.sendPhoneCodeA11y")}
              accessibilityState={{ disabled: sendingPhone || phoneResendCooldown > 0 }}
            >
              <Ionicons
                name={phoneCodeSent ? "refresh-outline" : "send-outline"}
                size={16}
                color={sendingPhone || phoneResendCooldown > 0 ? "#6b7280" : "#fff"}
              />
              <Text style={twStyle(`font-semibold ${sendingPhone || phoneResendCooldown > 0 ? "text-gray-600" : "text-white"}`)}>
{sendingPhone ? ow("identity.sending") : phoneResendCooldown > 0 ? ow("identity.resendIn", { seconds: phoneResendCooldown }) : phoneCodeSent ? ow("identity.resendCode") : ow("identity.sendVerificationCode")}
              </Text>
            </TouchableOpacity>

            {phoneCodeSent && (
              <View style={twStyle("mt-3 gap-3 rounded-2xl border-2 border-primary bg-rose-50 p-4")}>
                <View style={twStyle("flex-row items-center gap-2")}>
                  <Ionicons name="lock-closed-outline" size={16} color={Colors.primary} />
<Text style={twStyle("text-sm font-semibold text-primary")}>{ow("identity.enterPhoneCode")}</Text>
                </View>
                <OtpDigitRow
                  value={phoneOtp}
                  onChange={setPhoneOtp}
                  onComplete={(code) => { if (!verifyingPhone) void verifyPhoneCode(code); }}
                  disabled={verifyingPhone}
                  autoFocus
                  smsAutofill
accessibilityLabelPrefix={ow("identity.phoneVerificationPrefix")}
                />
                <TouchableOpacity
                  onPress={() => void verifyPhoneCode()}
                  disabled={verifyingPhone}
                  style={[
                    twStyle("flex-row items-center justify-center gap-2 rounded-xl py-3.5"),
                    { backgroundColor: Colors.primary, opacity: verifyingPhone ? 0.7 : 1 },
                  ]}
                  accessibilityRole="button"
accessibilityLabel={ow("identity.verifyPhone")}
                  accessibilityState={{ disabled: verifyingPhone }}
                >
                  {verifyingPhone ? (
                    <ActivityIndicator color="#fff" />
                  ) : (
                    <>
                      <Ionicons name="checkmark-outline" size={16} color="#fff" />
<Text style={twStyle("font-semibold text-white")}>{ow("identity.verifyPhone")}</Text>
                    </>
                  )}
                </TouchableOpacity>
              </View>
            )}
          </>
        )}
      </View>

      <DobFieldsSection
        dateOfBirth={formData.date_of_birth}
        onChange={(iso) => updateFormData({ date_of_birth: iso || undefined })}
      />

      {/* Identity verification hint */}
      <View style={twStyle("flex-row gap-3 rounded-[1.5rem] border border-slate-100 bg-white p-5 shadow-sm mt-2")}>
        <Ionicons name="shield-checkmark-outline" size={20} color="#64748b" />
        <Text style={twStyle("flex-1 text-[14px] leading-5 text-slate-600")}>
          {identityVerificationHint}
        </Text>
      </View>
    </View>
  );
}

// ─── Step 3: Business details ────────────────────────────────────────────────

type BizTypeOpt = {
  id: BusinessType;
  label: string;
  sub: string;
  icon: ComponentProps<typeof Ionicons>["name"];
};

function Step3Business() {
  const ow = useOw();
  const { formData, updateFormData } = useOnboardingWizard();
  const businessNameRef = useRef<TextInput>(null);
  const descriptionRef = useRef<TextInput>(null);
  useAutoFocus(businessNameRef, true, { resetScrollFirst: true });
  const types: BizTypeOpt[] = [
    {
      id: "salon",
      label: ow("business.salonLabel"),
      sub: ow("business.salonSub"),
      icon: "storefront-outline",
    },
{ id: "mobile", label: ow("business.mobileLabel"), sub: ow("business.mobileSub"), icon: "car-outline" },
{ id: "both", label: ow("business.bothLabel"), sub: ow("business.bothSub"), icon: "apps-outline" },
  ];
  return (
    <View style={twStyle("gap-6")}>
      <View>
<Text style={twStyle(labelCls)}>{ow("business.name")}</Text>
        <Text style={twStyle("mb-3 text-[14px] text-slate-500")}>
{ow("business.nameHint")}
        </Text>
        <View
          style={twStyle(
            "flex-row items-center overflow-hidden rounded-[1.5rem] border border-slate-200 bg-white shadow-sm"
          )}
        >
          <View style={twStyle("ps-4 pe-2")}>
            <Ionicons name="briefcase-outline" size={20} color="#64748b" />
          </View>
          <FocusAwareTextInput
            ref={businessNameRef}
            value={formData.business_name || ""}
            onChangeText={(t) => updateFormData({ business_name: t })}
placeholder={ow("business.namePlaceholder")}
            placeholderTextColor="#94a3b8"
            style={twStyle("flex-1 py-4 pe-5 text-[17px] text-slate-900")}
accessibilityLabel={ow("business.name")}
accessibilityHint={ow("business.nameA11yHint")}
            returnKeyType="next"
            blurOnSubmit={false}
            onSubmitEditing={() => {
              descriptionRef.current?.focus();
            }}
          />
        </View>
      </View>

      <View>
<Text style={twStyle(labelCls)}>{ow("business.type")}</Text>
        <Text style={twStyle("mb-3 text-[14px] text-slate-500")}>
{ow("business.typeHint")}
        </Text>
        <View style={twStyle("gap-4")}>
          {types.map((t) => {
            const sel = formData.business_type === t.id;
            return (
              <TouchableOpacity
                key={t.id}
                onPress={() => {
                  Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                  updateFormData({ business_type: t.id });
                }}
                style={twStyle(
                  `rounded-[1.5rem] border p-5 flex-row items-center gap-4 transition-all duration-300 ${sel ? "border-primary bg-primary/10 shadow-sm" : "border-slate-100 bg-white shadow-sm"}`
                )}
                accessibilityRole="button"
                accessibilityLabel={t.label}
                accessibilityState={{ selected: sel }}
              >
                <View
                  style={twStyle(
                    `h-12 w-12 items-center justify-center rounded-full ${sel ? "bg-primary" : "bg-slate-50"}`
                  )}
                >
                  <Ionicons name={t.icon} size={22} color={sel ? "#fff" : "#64748b"} />
                </View>
                <View style={twStyle("flex-1")}>
                  <Text
                    style={twStyle(
                      `text-[17px] font-semibold ${sel ? "text-slate-900" : "text-slate-800"}`
                    )}
                  >
                    {t.label}
                  </Text>
                  <Text style={twStyle("mt-1 text-[14px] text-slate-500")}>{t.sub}</Text>
                </View>
                {sel ? (
                  <Ionicons name="checkmark-circle" size={24} color={Colors.primary} />
                ) : (
                  <View style={twStyle("h-6 w-6 rounded-full border-2 border-slate-200")} />
                )}
              </TouchableOpacity>
            );
          })}
        </View>
      </View>

      <View collapsable={false}>
        <OnboardingTextField
          ref={descriptionRef}
label={ow("business.descriptionLabel")}
hint={ow("business.descriptionHint")}
          value={formData.description || ""}
          onChangeText={(t) => updateFormData({ description: t })}
placeholder={ow("business.descriptionPlaceholder")}
          multiline
          numberOfLines={4}
          focusScrollOffset={220}
          style={twStyle("min-h-[120px] text-[17px] pt-4")}
          returnKeyType="default"
          blurOnSubmit={false}
          textAlignVertical="top"
        />
        <Text style={twStyle("mt-2 text-end text-[13px] text-slate-400")}>
{ow("business.charsHint", { count: (formData.description || "").length })}
        </Text>
      </View>
    </View>
  );
}

// ─── Step 4: Payments & policies (terminal capture + booking protection) ─────

type TerminalOpt = {
  id: TerminalOwnershipStatus;
  t: string;
  sub: string;
  icon: ComponentProps<typeof Ionicons>["name"];
};

type TerminalChipOpt<T extends string> = { id: T; label: string };

const TERMINAL_OWNERSHIP_OPTS: TerminalOpt[] = [
  { id: "has_terminal", t: "Yes, I have card machines / payment terminals", sub: "Already set up for in-person card payments", icon: "card-outline" },
  { id: "no_terminal", t: "No, I do not have card machines / payment terminals", sub: "I collect cash or use other methods", icon: "close-circle-outline" },
  { id: "planning_to_get_terminal", t: "I am planning to get one", sub: "Would like to accept card payments in future", icon: "add-circle-outline" },
  { id: "unsure", t: "I am not sure", sub: "Not sure about my current setup", icon: "help-circle-outline" },
];

const TERMINAL_VENDOR_OPTS: TerminalChipOpt<TerminalVendor>[] = [
  { id: "yoco", label: "Yoco" },
  { id: "ikhokha", label: "iKhokha" },
  { id: "capitec", label: "Capitec" },
  { id: "fnb", label: "FNB" },
  { id: "nedbank", label: "Nedbank" },
  { id: "absa", label: "Absa" },
  { id: "standard_bank", label: "Standard Bank" },
  { id: "psp", label: "PSP" },
  { id: "other", label: "Other" },
  { id: "unsure", label: "Not sure" },
];

const TERMINAL_COUNT_OPTS: TerminalChipOpt<TerminalCountRange>[] = [
  { id: "one", label: "1" },
  { id: "two_to_three", label: "2–3" },
  { id: "four_to_ten", label: "4–10" },
  { id: "more_than_ten", label: "10+" },
  { id: "unsure", label: "Not sure" },
];

const TERMINAL_USAGE_OPTS: TerminalChipOpt<TerminalActiveUsageStatus>[] = [
  { id: "yes", label: "Yes" },
  { id: "sometimes", label: "Sometimes" },
  { id: "no", label: "No" },
  { id: "unsure", label: "Not sure" },
];

const TERMINAL_INTEREST_OPTS: TerminalChipOpt<TerminalInterestLevel>[] = [
  { id: "yes", label: "Yes" },
  { id: "maybe_later", label: "Maybe later" },
  { id: "no", label: "No" },
];

function ChipRow<T extends string>({
  opts,
  selected,
  onSelect,
}: {
  opts: TerminalChipOpt<T>[];
  selected: T | undefined;
  onSelect: (v: T) => void;
}) {
  return (
    <View style={twStyle("flex-row flex-wrap gap-2")}>
      {opts.map((o) => {
        const sel = selected === o.id;
        return (
          <TouchableOpacity
            key={o.id}
            onPress={() => { Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light); onSelect(o.id); }}
            style={twStyle(`rounded-xl border px-4 py-2 ${sel ? "border-slate-900 bg-slate-900" : "border-slate-200 bg-white"}`)}
            accessibilityRole="button"
            accessibilityLabel={o.label}
          >
            <Text style={twStyle(`text-[14px] font-medium ${sel ? "text-white" : "text-slate-700"}`)}>{o.label}</Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );
}

function Step4Payment() {
  const { t } = useTranslation();
  const ow = useOw();
  const { formData, updateFormData } = useOnboardingWizard();
  const selectedPreset =
    formData.booking_policy?.preset ?? DEFAULT_BOOKING_POLICY_PRESET;
  const [showMorePolicies, setShowMorePolicies] = useState(
    (ONBOARDING_POLICY_MORE_PRESETS as readonly string[]).includes(selectedPreset),
  );
  const vendorOtherRef = useRef<TextInput>(null);
  const vatNumberRef = useRef<TextInput>(null);
  useAutoFocus(vendorOtherRef, formData.terminal_provider === "other");
  useAutoFocus(vatNumberRef, formData.is_vat_registered === true && formData.terminal_provider !== "other");

  const ownershipStatus = formData.terminal_ownership_status;
  const hasTerminal = ownershipStatus === "has_terminal";
  const noOrPlanning = ownershipStatus === "no_terminal" || ownershipStatus === "planning_to_get_terminal";
  const ownershipOpts = useMemo(
    () =>
      TERMINAL_OWNERSHIP_OPTS.map((o) => ({
        ...o,
        t: ow(`payment.ownership.${o.id}`),
        sub: ow(`payment.ownershipSub.${o.id}`),
      })),
    [ow],
  );
  const vendorOpts = useMemo(
    () =>
      TERMINAL_VENDOR_OPTS.map((o) => ({
        ...o,
        label: o.id === "other" || o.id === "unsure" ? ow(`payment.vendor.${o.id}`) : o.label,
      })),
    [ow],
  );
  const countOpts = useMemo(
    () => TERMINAL_COUNT_OPTS.map((o) => ({ ...o, label: ow(`payment.count.${o.id}`) })),
    [ow],
  );
  const usageOpts = useMemo(
    () => TERMINAL_USAGE_OPTS.map((o) => ({ ...o, label: ow(`payment.usage.${o.id}`) })),
    [ow],
  );
  const interestOpts = useMemo(
    () => TERMINAL_INTEREST_OPTS.map((o) => ({ ...o, label: ow(`payment.interest.${o.id}`) })),
    [ow],
  );

  return (
    <View style={twStyle("gap-6")}>
      {/* Primary question */}
      <View>
<Text style={twStyle(labelCls)}>{ow("payment.terminalLabel")}</Text>
        <Text style={twStyle("mb-3 text-[14px] text-slate-500")}>
{ow("payment.terminalHint")}
        </Text>
        <View style={twStyle("gap-4")}>
{ownershipOpts.map((o) => {
            const sel = ownershipStatus === o.id;
            return (
              <TouchableOpacity
                key={o.id}
                onPress={() => {
                  Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                  updateFormData({ terminal_ownership_status: o.id });
                }}
                style={twStyle(
                  `rounded-[1.5rem] border p-5 flex-row items-center gap-4 ${sel ? "border-primary bg-primary/10 shadow-sm" : "border-slate-100 bg-white shadow-sm"}`
                )}
                accessibilityRole="button"
                accessibilityLabel={o.t}
              >
                <View style={twStyle(`h-12 w-12 items-center justify-center rounded-full ${sel ? "bg-primary" : "bg-slate-50"}`)}>
                  <Ionicons name={o.icon} size={22} color={sel ? "#fff" : "#64748b"} />
                </View>
                <View style={twStyle("flex-1")}>
                  <Text style={twStyle(`text-[15px] font-semibold ${sel ? "text-slate-900" : "text-slate-800"}`)}>{o.t}</Text>
                  <Text style={twStyle("mt-1 text-[13px] text-slate-500")}>{o.sub}</Text>
                </View>
                {sel ? (
                  <Ionicons name="checkmark-circle" size={24} color={Colors.primary} />
                ) : (
                  <View style={twStyle("h-6 w-6 rounded-full border-2 border-slate-200")} />
                )}
              </TouchableOpacity>
            );
          })}
        </View>
      </View>

      {/* Follow-ups: provider HAS a terminal */}
      {hasTerminal && (
        <View style={twStyle("gap-5 rounded-[1.5rem] border border-slate-100 bg-slate-50 p-5")}>
          <View style={twStyle("gap-2")}>
<Text style={twStyle("text-[14px] font-semibold text-slate-800")}>{ow("payment.whichProvider")}</Text>
<ChipRow opts={vendorOpts} selected={formData.terminal_provider as TerminalVendor | undefined} onSelect={(v) => updateFormData({ terminal_provider: v, terminal_provider_other: v !== "other" ? undefined : formData.terminal_provider_other })} />
            {formData.terminal_provider === "other" && (
              <OnboardingTextField
                ref={vendorOtherRef}
label={ow("payment.vendorOtherLabel")}
                value={formData.terminal_provider_other || ""}
                onChangeText={(t) => updateFormData({ terminal_provider_other: t })}
placeholder={ow("payment.vendorOtherPlaceholder")}
                containerStyle={twStyle("mt-2")}
                returnKeyType="done"
              />
            )}
          </View>
          <View style={twStyle("gap-2")}>
<Text style={twStyle("text-[14px] font-semibold text-slate-800")}>{ow("payment.howMany")}</Text>
<ChipRow opts={countOpts} selected={formData.terminal_count_range as TerminalCountRange | undefined} onSelect={(v) => updateFormData({ terminal_count_range: v })} />
          </View>
          <View style={twStyle("gap-2")}>
<Text style={twStyle("text-[14px] font-semibold text-slate-800")}>{ow("payment.activelyUsed")}</Text>
<ChipRow opts={usageOpts} selected={formData.terminal_active_usage_status as TerminalActiveUsageStatus | undefined} onSelect={(v) => updateFormData({ terminal_active_usage_status: v })} />
          </View>
          <View style={twStyle("gap-2")}>
<Text style={twStyle("text-[14px] font-semibold text-slate-800")}>{ow("payment.interestedIntegrated")}</Text>
<ChipRow opts={interestOpts} selected={formData.interested_in_platform_terminal as TerminalInterestLevel | undefined} onSelect={(v) => updateFormData({ interested_in_platform_terminal: v })} />
          </View>
        </View>
      )}

      {/* Follow-up: No / Planning */}
      {noOrPlanning && (
        <View style={twStyle("gap-3 rounded-[1.5rem] border border-slate-100 bg-slate-50 p-5")}>
<Text style={twStyle("text-[14px] font-semibold text-slate-800")}>{ow("payment.interestedFuture")}</Text>
<Text style={twStyle("text-[13px] text-slate-500")}>{ow("payment.interestedFutureHint")}</Text>
<ChipRow opts={interestOpts} selected={formData.interested_in_platform_terminal as TerminalInterestLevel | undefined} onSelect={(v) => updateFormData({ interested_in_platform_terminal: v })} />
        </View>
      )}

      <View
        style={twStyle("rounded-[1.5rem] border border-slate-200 bg-white p-5 gap-4 shadow-sm")}
      >
        <View style={twStyle("flex-row items-center gap-4")}>
          <View style={twStyle("h-10 w-10 items-center justify-center rounded-full bg-slate-50")}>
            <Ionicons name="receipt-outline" size={20} color="#64748b" />
          </View>
          <View style={twStyle("flex-1")}>
<Text style={twStyle("text-[17px] font-semibold text-slate-900")}>
              {ow("payment.vatTitle")}
            </Text>
            <Text style={twStyle("mt-1 text-[14px] text-slate-500")}>
{ow("payment.vatHint")}
            </Text>
          </View>
          <Switch
            value={formData.is_vat_registered === true}
            onValueChange={(v) =>
              updateFormData({
                is_vat_registered: v,
                vat_number: v ? formData.vat_number : undefined,
              })
            }
            trackColor={{ false: "#e2e8f0", true: Colors.primary }}
          />
        </View>
        {formData.is_vat_registered ? (
          <>
            <View style={twStyle("h-px bg-slate-100")} />
            <OnboardingTextField
              ref={vatNumberRef}
label={ow("payment.vatNumber")}
              value={formData.vat_number || ""}
              onChangeText={(t) =>
                updateFormData({ vat_number: t.replace(/\D/g, "").slice(0, 10) })
              }
placeholder={ow("payment.vatPlaceholder")}
              keyboardType="number-pad"
              returnKeyType="done"
              inputAccessoryViewID={KEYBOARD_ACCESSORY.vat}
            />
            <KeyboardDoneAccessory nativeID={KEYBOARD_ACCESSORY.vat} />
            <View style={twStyle("flex-row items-center justify-between pt-2")}>
              <Text style={twStyle("flex-1 text-[14px] text-slate-700 pr-3")}>
                {ow("payment.pricesIncludeVat")}
              </Text>
              <Switch
                value={formData.tax_inclusive !== false}
                onValueChange={(v) => updateFormData({ tax_inclusive: v })}
                trackColor={{ false: "#e2e8f0", true: Colors.primary }}
              />
            </View>
          </>
        ) : null}
      </View>

      <View
        style={twStyle(
          "rounded-[1.5rem] border border-amber-200 bg-amber-50 p-4 flex-row gap-3",
        )}
      >
        <Ionicons name="information-circle-outline" size={20} color="#b45309" />
        <Text style={twStyle("flex-1 text-[13px] leading-5 text-amber-900")}>
{ow("payment.payoutHint")}
        </Text>
      </View>

      <View style={twStyle("gap-3")}>
        <Text style={twStyle(labelCls)}>{ow("payment.bookingProtectionTitle")}</Text>
        <Text style={twStyle("text-[14px] text-slate-600")}>{ow("payment.bookingProtectionMoneyLine1")}</Text>
        <Text style={twStyle("text-[14px] text-slate-500")}>{ow("payment.bookingProtectionMoneyLine2")}</Text>
        <Text style={twStyle("text-[14px] text-slate-500")}>
          {ow("payment.bookingProtectionHint")}
        </Text>
        <View style={twStyle("gap-3")}>
          {ONBOARDING_POLICY_PRIMARY_PRESETS.map((presetId) => {
            const preset = BOOKING_POLICY_PRESETS[presetId];
            const sel = selectedPreset === presetId;
            const title =
              presetId === "standard"
                ? ow("payment.policyEverydayVisits")
                : ow("payment.policyLongJobs");
            const description = t(`provider.bookingPolicy.${presetId}Desc`);
            return (
              <TouchableOpacity
                key={presetId}
                onPress={() => {
                  Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                  updateFormData({
                    booking_policy: {
                      preset: presetId,
                      allow_double_booking: formData.booking_policy?.allow_double_booking === true,
                    },
                  });
                }}
                style={twStyle(
                  `rounded-[1.5rem] border p-5 ${sel ? "border-primary bg-primary/10 shadow-sm" : "border-slate-100 bg-white shadow-sm"}`,
                )}
                accessibilityRole="button"
                accessibilityState={{ selected: sel }}
                accessibilityLabel={title}
              >
                <Text
                  style={twStyle(
                    `text-[15px] font-semibold ${sel ? "text-slate-900" : "text-slate-800"}`,
                  )}
                >
                  {title}
                </Text>
                <Text style={twStyle("mt-1 text-[13px] leading-5 text-slate-500")}>
                  {description}
                </Text>
              </TouchableOpacity>
            );
          })}
          <TouchableOpacity onPress={() => setShowMorePolicies((v) => !v)} accessibilityRole="button">
            <Text style={twStyle("text-[14px] font-medium text-slate-700")}>
              {ow("payment.policyMoreOptions")}
            </Text>
          </TouchableOpacity>
          {showMorePolicies
            ? ONBOARDING_POLICY_MORE_PRESETS.map((presetId) => {
                const preset = BOOKING_POLICY_PRESETS[presetId];
                const sel = selectedPreset === presetId;
                const title = t(preset.labelKey);
                const description = t(`provider.bookingPolicy.${presetId}Desc`);
                return (
                  <TouchableOpacity
                    key={presetId}
                    onPress={() => {
                      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                      updateFormData({
                    booking_policy: {
                      preset: presetId,
                      allow_double_booking: formData.booking_policy?.allow_double_booking === true,
                    },
                  });
                    }}
                    style={twStyle(
                      `rounded-[1.5rem] border p-5 ${sel ? "border-primary bg-primary/10 shadow-sm" : "border-slate-100 bg-white shadow-sm"}`,
                    )}
                    accessibilityRole="button"
                    accessibilityState={{ selected: sel }}
                    accessibilityLabel={title}
                  >
                    <Text
                      style={twStyle(
                        `text-[15px] font-semibold ${sel ? "text-slate-900" : "text-slate-800"}`,
                      )}
                    >
                      {title}
                    </Text>
                    <Text style={twStyle("mt-1 text-[13px] leading-5 text-slate-500")}>
                      {description}
                    </Text>
                  </TouchableOpacity>
                );
              })
            : null}
        </View>
        <View style={twStyle("mt-2 flex-row items-start gap-3 rounded-xl border border-slate-200 bg-slate-50 p-4")}>
          <Switch
            value={formData.booking_policy?.allow_double_booking === true}
            onValueChange={(v) =>
              updateFormData({
                booking_policy: {
                  preset: selectedPreset,
                  allow_double_booking: v,
                },
              })
            }
            trackColor={{ false: "#e2e8f0", true: Colors.primary }}
            accessibilityLabel={ow("payment.allowDoubleBooking")}
          />
          <View style={twStyle("flex-1")}>
            <Text style={twStyle("text-[15px] font-semibold text-slate-900")}>
              {ow("payment.allowDoubleBooking")}
            </Text>
            <Text style={twStyle("mt-1 text-[13px] leading-5 text-slate-600")}>
              {formData.business_type === "mobile"
                ? ow("payment.allowDoubleBookingHintFreelancer")
                : ow("payment.allowDoubleBookingHint")}
            </Text>
            {formData.business_type !== "mobile" ? (
              <Text style={twStyle("mt-2 text-[13px] leading-5 text-slate-600")}>
                {ow("payment.roomCapacityHint")}
              </Text>
            ) : null}
          </View>
        </View>
      </View>
    </View>
  );
}

// ─── Step 5: Previous software picker ────────────────────────────────────────

type SoftwareOption = {
  id: string;
  label: string;
  icon: ComponentProps<typeof Ionicons>["name"];
};

/**
 * Icon map for all slugs that exist in `previous_software_options`.
 * Slugs not present here fall back to `apps-outline`.
 */
const SLUG_ICON_MAP: Record<string, ComponentProps<typeof Ionicons>["name"]> = {
  mangomint: "sparkles-outline",
  fresha: "calendar-outline",
  booksy: "book-outline",
  Malakyt: "apps-outline",
  acuity: "alarm-outline",
  mindbody: "body-outline",
  glossgenius: "color-wand-outline",
  schedulicity: "calendar-clear-outline",
  vagaro: "grid-outline",
  salon_iris: "flower-outline",
  phorest: "leaf-outline",
  zenoti: "business-outline",
  mio: "phone-portrait-outline",
};

/**
 * Exact mirror of the `previous_software_options` table (sorted by display_order),
 * excluding the special "none" and "other" entries which live in ALWAYS_BOTTOM.
 *
 * The API replaces this at runtime; the fallback only applies when the network
 * call fails or the table is empty.
 */
const FALLBACK_SOFTWARE: SoftwareOption[] = [
  { id: "mangomint", label: "Mangomint", icon: "sparkles-outline" },
  { id: "fresha", label: "Fresha", icon: "calendar-outline" },
  { id: "booksy", label: "Booksy", icon: "book-outline" },
  { id: "Malakyt", label: "Malakyt", icon: "apps-outline" },
  { id: "acuity", label: "Acuity Scheduling", icon: "alarm-outline" },
  { id: "mindbody", label: "Mindbody", icon: "body-outline" },
  { id: "glossgenius", label: "GlossGenius", icon: "color-wand-outline" },
  { id: "schedulicity", label: "Schedulicity", icon: "calendar-clear-outline" },
  { id: "vagaro", label: "Vagaro", icon: "grid-outline" },
  { id: "salon_iris", label: "Salon Iris", icon: "flower-outline" },
  { id: "phorest", label: "Phorest", icon: "leaf-outline" },
  { id: "zenoti", label: "Zenoti", icon: "business-outline" },
  { id: "mio", label: "Mio", icon: "phone-portrait-outline" },
];

/** Always pinned at the bottom — same slugs/names as in the table. */
const ALWAYS_BOTTOM: SoftwareOption[] = [
  { id: "none", label: "None / First time using salon software", icon: "hand-left-outline" },
  { id: "other", label: "Other (please specify)", icon: "ellipsis-horizontal-outline" },
];

/** Slugs managed by ALWAYS_BOTTOM — filtered out of the API-mapped list to avoid duplicates. */
const SPECIAL_SLUGS = new Set(["none", "other"]);

function Step5Software() {
  const ow = useOw();
  const { formData, updateFormData } = useOnboardingWizard();
  const customSoftwareRef = useRef<TextInput>(null);

  // Start with the built-in fallback so the UI is never blank while loading.
  const [softwareOptions, setSoftwareOptions] = useState<SoftwareOption[]>(FALLBACK_SOFTWARE);
  const [loadingOptions, setLoadingOptions] = useState(true);

  const [customValue, setCustomValue] = useState(
    formData.previous_software === "other" ? formData.previous_software_other || "" : ""
  );

  // Fetch the canonical list from the platform API — same source as the web onboarding.
  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await api.get<
          { id: string; name: string; slug: string; display_order?: number }[]
        >("/api/public/previous-software-options");
        if (!active) return;
        const list = Array.isArray(res.data) ? res.data : [];
        if (list.length > 0) {
          // Filter out "none" and "other" — those are handled by ALWAYS_BOTTOM.
          const mapped = list
            .filter((o) => !SPECIAL_SLUGS.has(o.slug))
            .map(
              (o): SoftwareOption => ({
                id: o.slug,
                label: o.name,
                icon: SLUG_ICON_MAP[o.slug] ?? ("apps-outline" as const),
              })
            );
          if (mapped.length > 0) setSoftwareOptions(mapped);
        }
        // If API returns nothing usable, keep FALLBACK_SOFTWARE already set above.
      } catch {
        // Non-blocking — fallback list already in state.
      } finally {
        if (active) setLoadingOptions(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  // All displayed options: dynamic/fallback list + always-bottom fixed options.
  const allOptions = [...softwareOptions, ...ALWAYS_BOTTOM.map((o) => ({ ...o, label: ow(`software.${o.id}`) }))];

  const selectedId =
    formData.previous_software === "other"
      ? "other"
      : formData.previous_software === "none"
        ? "none"
        : (allOptions.find((s) => s.id === formData.previous_software)?.id ?? "");

  useAutoFocus(customSoftwareRef, selectedId === "other");

  const handleSelect = (id: string) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    if (id === "other") {
      updateFormData({
        previous_software: "other",
        previous_software_other: customValue || undefined,
      });
    } else {
      updateFormData({ previous_software: id || undefined, previous_software_other: undefined });
      setCustomValue("");
    }
  };

  return (
    <View style={twStyle("gap-4")}>
      <View style={twStyle("rounded-[1.5rem] bg-slate-50 px-5 py-4")}>
        <Text style={twStyle("text-[14px] leading-5 text-slate-600")}>
{ow("software.intro")}
        </Text>
      </View>

      {loadingOptions ? (
        <View style={twStyle("items-center py-6")}>
          <ActivityIndicator color="#0f172a" size="small" />
<Text style={twStyle("mt-2 text-[13px] text-slate-400")}>{ow("software.loading")}</Text>
        </View>
      ) : (
        <View style={twStyle("flex-row flex-wrap gap-2.5")}>
          {allOptions.map((s) => {
            const sel = selectedId === s.id;
            return (
              <TouchableOpacity
                key={s.id}
                onPress={() => handleSelect(s.id)}
                style={twStyle(
                  `flex-row items-center gap-2 rounded-full border px-4 py-3 transition-all duration-300 ${sel ? "border-primary bg-primary/10 shadow-sm" : "border-slate-200 bg-white"}`
                )}
                accessibilityRole="button"
                accessibilityLabel={s.label}
                accessibilityState={{ selected: sel }}
              >
                <Ionicons name={s.icon} size={16} color={sel ? Colors.primary : "#64748b"} />
                <Text
                  style={twStyle(
                    `text-[15px] font-semibold ${sel ? "text-slate-900" : "text-slate-700"}`
                  )}
                >
                  {s.label}
                </Text>
                {sel ? <Ionicons name="checkmark-circle" size={16} color={Colors.primary} /> : null}
              </TouchableOpacity>
            );
          })}
        </View>
      )}

      {selectedId === "other" ? (
        <>
          <OnboardingTextField
            ref={customSoftwareRef}
label={ow("software.otherName")}
            value={customValue}
            onChangeText={(t) => {
              setCustomValue(t);
              const slug = t.toLowerCase().replace(/\s+/g, "_").slice(0, 80);
              updateFormData({
                previous_software: "other",
                previous_software_other: slug || undefined,
              });
            }}
placeholder={ow("software.otherPlaceholder")}
            returnKeyType="done"
            inputAccessoryViewID={KEYBOARD_ACCESSORY.software}
          />
          <KeyboardDoneAccessory nativeID={KEYBOARD_ACCESSORY.software} />
        </>
      ) : null}

      {/* Show the currently-selected value for confirmation when it matches
          a free-form slug that isn't in the displayed list (edge case on resume). */}
      {formData.previous_software &&
      formData.previous_software !== "other" &&
      formData.previous_software !== "none" &&
      !allOptions.find((s) => s.id === formData.previous_software) ? (
        <View
          style={twStyle(
            "flex-row items-center gap-3 rounded-[1.5rem] border border-slate-200 bg-slate-50 px-4 py-3"
          )}
        >
          <Ionicons name="checkmark-circle" size={18} color="#0f172a" />
          <Text style={twStyle("text-[15px] text-slate-700")}>
{ow("software.selected")}
            <Text style={twStyle("font-semibold")}>
              {formData.previous_software.replace(/_/g, " ")}
            </Text>
          </Text>
          <TouchableOpacity
            onPress={() =>
              updateFormData({ previous_software: undefined, previous_software_other: undefined })
            }
            style={twStyle("ms-auto")}
          >
<Text style={twStyle("text-[13px] font-semibold text-slate-400")}>{ow("software.clear")}</Text>
          </TouchableOpacity>
        </View>
      ) : null}
    </View>
  );
}

// ─── Step 6: Payroll ─────────────────────────────────────────────────────────

type PayrollOpt = {
  id: "commission" | "hourly" | "both" | "other";
  label: string;
  sub: string;
  icon: ComponentProps<typeof Ionicons>["name"];
};

function Step6Payroll() {
  const ow = useOw();
  const { formData, updateFormData } = useOnboardingWizard();
  const opts: PayrollOpt[] = [
    {
      id: "commission",
      label: ow("payroll.commission"),
      sub: ow("payroll.commissionSub"),
      icon: "pie-chart-outline",
    },
    {
      id: "hourly",
      label: ow("payroll.hourly"),
      sub: ow("payroll.hourlySub"),
      icon: "time-outline",
    },
    {
      id: "both",
      label: ow("payroll.mixed"),
      sub: ow("payroll.mixedSub"),
      icon: "layers-outline",
    },
    {
      id: "other",
      label: ow("payroll.other"),
      sub: ow("payroll.otherSub"),
      icon: "ellipsis-horizontal-circle-outline",
    },
  ];
  return (
    <View style={twStyle("gap-6")}>
      <View style={twStyle("rounded-[1.5rem] bg-slate-50 px-5 py-4")}>
        <Text style={twStyle("text-[14px] leading-5 text-slate-600")}>
{ow("payroll.intro")}
        </Text>
      </View>
      <View>
<Text style={twStyle(labelCls)}>{ow("payroll.model")}</Text>
        <View style={twStyle("gap-4 mt-2")}>
          {opts.map((o) => {
            const sel = formData.payroll_type === o.id;
            return (
              <TouchableOpacity
                key={o.id}
                onPress={() => updateFormData({ payroll_type: o.id })}
                style={twStyle(
                  `rounded-[1.5rem] border p-5 flex-row items-center gap-4 transition-all duration-300 ${sel ? "border-primary bg-primary/10 shadow-sm" : "border-slate-100 bg-white shadow-sm"}`
                )}
                accessibilityRole="button"
                accessibilityLabel={o.label}
                accessibilityState={{ selected: sel }}
              >
                <View
                  style={twStyle(
                    `h-12 w-12 items-center justify-center rounded-full ${sel ? "bg-primary" : "bg-slate-50"}`
                  )}
                >
                  <Ionicons name={o.icon} size={22} color={sel ? "#fff" : "#64748b"} />
                </View>
                <View style={twStyle("flex-1")}>
                  <Text
                    style={twStyle(
                      `text-[17px] font-semibold ${sel ? "text-slate-900" : "text-slate-800"}`
                    )}
                  >
                    {o.label}
                  </Text>
                  <Text style={twStyle("mt-1 text-[14px] text-slate-500")}>{o.sub}</Text>
                </View>
                {sel ? (
                  <Ionicons name="checkmark-circle" size={24} color={Colors.primary} />
                ) : (
                  <View style={twStyle("h-6 w-6 rounded-full border-2 border-slate-200")} />
                )}
              </TouchableOpacity>
            );
          })}
        </View>
      </View>
      <View
        style={twStyle("rounded-[1.5rem] border border-slate-200 bg-white p-5 gap-3 shadow-sm")}
      >
        <OnboardingTextField
label={ow("payroll.optionalDetails")}
hint={ow("payroll.optionalHint")}
          value={formData.payroll_details || ""}
          onChangeText={(t) => updateFormData({ payroll_details: t })}
placeholder={ow("payroll.optionalPlaceholder")}
          returnKeyType="done"
          inputAccessoryViewID={KEYBOARD_ACCESSORY.payroll}
        />
        <KeyboardDoneAccessory nativeID={KEYBOARD_ACCESSORY.payroll} />
      </View>
    </View>
  );
}

// ─── Step 7: Location ────────────────────────────────────────────────────────

function Step7Location() {
  const ow = useOw();
  const { formData, updateFormData } = useOnboardingWizard();
  const onboardingScroll = useOnboardingScroll();
  const { width: windowWidth } = useWindowDimensions();
  const streetSearchRef = useRef<TextInput>(null);
  const line2Ref = useRef<TextInput>(null);
  const cityRef = useRef<TextInput>(null);
  useAutoFocus(streetSearchRef, true, { resetScrollFirst: true });
  const [mapPinOpen, setMapPinOpen] = useState(false);
  useTrackedRestorableOverlay(
    "onboarding-map-pin",
    mapPinOpen,
    () => setMapPinOpen(false),
    () => setMapPinOpen(true),
  );
  const [locating, setLocating] = useState(false);

  const addr = formData.address ?? {
    line1: "",
    city: "",
    state: "",
    postal_code: "",
    country: DEFAULT_COUNTRY_NAME,
  };
  const mapboxCountry = countryFilterIso2FromStorage(addr.country || DEFAULT_COUNTRY_NAME) ?? "ZA";

  const applyAddressUpdate = (next: typeof addr) => {
    const zonePatch = zoneSuggestInvalidationPatch(
      addr.latitude,
      addr.longitude,
      next.latitude,
      next.longitude,
    );
    updateFormData({ ...(zonePatch ?? {}), address: next });
  };

  const onSelect = (p: ParsedAddress) => {
    applyAddressUpdate({
      ...addr,
      line1: p.address_line1,
      neighborhood: p.neighborhood,
      metro: p.metro,
      city: p.city,
      state: p.state,
      postal_code: p.postal_code,
      country: p.country || DEFAULT_COUNTRY_NAME,
      latitude: p.latitude,
      longitude: p.longitude,
    });
  };

  const handleUseCurrentLocation = async () => {
    if (locating) return;
    setLocating(true);
    try {
      const allowed = await ensureForegroundLocationPermission(PERMISSION_COPY.locationAddressFromCurrent);
      if (!allowed) {
        return;
      }
      const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Highest });
      const lat = loc.coords.latitude;
      const lng = loc.coords.longitude;
      const defaultCountry = addr.country?.trim() || DEFAULT_COUNTRY_NAME;
      const mapped = await reverseGeocodeCoordinates(lat, lng, defaultCountry);
      if (mapped) {
        applyAddressUpdate({
          ...addr,
          line1: mapped.address_line1 || addr.line1 || ow("location.currentLocationFallback"),
          neighborhood: mapped.neighborhood,
          metro: mapped.metro,
          city: mapped.city || addr.city || "",
          state: mapped.state || addr.state || "",
          postal_code: mapped.postal_code || addr.postal_code || "",
          country: mapped.country || defaultCountry,
          latitude: mapped.latitude,
          longitude: mapped.longitude,
        });
      } else {
        applyAddressUpdate({ ...addr, latitude: lat, longitude: lng });
      }
    } catch (e) {
      alertAfterSheetsHidden(ow("location.errorTitle"), e instanceof Error ? e.message : ow("location.couldNotRead"));
    } finally {
      setLocating(false);
    }
  };

  const handleDropPinConfirm = async (lat: number, lng: number) => {
    const defaultCountry = addr.country?.trim() || DEFAULT_COUNTRY_NAME;
    const mapped = await reverseGeocodeCoordinates(lat, lng, defaultCountry);
    if (mapped) {
      applyAddressUpdate({
        ...addr,
        line1: mapped.address_line1 || addr.line1,
        neighborhood: mapped.neighborhood,
        metro: mapped.metro,
        city: mapped.city || addr.city,
        state: mapped.state || addr.state,
        postal_code: mapped.postal_code || addr.postal_code,
        country: mapped.country || defaultCountry,
        latitude: mapped.latitude,
        longitude: mapped.longitude,
      });
    } else {
      applyAddressUpdate({ ...addr, latitude: lat, longitude: lng });
    }
    setMapPinOpen(false);
  };

  return (
    <View style={twStyle("gap-6")}>
      <View style={twStyle("rounded-[1.5rem] bg-slate-50 px-5 py-4")}>
        <Text style={twStyle("text-[14px] leading-5 text-slate-600")}>
{ow("location.intro")}
        </Text>
      </View>
      <AddressAutocomplete
        value={addr.line1 || ""}
        onSelect={onSelect}
        onBlur={(q) => {
          if (q.trim()) {
            updateFormData({
              address: { ...addr, line1: q.trim(), country: addr.country || DEFAULT_COUNTRY_NAME },
            });
          }
        }}
label={ow("location.streetAddress")}
        countryCode={mapboxCountry}
        defaultCountryName={DEFAULT_COUNTRY_NAME}
        inputRef={streetSearchRef}
        onFocus={() => onboardingScroll?.scrollToFocusedInput(streetSearchRef)}
        returnKeyType="next"
        blurOnSubmit={false}
        onSubmitEditing={() => line2Ref.current?.focus()}
        proximity={
          addr.latitude && addr.longitude
            ? { latitude: addr.latitude, longitude: addr.longitude }
            : undefined
        }
      />
      <View style={twStyle("flex-row flex-wrap gap-3")}>
        <TouchableOpacity
          onPress={() => void handleUseCurrentLocation()}
          disabled={locating}
          style={twStyle(
            `rounded-full border px-4 py-2.5 flex-row items-center gap-2 transition-all duration-300 ${locating ? "border-slate-200 bg-slate-100" : "border-primary bg-primary shadow-sm"}`
          )}
          accessibilityRole="button"
accessibilityLabel={ow("location.useCurrentA11y")}
        >
          {locating ? (
            <ActivityIndicator size="small" color="#fff" />
          ) : (
            <Ionicons name="locate-outline" size={16} color="#fff" />
          )}
          <Text
            style={twStyle(
              `text-[14px] font-semibold ${locating ? "text-slate-500" : "text-white"}`
            )}
          >
{locating ? ow("location.locating") : ow("location.currentLocation")}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          onPress={() => setMapPinOpen(true)}
          style={twStyle(
            "rounded-full border border-slate-200 bg-white px-4 py-2.5 flex-row items-center gap-2 shadow-sm transition-all duration-300"
          )}
          accessibilityRole="button"
accessibilityLabel={ow("location.dropPinA11y")}
        >
          <Ionicons name="map-outline" size={16} color="#0f172a" />
<Text style={twStyle("text-[14px] font-semibold text-slate-800")}>{ow("location.dropPin")}</Text>
        </TouchableOpacity>
      </View>

      {addr.latitude != null && addr.longitude != null ? (
        <View style={twStyle("mt-2")}>
          <View
            style={twStyle("overflow-hidden rounded-[1.5rem] border border-slate-200 shadow-sm")}
          >
            <StaticMapImage
              latitude={addr.latitude}
              longitude={addr.longitude}
              width={Math.min(windowWidth - 48, 400)}
              height={160}
              zoom={15}
            />
          </View>
          <Text style={twStyle("mt-2 text-center text-[13px] text-slate-500")}>
{ow("location.mapPreview")}
          </Text>
        </View>
      ) : null}

      <View style={twStyle("gap-4 mt-2")}>
        <OnboardingTextField
          ref={line2Ref}
label={ow("location.aptOptional")}
          value={addr.line2 || ""}
          onChangeText={(t) => updateFormData({ address: { ...addr, line2: t || undefined } })}
          returnKeyType="next"
          blurOnSubmit={false}
          onSubmitEditing={() => cityRef.current?.focus()}
        />
        <OnboardingTextField
          ref={cityRef}
label={ow("location.city")}
          value={addr.city || ""}
          onChangeText={(t) => updateFormData({ address: { ...addr, city: t } })}
          textContentType="addressCity"
          autoComplete="address-line2"
          returnKeyType="done"
        />
        <AddressCountryPicker
label={ow("location.country")}
          value={addr.country || ""}
          onChange={(country) => updateFormData({ address: { ...addr, country } })}
        />
      </View>

      <AddressMapPinModal
        visible={mapPinOpen}
        onClose={() => setMapPinOpen(false)}
        onPickCoordinates={(lat, lng) => {
          void handleDropPinConfirm(lat, lng);
        }}
        initialCoordinate={
          addr.latitude != null && addr.longitude != null
            ? { latitude: addr.latitude, longitude: addr.longitude }
            : null
        }
      />
    </View>
  );
}

// ─── Step 8: Photos ───────────────────────────────────────────────────────────

// §provider-onboarding-photos 2026-05: client-side guardrails mirror
// `/api/upload` server limits (5MB image-only). Without these, large gallery
// selections silently failed after the multi-MB upload completed, which both
// wasted bandwidth and broke the "select 4+ photos" path the user reported.
const ONBOARDING_UPLOAD_MAX_BYTES = 5 * 1024 * 1024;
const ONBOARDING_ALLOWED_MIME = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
  "image/heic",
  "image/heif",
]);
const ONBOARDING_GALLERY_LIMIT = 12;

function inferMime(asset: { mimeType?: string | null; fileName?: string | null }): string {
  const mime = (asset.mimeType || "").toLowerCase().split(";")[0]?.trim();
  if (mime && ONBOARDING_ALLOWED_MIME.has(mime)) return mime;
  const ext = (asset.fileName || "").toLowerCase().split(".").pop();
  switch (ext) {
    case "png":
      return "image/png";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "heic":
      return "image/heic";
    case "heif":
      return "image/heif";
    case "jpg":
    case "jpeg":
    default:
      return "image/jpeg";
  }
}

async function uploadOnboardingImage(
  uri: string,
  mime: string,
  name: string
): Promise<string | null> {
  const formData = new FormData();
  await appendUploadFile(formData, "file", { uri, type: mime, name });
  formData.append("folder", "provider-onboarding");
  const res = await api.fetch<{ url?: string }>("/api/upload", {
    method: "POST",
    body: formData,
  });
  if (res.error || !res.data?.url) return null;
  return res.data.url;
}

function Step8Photos() {
  const ow = useOw();
  const { formData, updateFormData } = useOnboardingWizard();
  const { pickWithOptions, pickMultipleFromLibrary } = useImagePicker();
  const [uploading, setUploading] = useState<{ thumb: boolean; avatar: boolean; gallery: boolean }>(
    { thumb: false, avatar: false, gallery: false }
  );
  // Local (file://) URIs of just-picked images so the preview appears instantly
  // while the upload to storage is still in flight. Cleared once the remote URL
  // lands (preview prefers the remote URL) or if the upload fails.
  const [localPreview, setLocalPreview] = useState<{ thumb?: string; avatar?: string }>({});
  const [galleryProgress, setGalleryProgress] = useState<{ done: number; total: number } | null>(
    null,
  );

  const pick = async (kind: "thumb" | "avatar" | "gallery") => {
    const isGallery = kind === "gallery";
    const currentGallery = formData.gallery || [];
    const remainingSlots = isGallery
      ? Math.max(0, ONBOARDING_GALLERY_LIMIT - currentGallery.length)
      : 1;
    if (isGallery && remainingSlots <= 0) {
      alertAfterSheetsHidden(
        ow("photos.galleryFullTitle"),
        ow("photos.galleryFullBody", { count: ONBOARDING_GALLERY_LIMIT }),
      );
      return;
    }

    let pickedAssets: ImagePicker.ImagePickerAsset[] = [];
    if (isGallery) {
      const assets = await pickMultipleFromLibrary({
        mediaTypes: ImagePicker.MediaTypeOptions.Images,
        selectionLimit: remainingSlots,
      });
      if (!assets?.length) return;
      pickedAssets = assets;
    } else {
      const single = await pickWithOptions({
        mediaTypes: ImagePicker.MediaTypeOptions.Images,
        allowsEditing: true,
        quality: 0.85,
      });
      if (!single) return;
      pickedAssets = [
        {
          uri: single.uri,
          width: single.width,
          height: single.height,
          fileName: single.fileName,
          mimeType: single.mimeType,
          fileSize: single.fileSize,
        },
      ];
    }

    // Pre-validate everything client-side so we never start the upload on
    // assets we know the server will reject (saves 5MB+ wasted bandwidth and
    // surfaces the failure immediately).
    const validAssets: ImagePicker.ImagePickerAsset[] = [];
    const rejected: string[] = [];
    for (const a of pickedAssets) {
      const mime = inferMime({ mimeType: a.mimeType, fileName: a.fileName });
      if (!ONBOARDING_ALLOWED_MIME.has(mime)) {
        rejected.push(ow("photos.unsupportedType", { name: a.fileName || ow("photos.imageFallback") }));
        continue;
      }
      const size = (a as { fileSize?: number }).fileSize;
      if (typeof size === "number" && size > ONBOARDING_UPLOAD_MAX_BYTES) {
        rejected.push(ow("photos.largerThan5mb", { name: a.fileName || ow("photos.imageFallback") }));
        continue;
      }
      validAssets.push(a);
    }
    if (rejected.length > 0 && validAssets.length === 0) {
      alertAfterSheetsHidden(ow("photos.couldntAddTitle"), rejected.join("\n"));
      return;
    }
    if (rejected.length > 0) {
      alertAfterSheetsHidden(ow("photos.someSkippedTitle"), rejected.join("\n"));
    }
    if (validAssets.length === 0) return;

    if (!isGallery) {
      setLocalPreview((p) => ({ ...p, [kind]: validAssets[0].uri }));
    }

    setUploading((p) => ({ ...p, [kind]: true }));
    try {
      if (!isGallery) {
        const a = validAssets[0];
        const url = await uploadOnboardingImage(
          a.uri,
          inferMime({ mimeType: a.mimeType, fileName: a.fileName }),
          a.fileName || `img-${Date.now()}.jpg`,
        );
        if (!url) {
          setLocalPreview((p) => ({ ...p, [kind]: undefined }));
          alertAfterSheetsHidden(ow("photos.uploadFailedTitle"), ow("photos.uploadFailedRetry"));
          return;
        }
        if (kind === "thumb") updateFormData({ thumbnail_url: url });
        else updateFormData({ avatar_url: url });
        setLocalPreview((p) => ({ ...p, [kind]: undefined }));
      } else {
        // §provider-onboarding-photos 2026-05: previous parallel `Promise.all`
        // over up to 10 multi-MB images was unreliable on mobile networks and
        // broke when the device throttled requests. Sequential uploads keep
        // memory and bandwidth predictable, surface partial failures cleanly,
        // and let us show "X of Y" progress instead of a frozen spinner.
        const baseGallery = formData.gallery || [];
        const newUrls: string[] = [];
        const failed: string[] = [];
        setGalleryProgress({ done: 0, total: validAssets.length });
        for (let i = 0; i < validAssets.length; i++) {
          const a = validAssets[i];
          const url = await uploadOnboardingImage(
            a.uri,
            inferMime({ mimeType: a.mimeType, fileName: a.fileName }),
            a.fileName || `img-${Date.now()}-${i}.jpg`,
          );
          if (url) {
            newUrls.push(url);
            // §provider-onboarding-photos 2026-05: append each successful
            // upload immediately so a mid-batch crash/cancel doesn't lose
            // finished work. Recompute from the captured base so we never
            // duplicate the running list across iterations.
            updateFormData({ gallery: [...baseGallery, ...newUrls] });
          } else {
            failed.push(a.fileName || ow("photos.imageN", { n: i + 1 }));
          }
          setGalleryProgress({ done: i + 1, total: validAssets.length });
        }
        if (newUrls.length === 0) {
          alertAfterSheetsHidden(
            ow("photos.uploadFailedTitle"),
            ow("photos.noneUploaded"),
          );
          return;
        }
        if (failed.length > 0) {
          alertAfterSheetsHidden(
            ow("photos.someUploadsFailedTitle"),
            ow("photos.someUploadsFailedBody", { count: validAssets.length, failed: failed.length, total: validAssets.length, names: failed.join("\n") }),
          );
        }
      }
    } finally {
      setUploading((p) => ({ ...p, [kind]: false }));
      setGalleryProgress(null);
    }
  };

  const removeGalleryAt = (idx: number) => {
    const cur = formData.gallery || [];
    updateFormData({ gallery: cur.filter((_, i) => i !== idx) });
  };

  const thumbUrl = formData.thumbnail_url;
  const avatarUrl = formData.avatar_url;
  const gallery = formData.gallery || [];

  const renderSlot = (
    kind: "thumb" | "avatar",
    title: string,
    subtitle: string,
    url: string | undefined
  ) => {
    const previewUrl = url || localPreview[kind];
    return (
    <View style={twStyle("rounded-[1.5rem] border border-slate-200 bg-white p-5 shadow-sm")}>
      <View style={twStyle("flex-row items-center gap-4")}>
        <View
          style={twStyle(
            `h-20 w-20 items-center justify-center overflow-hidden rounded-[1.25rem] ${previewUrl ? "" : "border-2 border-dashed border-slate-200 bg-slate-50"}`
          )}
        >
          {previewUrl ? (
            <Image source={{ uri: previewUrl }} style={{ width: 80, height: 80 }} resizeMode="cover" />
          ) : (
            <Ionicons name="image-outline" size={26} color="#94a3b8" />
          )}
          {previewUrl && uploading[kind] ? (
            <View
              style={twStyle(
                "absolute inset-0 items-center justify-center bg-black/30"
              )}
            >
              <ActivityIndicator color="#fff" size="small" />
            </View>
          ) : null}
        </View>
        <View style={twStyle("flex-1")}>
          <Text style={twStyle("text-[17px] font-semibold text-slate-900")}>{title}</Text>
          <Text style={twStyle("mt-1 text-[14px] text-slate-500")}>{subtitle}</Text>
          {url ? (
            <View style={twStyle("mt-2 flex-row items-center gap-1.5")}>
              <Ionicons name="checkmark-circle" size={16} color="#059669" />
<Text style={twStyle("text-[13px] font-medium text-emerald-700")}>{ow("photos.uploaded")}</Text>
            </View>
          ) : null}
        </View>
      </View>
      <View style={twStyle("mt-4 flex-row gap-3")}>
        <TouchableOpacity
          onPress={() => pick(kind)}
          disabled={uploading[kind]}
          style={twStyle(
            `flex-1 flex-row items-center justify-center gap-2 rounded-full py-3.5 transition-all duration-300 ${uploading[kind] ? "bg-slate-100" : "bg-primary shadow-sm"}`
          )}
          accessibilityRole="button"
          accessibilityLabel={url ? ow("photos.replaceA11y", { title }) : ow("photos.uploadA11y", { title })}
        >
          {uploading[kind] ? (
            <ActivityIndicator color="#64748b" size="small" />
          ) : (
            <>
              <Ionicons
                name={url ? "refresh-outline" : "cloud-upload-outline"}
                size={18}
                color="#fff"
              />
              <Text style={twStyle("text-[15px] font-semibold text-white")}>
{url ? ow("photos.replace") : ow("photos.choosePhoto")}
              </Text>
            </>
          )}
        </TouchableOpacity>
        {url ? (
          <TouchableOpacity
            onPress={() => {
              if (kind === "thumb") updateFormData({ thumbnail_url: undefined });
              else updateFormData({ avatar_url: undefined });
              setLocalPreview((p) => ({ ...p, [kind]: undefined }));
            }}
            style={twStyle(
              "items-center justify-center rounded-full border border-rose-100 bg-rose-50 px-5 transition-all duration-300"
            )}
            accessibilityRole="button"
            accessibilityLabel={ow("photos.removeA11y", { title })}
          >
            <Ionicons name="trash-outline" size={20} color="#e11d48" />
          </TouchableOpacity>
        ) : null}
      </View>
    </View>
    );
  };

  return (
    <View style={twStyle("gap-4")}>
      <View
        style={twStyle(
          "rounded-[1.5rem] border border-amber-100 bg-amber-50/80 px-5 py-4 shadow-sm"
        )}
      >
        <Text style={twStyle("text-[14px] leading-5 text-amber-900")}>
{ow("photos.requiredHint")}
        </Text>
      </View>
{renderSlot("thumb", ow("photos.mainPhoto"), ow("photos.mainPhotoSub"), thumbUrl)}
{renderSlot("avatar", ow("photos.profilePhoto"), ow("photos.profilePhotoSub"), avatarUrl)}

      <View
        style={twStyle("rounded-[1.5rem] border border-slate-200 bg-white p-5 gap-4 shadow-sm")}
      >
        <View style={twStyle("flex-row items-center justify-between")}>
          <View style={twStyle("flex-1 pe-2")}>
<Text style={twStyle("text-[17px] font-semibold text-slate-900")}>{ow("photos.gallery")}</Text>
            <Text style={twStyle("mt-1 text-[14px] text-slate-500")}>
              {galleryProgress
                ? ow("photos.uploadingProgress", { done: galleryProgress.done, total: galleryProgress.total })
                : gallery.length > 0
                  ? ow("photos.photosAdded", { count: gallery.length, limit: ONBOARDING_GALLERY_LIMIT })
                  : ow("photos.galleryEmpty", { limit: ONBOARDING_GALLERY_LIMIT })}
            </Text>
          </View>
          <TouchableOpacity
            onPress={() => pick("gallery")}
            disabled={uploading.gallery || gallery.length >= ONBOARDING_GALLERY_LIMIT}
            style={twStyle(
              `flex-row items-center gap-2 rounded-full px-4 py-3 transition-all duration-300 ${
                uploading.gallery || gallery.length >= ONBOARDING_GALLERY_LIMIT
                  ? "bg-slate-100"
                  : "bg-primary shadow-sm"
              }`
            )}
            accessibilityRole="button"
accessibilityLabel={ow("photos.addGalleryA11y")}
            accessibilityState={{
              disabled: uploading.gallery || gallery.length >= ONBOARDING_GALLERY_LIMIT,
            }}
          >
            {uploading.gallery ? (
              <ActivityIndicator color="#64748b" size="small" />
            ) : (
              <>
                <Ionicons
                  name="add"
                  size={18}
                  color={gallery.length >= ONBOARDING_GALLERY_LIMIT ? "#94a3b8" : "#fff"}
                />
                <Text
                  style={twStyle(
                    `text-[15px] font-semibold ${
                      gallery.length >= ONBOARDING_GALLERY_LIMIT ? "text-slate-400" : "text-white"
                    }`,
                  )}
                >
{gallery.length >= ONBOARDING_GALLERY_LIMIT ? ow("photos.full") : ow("photos.add")}
                </Text>
              </>
            )}
          </TouchableOpacity>
        </View>
        {gallery.length > 0 ? (
          <View style={twStyle("flex-row flex-wrap gap-3")}>
            {gallery.map((url, idx) => (
              <View key={`${url}-${idx}`} style={{ position: "relative", width: 80, height: 80 }}>
                <Image
                  source={{ uri: url }}
                  style={{ width: 80, height: 80, borderRadius: 16 }}
                  resizeMode="cover"
                />
                <TouchableOpacity
                  onPress={() => removeGalleryAt(idx)}
                  hitSlop={8}
                  style={{
                    position: "absolute",
                    top: -6,
                    right: -6,
                    width: 26,
                    height: 26,
                    borderRadius: 13,
                    backgroundColor: "#e11d48",
                    alignItems: "center",
                    justifyContent: "center",
                    borderWidth: 2,
                    borderColor: "#fff",
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={ow("photos.removeGalleryA11y", { n: idx + 1 })}
                >
                  <Ionicons name="close" size={14} color="#fff" />
                </TouchableOpacity>
              </View>
            ))}
          </View>
        ) : null}
      </View>
    </View>
  );
}

// ─── Step 9: Service zones ───────────────────────────────────────────────────

type ZoneRow = { id: string; name: string; zone_type: string; match_reason?: string };

function Step9Zones() {
  const ow = useOw();
  const { formData, updateFormData } = useOnboardingWizard();
  const [zones, setZones] = useState<ZoneRow[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const lat = formData.address?.latitude;
    const lng = formData.address?.longitude;
    if (lat == null || lng == null) {
      setLoading(false);
      return;
    }
    (async () => {
      setLoading(true);
      try {
        const res = await api.post<{ suggested_zones: ZoneRow[] }>(
          "/api/provider/onboarding/suggest-zones",
          {
            address: formData.address?.line1 || "",
            latitude: lat,
            longitude: lng,
            city: formData.address?.city || "",
            postal_code: formData.address?.postal_code || "",
            country: formData.address?.country || "",
          }
        );
        const list = res.data?.suggested_zones ?? [];
        setZones(list);
      } catch {
        setZones([]);
      } finally {
        setLoading(false);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    formData.address?.latitude,
    formData.address?.longitude,
    formData.address?.line1,
    formData.address?.city,
    formData.address?.postal_code,
    formData.address?.country,
    updateFormData,
  ]);

  if (loading) {
    return (
      <View style={twStyle("py-12 items-center gap-3")}>
        <ActivityIndicator color="#0f172a" size="large" />
<Text style={twStyle("text-[15px] font-medium text-slate-500")}>{ow("zones.finding")}</Text>
      </View>
    );
  }

  if (!zones.length) {
    return (
      <View
        style={twStyle(
          "rounded-[1.5rem] border border-slate-200 bg-slate-50 p-8 items-center gap-3 shadow-sm"
        )}
      >
        <View
          style={twStyle(
            "h-16 w-16 items-center justify-center rounded-full bg-white shadow-sm mb-2"
          )}
        >
          <Ionicons name="map-outline" size={32} color="#94a3b8" />
        </View>
<Text style={twStyle("text-[17px] font-semibold text-slate-700")}>
          {ow("zones.noneTitle")}
        </Text>
        <Text style={twStyle("text-center text-[14px] text-slate-500 max-w-[250px]")}>
{ow("zones.noneBody")}
        </Text>
      </View>
    );
  }

  const toggle = (id: string) => {
    const cur = formData.selected_zone_ids || [];
    if (cur.includes(id)) updateFormData({ selected_zone_ids: cur.filter((x) => x !== id) });
    else updateFormData({ selected_zone_ids: [...cur, id] });
  };

  const selectedIds = formData.selected_zone_ids || [];

  return (
    <View style={twStyle("gap-4")}>
      <View style={twStyle("flex-row items-center justify-between mb-2")}>
        <Text style={twStyle("text-[14px] font-medium text-slate-600")}>
{ow("zones.selectedCount", { selected: selectedIds.length, total: zones.length })}
        </Text>
        <TouchableOpacity
          onPress={() =>
            selectedIds.length === zones.length
              ? updateFormData({ selected_zone_ids: [] })
              : updateFormData({ selected_zone_ids: zones.map((z) => z.id) })
          }
          style={twStyle("rounded-full bg-slate-100 px-3 py-1.5")}
        >
          <Text style={twStyle("text-[13px] font-semibold text-slate-700")}>
{selectedIds.length === zones.length ? ow("zones.deselectAll") : ow("zones.selectAll")}
          </Text>
        </TouchableOpacity>
      </View>
      <FlatList<ZoneRow>
        {...verticalFlatListPerf}
        data={zones}
        keyExtractor={(z: ZoneRow) => z.id}
        scrollEnabled={false}
        contentContainerStyle={twStyle("gap-3")}
        renderItem={({ item }: { item: ZoneRow }) => {
          const on = selectedIds.includes(item.id);
          return (
            <TouchableOpacity
              onPress={() => toggle(item.id)}
              style={twStyle(
                `rounded-[1.5rem] border p-5 flex-row items-center gap-4 transition-all duration-300 ${on ? "border-primary bg-primary/10 shadow-sm" : "border-slate-200 bg-white"}`
              )}
            >
              <View
                style={twStyle(
                  `h-10 w-10 items-center justify-center rounded-full ${on ? "bg-primary" : "bg-slate-100"}`
                )}
              >
                <Ionicons name="location-outline" size={20} color={on ? "#fff" : "#64748b"} />
              </View>
              <View style={twStyle("flex-1")}>
                <Text
                  style={twStyle(
                    `text-[17px] font-semibold ${on ? "text-slate-900" : "text-slate-800"}`
                  )}
                >
                  {item.name}
                </Text>
                {item.match_reason ? (
                  <Text style={twStyle("mt-1 text-[13px] text-slate-500")}>
                    {item.match_reason}
                  </Text>
                ) : null}
              </View>
              {on ? (
                <Ionicons name="checkmark-circle" size={24} color={Colors.primary} />
              ) : (
                <View style={twStyle("h-6 w-6 rounded-full border-2 border-slate-200")} />
              )}
            </TouchableOpacity>
          );
        }}
      />
    </View>
  );
}

// ─── Step 10: Categories ─────────────────────────────────────────────────────

type Cat = { id: string; name: string; icon?: string };

function CategoryLogo({ uri, selected }: { uri: string | null; selected: boolean }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [uri]);
  if (!uri || failed) {
    return <Ionicons name="pricetag-outline" size={26} color={selected ? Colors.primary : "#64748b"} />;
  }
  return (
    <ExpoImage
      source={{ uri }}
      style={{ width: 46, height: 46 }}
      contentFit="contain"
      accessibilityIgnoresInvertColors
      onError={() => setFailed(true)}
    />
  );
}

function Step10Categories() {
  const ow = useOw();
  const { formData, updateFormData } = useOnboardingWizard();
  const [cats, setCats] = useState<Cat[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    (async () => {
      const res = await api.get<Cat[]>("/api/public/categories/global?all=true");
      setCats(Array.isArray(res.data) ? res.data : []);
      setLoading(false);
    })();
  }, []);

  // Keep a provider-owned menu category for each selected global category so the
  // provider can rename them and assign services in the next step. We only ADD
  // (never auto-remove) so manual edits / custom categories are preserved.
  useEffect(() => {
    const selectedIds = formData.global_category_ids || [];
    if (selectedIds.length === 0 || cats.length === 0) return;
    const existing = formData.provider_categories || [];
    const mappedGlobalIds = new Set(
      existing.map((c) => c.global_category_id).filter(Boolean) as string[],
    );
    const additions = selectedIds
      .filter((gid) => !mappedGlobalIds.has(gid))
      .map((gid) => {
        const g = cats.find((c) => c.id === gid);
        return g ? { name: g.name, global_category_id: gid } : null;
      })
      .filter((x): x is { name: string; global_category_id: string } => Boolean(x));
    if (additions.length > 0) {
      updateFormData({ provider_categories: [...existing, ...additions] });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [formData.global_category_ids, cats]);

  if (loading) {
    return (
      <View style={twStyle("py-12 items-center gap-3")}>
        <ActivityIndicator color="#0f172a" size="large" />
<Text style={twStyle("text-[15px] font-medium text-slate-500")}>{ow("categories.loading")}</Text>
      </View>
    );
  }

  const providerCategories = formData.provider_categories || [];

  const toggle = (id: string) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const cur = formData.global_category_ids || [];
    if (cur.includes(id)) updateFormData({ global_category_ids: cur.filter((x) => x !== id) });
    else updateFormData({ global_category_ids: [...cur, id] });
  };

  const renameCategory = (index: number, name: string) => {
    const next = providerCategories.map((c, i) => (i === index ? { ...c, name } : c));
    updateFormData({ provider_categories: next });
  };

  const removeCategory = (index: number) => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    updateFormData({ provider_categories: providerCategories.filter((_, i) => i !== index) });
  };

  const addCustomCategory = () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    updateFormData({ provider_categories: [...providerCategories, { name: "" }] });
  };

  const selectedCount = (formData.global_category_ids || []).length;
  const globalNameById = new Map(cats.map((c) => [c.id, c.name]));

  return (
    <View style={twStyle("gap-5")}>
      <View style={twStyle("flex-row items-center justify-between")}>
        <Text style={twStyle("text-[14px] text-slate-600")}>
{ow("categories.chooseHint")}
        </Text>
        {selectedCount > 0 ? (
          <View style={twStyle("rounded-full bg-primary px-3 py-1")}>
            <Text style={twStyle("text-[12px] font-bold text-white")}>{selectedCount}</Text>
          </View>
        ) : null}
      </View>
      <FlatList<Cat>
        {...verticalFlatListPerf}
        data={cats}
        keyExtractor={(c: Cat) => c.id}
        numColumns={2}
        columnWrapperStyle={twStyle("gap-3")}
        scrollEnabled={false}
        renderItem={({ item }: { item: Cat }) => {
          const on = (formData.global_category_ids || []).includes(item.id);
          const categoryIconOrigin = getBackendUrl().replace(/\/$/, "");
          const iconUri = resolveGlobalCategoryIconUri(item.icon, categoryIconOrigin);
          return (
            <TouchableOpacity
              onPress={() => toggle(item.id)}
              style={twStyle(
                `mb-3 flex-1 rounded-[1.5rem] border p-4 transition-all duration-300 ${on ? "border-primary bg-primary/10 shadow-sm" : "border-slate-200 bg-white shadow-sm"}`
              )}
              accessibilityRole="button"
              accessibilityLabel={item.name}
              accessibilityState={{ selected: on }}
            >
              {on ? (
                <View
                  style={twStyle(
                    "absolute right-3 top-3 h-5 w-5 items-center justify-center rounded-full bg-primary"
                  )}
                >
                  <Ionicons name="checkmark" size={13} color="#ffffff" />
                </View>
              ) : null}
              <View
                style={twStyle(
                  `mb-3 h-16 w-16 items-center justify-center rounded-2xl border ${on ? "border-primary bg-white" : "border-slate-100 bg-slate-50"}`
                )}
              >
                <CategoryLogo uri={iconUri} selected={on} />
              </View>
              <Text
                style={twStyle(
                  `text-[15px] font-semibold leading-snug ${on ? "text-slate-900" : "text-slate-800"}`
                )}
                numberOfLines={2}
              >
                {item.name}
              </Text>
              {on ? (
                <View style={twStyle("mt-2 flex-row items-center gap-1.5")}>
                  <Ionicons name="checkmark-circle" size={14} color={Colors.primary} />
<Text style={twStyle("text-[12px] font-semibold text-primary")}>{ow("categories.selected")}</Text>
                </View>
              ) : null}
            </TouchableOpacity>
          );
        }}
      />

      {/* ── Your menu categories ───────────────────────────────────────────── */}
      {selectedCount > 0 ? (
        <View style={twStyle("gap-3 rounded-[1.5rem] border border-slate-200 bg-white p-5 shadow-sm")}>
          <View>
<Text style={twStyle("text-[16px] font-semibold text-slate-900")}>{ow("categories.menuTitle")}</Text>
            <Text style={twStyle("mt-1 text-[13px] leading-relaxed text-slate-500")}>
{ow("categories.menuHint")}
            </Text>
          </View>

          {providerCategories.map((cat, index) => (
            <View key={`pcat-${index}`} style={twStyle("flex-row items-center gap-2")}>
              <View style={twStyle("flex-1")}>
                <FocusAwareTextInput
                  value={cat.name}
                  onChangeText={(t) => renameCategory(index, t)}
placeholder={ow("categories.categoryNamePlaceholder")}
                  placeholderTextColor="#9ca3af"
                  style={twStyle(
                    "rounded-xl border border-slate-200 bg-slate-50 px-4 py-3 text-[15px] text-slate-900 min-h-[48px]",
                  )}
                  accessibilityLabel={ow("categories.menuCategoryNameA11y", { n: index + 1 })}
                  returnKeyType="next"
                />
                {cat.global_category_id ? (
                  <Text style={twStyle("mt-1 text-[11px] text-slate-400")}>
{ow("categories.listedUnder", { name: globalNameById.get(cat.global_category_id) || ow("categories.marketplace") })}
                  </Text>
                ) : null}
              </View>
              <TouchableOpacity
                onPress={() => removeCategory(index)}
                style={twStyle("h-10 w-10 items-center justify-center rounded-full bg-rose-50")}
                accessibilityRole="button"
accessibilityLabel={ow("categories.removeA11y")}
              >
                <Ionicons name="trash-outline" size={18} color="#e11d48" />
              </TouchableOpacity>
            </View>
          ))}

          <TouchableOpacity
            onPress={addCustomCategory}
            style={twStyle(
              "flex-row items-center justify-center gap-2 rounded-xl border border-dashed border-primary/40 py-3",
            )}
            accessibilityRole="button"
accessibilityLabel={ow("categories.addCustomA11y")}
          >
            <Ionicons name="add-circle-outline" size={20} color={Colors.primary} />
<Text style={twStyle("text-[14px] font-semibold text-primary")}>{ow("categories.addCustom")}</Text>
          </TouchableOpacity>
        </View>
      ) : null}
    </View>
  );
}

// ─── Step 11: Services ───────────────────────────────────────────────────────

const ONBOARDING_FALLBACK_REF_DATA = {
  availability: FALLBACK_AVAILABILITY_OPTIONS,
  tax_rate: FALLBACK_TAX_RATE_OPTIONS,
  duration: FALLBACK_DURATION_OPTIONS,
  price_type: FALLBACK_PRICE_TYPE_OPTIONS,
  extra_time: FALLBACK_EXTRA_TIME_OPTIONS,
};

const ONBOARDING_REF_DATA_ENDPOINT =
  "/api/provider/reference-data?type=availability,tax_rate,duration,price_type,extra_time";

function categoryNameFromForm(form: ServiceFormState, categories: { id: string; name: string }[]) {
  const match = categories.find((c) => c.id === form.categoryId);
  return match?.name ?? form.categoryId;
}

function Step11Services() {
  const ow = useOw();
  const { formData, updateFormData } = useOnboardingWizard();
  const onboardingScroll = useOnboardingScroll();
  const { show: showBanner } = useInAppBanner();
  const tenantCurrency = getTenantDefaultCurrency();
  const services = formData.services || [];
  const serviceNameRef = useRef<TextInput>(null);
  useAutoFocus(serviceNameRef, true, { resetScrollFirst: true });

  // Pull the tenant-configured reference data (durations, extra time, etc.) so
  // the onboarding service form offers the same options as the main catalogue
  // editor. Falls back to a rich static list if the request fails/offline.
  const { data: refDataRaw } = useApi<Record<string, RefDataOption[]> | unknown>(
    ONBOARDING_REF_DATA_ENDPOINT,
  );
  const refData = useMemo(() => {
    const ref =
      refDataRaw && typeof refDataRaw === "object" && !Array.isArray(refDataRaw)
        ? (refDataRaw as Record<string, RefDataOption[]>)
        : {};
    return {
      availability: ref.availability?.length
        ? ref.availability
        : ONBOARDING_FALLBACK_REF_DATA.availability,
      tax_rate: ref.tax_rate?.length ? ref.tax_rate : ONBOARDING_FALLBACK_REF_DATA.tax_rate,
      duration: ref.duration?.length ? ref.duration : ONBOARDING_FALLBACK_REF_DATA.duration,
      price_type: ref.price_type?.length
        ? ref.price_type
        : ONBOARDING_FALLBACK_REF_DATA.price_type,
      extra_time: ref.extra_time?.length
        ? ref.extra_time
        : ONBOARDING_FALLBACK_REF_DATA.extra_time,
    };
  }, [refDataRaw]);

  const selectedCategoryIds = useMemo(
    () => formData.global_category_ids || [],
    [formData.global_category_ids],
  );
  const providerCategories = useMemo(
    () => formData.provider_categories || [],
    [formData.provider_categories],
  );

  const wizardCategories = useMemo(
    () =>
      providerCategories
        .filter((c) => c.name.trim().length > 0)
        .map((c) => ({ id: c.name.trim(), name: c.name.trim() })),
    [providerCategories],
  );

  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [form, setForm] = useState<ServiceFormState>(() =>
    defaultOnboardingFormState(formData.business_type ?? "salon"),
  );
  const [formError, setFormError] = useState<string | null>(null);
  const [serviceSuccessMessage, setServiceSuccessMessage] = useState<string | null>(null);
  const [addonName, setAddonName] = useState("");
  const [addonPrice, setAddonPrice] = useState("");
  const [addonDuration, setAddonDuration] = useState("");
  const [addonDescription, setAddonDescription] = useState("");
  const [draftAddons, setDraftAddons] = useState<OnboardingServiceAddon[]>([]);
  const addonNameRef = useRef<TextInput>(null);
  const addonPriceRef = useRef<TextInput>(null);
  const addonDurationRef = useRef<TextInput>(null);
  const addonDescriptionRef = useRef<TextInput>(null);

  const resetForm = useCallback(() => {
    setForm(defaultOnboardingFormState(formData.business_type ?? "salon"));
    setFormError(null);
    setEditingIndex(null);
    setDraftAddons([]);
    setAddonName("");
    setAddonPrice("");
    setAddonDuration("");
    setAddonDescription("");
  }, [formData.business_type]);

  useEffect(() => {
    if (editingIndex !== null) return;
    const names = wizardCategories.map((c) => c.name);
    if (form.categoryId && names.includes(form.categoryId)) return;
    if (names.length > 0) {
      setForm((prev) => ({ ...prev, categoryId: names[0] }));
    }
  }, [wizardCategories, form.categoryId, editingIndex]);

  const handleCreateCategory = useCallback(
    async (name: string) => {
      const trimmed = name.trim();
      if (!trimmed) return null;
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      if (!providerCategories.some((c) => c.name.trim().toLowerCase() === trimmed.toLowerCase())) {
        updateFormData({ provider_categories: [...providerCategories, { name: trimmed }] });
      }
      return { value: trimmed, label: trimmed };
    },
    [providerCategories, updateFormData],
  );

  const startEdit = (index: number) => {
    const service = services[index];
    if (!service) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setEditingIndex(index);
    setForm(
      onboardingServiceToFormState(
        service,
        service.provider_category_name?.trim() || wizardCategories[0]?.id || "",
      ),
    );
    setFormError(null);
    setServiceSuccessMessage(null);
    setDraftAddons(
      (formData.service_addons || []).filter((a) => a.parent_service_index === index),
    );
    requestAnimationFrame(() => {
      onboardingScroll?.scrollToFocusedInput(serviceNameRef, { offset: 120 });
      serviceNameRef.current?.focus();
    });
  };

  const addAddon = () => {
    const parsedAddonPrice = parseFloat(addonPrice);
    const parsedAddonDuration = addonDuration ? parseInt(addonDuration, 10) : undefined;
    if (!addonName.trim()) {
      alertAfterSheetsHidden(ow("services.addonTitle"), ow("services.enterAddonName"));
      return;
    }
    if (Number.isNaN(parsedAddonPrice) || parsedAddonPrice < 0) {
      alertAfterSheetsHidden(ow("services.addonTitle"), ow("services.enterAddonPrice"));
      return;
    }
    const parentIndex = editingIndex ?? services.length;
    setDraftAddons((prev) => [
      ...prev,
      {
        parent_service_index: parentIndex,
        name: addonName.trim(),
        description: addonDescription.trim() || undefined,
        price: parsedAddonPrice,
        currency: tenantCurrency,
        duration_minutes:
          parsedAddonDuration && parsedAddonDuration > 0 ? parsedAddonDuration : undefined,
      },
    ]);
    setAddonName("");
    setAddonPrice("");
    setAddonDuration("");
    setAddonDescription("");
  };

  const saveService = () => {
    if (!providerCategories.some((c) => c.name.trim().length > 0)) {
      alertAfterSheetsHidden(ow("services.serviceTitle"), ow("services.addCategoryFirst"));
      return;
    }

    const categoryName = categoryNameFromForm(form, wizardCategories);
    const chosenProviderCategory = providerCategories.find(
      (c) => c.name.trim() === categoryName.trim(),
    );
    const derivedGlobalCategoryId =
      chosenProviderCategory?.global_category_id || selectedCategoryIds[0] || undefined;

    const { service, error } = formStateToOnboardingService({
      form: { ...form, serviceType: "basic" },
      categoryName,
      globalCategoryId: derivedGlobalCategoryId,
      currency: tenantCurrency,
      businessType: formData.business_type ?? "salon",
    });

    if (error || !service) {
      setFormError(error ?? ow("services.couldNotSave"));
      return;
    }

    const nextServices = [...services];
    const targetIndex = editingIndex ?? services.length;
    if (editingIndex != null) {
      nextServices[editingIndex] = service;
    } else {
      nextServices.push(service);
    }

    const withoutTargetAddons = (formData.service_addons || []).filter(
      (a) => a.parent_service_index !== targetIndex,
    );
    const nextAddons = [
      ...withoutTargetAddons,
      ...draftAddons.map((a) => ({ ...a, parent_service_index: targetIndex })),
    ];

    updateFormData({ services: nextServices, service_addons: nextAddons });
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    const successMessage = editingIndex != null ? ow("services.updated") : ow("services.added");
    resetForm();
    setServiceSuccessMessage(successMessage);
    showBanner({ title: successMessage, tone: "success" });
  };

  const remove = (i: number) => {
    const next = [...services];
    next.splice(i, 1);
    const nextAddons = (formData.service_addons || [])
      .filter((a) => a.parent_service_index !== i)
      .map((a) =>
        a.parent_service_index > i
          ? { ...a, parent_service_index: a.parent_service_index - 1 }
          : a,
      );
    updateFormData({ services: next, service_addons: nextAddons });
    if (editingIndex === i) resetForm();
  };

  const isEditing = editingIndex !== null;

  return (
    <View style={twStyle("gap-4")}>
      <View
        style={twStyle(
          "rounded-[1.5rem] border border-sky-200 bg-sky-50 p-5 flex-row gap-3 shadow-sm",
        )}
      >
        <Ionicons
          name="information-circle-outline"
          size={20}
          color="#0284c7"
          style={{ marginTop: 2 }}
        />
        <View style={twStyle("flex-1")}>
<Text style={twStyle("text-[15px] font-semibold text-sky-900")}>
            {ow("services.skipTitle")}
          </Text>
          <Text style={twStyle("mt-1 text-[14px] leading-relaxed text-sky-800")}>
{ow("services.skipBody")}
          </Text>
        </View>
      </View>

      {services.map((s, i) => (
        <View
          key={`${s.title}-${i}`}
          style={twStyle(
            "rounded-[1.5rem] border border-slate-200 bg-white p-5 flex-row items-center gap-4 shadow-sm",
          )}
        >
          <View style={twStyle("h-12 w-12 items-center justify-center rounded-full bg-emerald-50")}>
            <Ionicons name="cut-outline" size={20} color="#059669" />
          </View>
          <View style={twStyle("flex-1 pe-2")}>
            <Text style={twStyle("text-[17px] font-semibold text-slate-900")}>{s.title}</Text>
            <Text style={twStyle("mt-1 text-[13px] font-medium text-slate-500")}>
{s.provider_category_name?.trim() || ow("services.noCategory")}
            </Text>
            <Text style={twStyle("mt-0.5 text-[13px] text-slate-400")}>
{ow("services.meta", { minutes: s.duration_minutes, currency: s.currency || tenantCurrency, price: s.price })}
              {s.supports_at_salon ? ow("services.salonSuffix") : ""}
              {s.supports_at_home ? ow("services.homeSuffix") : ""}
              {(s.pricing_options?.length ?? 0) > 1
                ? ow("services.bookingOptionCount", { count: s.pricing_options!.length })
                : ""}
              {(() => {
                const addonCount = (formData.service_addons || []).filter(
                  (a) => a.parent_service_index === i,
                ).length;
                return addonCount
                  ? ow("services.addonCount", { count: addonCount })
                  : "";
              })()}
            </Text>
          </View>
          <TouchableOpacity
            onPress={() => startEdit(i)}
            style={twStyle("h-10 w-10 items-center justify-center rounded-full bg-slate-100")}
            accessibilityRole="button"
            accessibilityLabel={ow("services.editA11y", { title: s.title })}
          >
            <Ionicons name="pencil-outline" size={18} color="#64748b" />
          </TouchableOpacity>
          <TouchableOpacity
            onPress={() => remove(i)}
            style={twStyle("h-10 w-10 items-center justify-center rounded-full bg-rose-50")}
            accessibilityRole="button"
            accessibilityLabel={ow("services.removeA11y", { title: s.title })}
          >
            <Ionicons name="trash-outline" size={18} color="#e11d48" />
          </TouchableOpacity>
        </View>
      ))}

      <View
        style={twStyle("rounded-[1.5rem] border border-slate-200 bg-white p-5 gap-4 shadow-sm")}
      >
        <Text style={twStyle("text-[17px] font-semibold text-slate-900")}>
{isEditing ? ow("services.editService") : ow("services.addAService")}
        </Text>

        {!providerCategories.some((c) => c.name.trim().length > 0) ? (
          <View
            style={twStyle(
              "flex-row gap-3 rounded-[1.5rem] border border-amber-200 bg-amber-50 p-4",
            )}
          >
            <Ionicons name="alert-circle-outline" size={20} color="#92400e" />
            <Text style={twStyle("flex-1 text-[14px] text-amber-900 leading-relaxed")}>
{ow("services.addCategoryFirst")}
            </Text>
          </View>
        ) : (
          <ServiceFormFields
            mode="onboarding"
            value={form}
            onChange={setForm}
            categories={wizardCategories}
            refData={refData}
            businessType={formData.business_type}
            showServiceType={false}
            showTeam={false}
            showResources={false}
            showAdvancedPricing={false}
            showActiveToggle={false}
            onCreateCategory={handleCreateCategory}
            onClearValidationError={() => setFormError(null)}
            nameInputRef={serviceNameRef}
            onNameFocus={() =>
              onboardingScroll?.scrollToFocusedInput(serviceNameRef, { offset: 120 })
            }
            onFieldFocus={(ref) => onboardingScroll?.scrollToFocusedInput(ref)}
          />
        )}

        <View style={twStyle("rounded-[1.5rem] border border-slate-200 bg-slate-50 p-4 gap-3")}>
<Text style={twStyle("text-[15px] font-semibold text-slate-900")}>{ow("services.addonsOptional")}</Text>
          {draftAddons.map((addon, idx) => (
            <View
              key={`${addon.name}-${idx}`}
              style={twStyle(
                "flex-row items-center justify-between rounded-[1rem] bg-white px-4 py-3 border border-slate-100",
              )}
            >
              <View style={twStyle("flex-1 pe-3")}>
                <Text style={twStyle("text-[15px] font-medium text-slate-900")}>{addon.name}</Text>
                <Text style={twStyle("mt-0.5 text-[13px] text-slate-500")}>
                  {addon.currency || tenantCurrency} {addon.price}
{addon.duration_minutes ? ow("services.addonMinutes", { minutes: addon.duration_minutes }) : ""}
                </Text>
              </View>
              <TouchableOpacity
                onPress={() => setDraftAddons((prev) => prev.filter((_, i) => i !== idx))}
              >
                <Ionicons name="close-circle" size={22} color="#e11d48" />
              </TouchableOpacity>
            </View>
          ))}
          <FocusAwareTextInput
            ref={addonNameRef}
            value={addonName}
            onChangeText={setAddonName}
placeholder={ow("services.addonNamePlaceholder")}
            style={twStyle(inputCls)}
            placeholderTextColor="#94a3b8"
accessibilityLabel={ow("services.addonNamePlaceholder")}
            returnKeyType="next"
            blurOnSubmit={false}
            onSubmitEditing={() => addonPriceRef.current?.focus()}
          />
          <View style={twStyle("flex-row gap-3")}>
            <FocusAwareTextInput
              ref={addonPriceRef}
              value={addonPrice}
              onChangeText={setAddonPrice}
              placeholder={ow("services.pricePlaceholder", { currency: tenantCurrency })}
              keyboardType="decimal-pad"
              style={twStyle(`${inputCls} flex-1`)}
              placeholderTextColor="#94a3b8"
accessibilityLabel={ow("services.addonPriceA11y")}
              inputAccessoryViewID={KEYBOARD_ACCESSORY.addonPrice}
            />
            <FocusAwareTextInput
              ref={addonDurationRef}
              value={addonDuration}
              onChangeText={setAddonDuration}
placeholder={ow("services.extraMinPlaceholder")}
              keyboardType="number-pad"
              style={twStyle(`${inputCls} w-24`)}
              placeholderTextColor="#94a3b8"
accessibilityLabel={ow("services.addonMinutesA11y")}
              inputAccessoryViewID={KEYBOARD_ACCESSORY.addonDuration}
            />
          </View>
          <KeyboardDoneAccessory
            nativeID={KEYBOARD_ACCESSORY.addonPrice}
            onNext={() => addonDurationRef.current?.focus()}
          />
          <KeyboardDoneAccessory
            nativeID={KEYBOARD_ACCESSORY.addonDuration}
            onNext={() => addonDescriptionRef.current?.focus()}
          />
          <FocusAwareTextInput
            ref={addonDescriptionRef}
            value={addonDescription}
            onChangeText={setAddonDescription}
placeholder={ow("services.addonDescriptionPlaceholder")}
            style={twStyle(inputCls)}
            placeholderTextColor="#94a3b8"
accessibilityLabel={ow("services.addonDescriptionA11y")}
            returnKeyType="done"
          />
          <TouchableOpacity
            onPress={addAddon}
            style={twStyle(
              "flex-row items-center justify-center gap-2 rounded-[1.5rem] border-2 border-primary bg-white py-3.5",
            )}
          >
            <Ionicons name="add" size={18} color={Colors.primary} />
<Text style={twStyle("text-[15px] font-semibold text-primary")}>{ow("services.addAddon")}</Text>
          </TouchableOpacity>
        </View>

        {formError ? (
          <View
            style={twStyle(
              "rounded-xl border border-red-200 bg-red-50 px-4 py-3 flex-row items-start gap-2",
            )}
          >
            <Ionicons name="alert-circle-outline" size={18} color="#dc2626" style={{ marginTop: 1 }} />
            <Text style={twStyle("text-sm font-medium text-red-700 flex-1")}>{formError}</Text>
          </View>
        ) : null}
      </View>

      {serviceSuccessMessage ? (
        <View
          style={twStyle(
            "rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 flex-row items-center gap-2",
          )}
        >
          <Ionicons name="checkmark-circle" size={18} color="#059669" />
          <Text style={twStyle("text-sm font-semibold text-emerald-800 flex-1")}>
            {serviceSuccessMessage}
          </Text>
        </View>
      ) : null}

      <TouchableOpacity
        onPress={saveService}
        style={twStyle(
          "flex-row items-center justify-center gap-2 rounded-full bg-primary py-4 shadow-sm",
        )}
      >
        <Ionicons name={isEditing ? "checkmark-circle-outline" : "add-circle-outline"} size={22} color="#fff" />
        <Text style={twStyle("text-[16px] font-semibold text-white")}>
{isEditing ? ow("services.saveService") : ow("services.addService")}
        </Text>
      </TouchableOpacity>

      {isEditing ? (
        <TouchableOpacity
          onPress={resetForm}
          style={twStyle("items-center py-2")}
          accessibilityRole="button"
accessibilityLabel={ow("services.cancelEditingA11y")}
        >
<Text style={twStyle("text-[15px] font-medium text-slate-500")}>{ow("services.cancelEdit")}</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

// ─── Step 12: Hours ──────────────────────────────────────────────────────────

const DAYS = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
] as const;
const DAY_SHORT = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

type HoursPickerState = {
  day: string;
  field: "open" | "close";
  time: string;
};

function minutesFromTime(time: string): number {
  const [h, m] = time.split(":");
  return Number(h ?? 0) * 60 + Number(m ?? 0);
}

function Step12Hours() {
  const ow = useOw();
  const { formData, updateFormData } = useOnboardingWizard();
  const oh = formData.operating_hours || {};
  const isFreelancer = formData.business_type === "mobile" || formData.team_size === "freelancer";

  // §provider-onboarding-hours 2026-05: single picker state record so we
  // never read stale `pickerDay/showPicker` after Android dismisses the
  // native dialog and resets them in the same JS tick.
  const [picker, setPicker] = useState<HoursPickerState | null>(null);
  const hoursPickerRestoreRef = useRef<HoursPickerState | null>(null);
  useTrackedRestorableOverlay(
    "onboarding-hours-picker",
    !!picker,
    () => {
      hoursPickerRestoreRef.current = picker;
      setPicker(null);
    },
    () => {
      if (hoursPickerRestoreRef.current) setPicker(hoursPickerRestoreRef.current);
    },
  );

  useEffect(() => {
    if (
      isFreelancer &&
      (!formData.operating_hours || Object.keys(formData.operating_hours).length === 0)
    ) {
      updateFormData({
        operating_hours: {
          monday: { open: "08:00", close: "20:00", closed: false },
          tuesday: { open: "08:00", close: "20:00", closed: false },
          wednesday: { open: "08:00", close: "20:00", closed: false },
          thursday: { open: "08:00", close: "20:00", closed: false },
          friday: { open: "08:00", close: "20:00", closed: false },
          saturday: { open: "09:00", close: "18:00", closed: false },
          sunday: { open: "10:00", close: "16:00", closed: false },
        },
      });
    }
  }, [isFreelancer, formData.operating_hours, updateFormData]);

  const setDay = (
    day: string,
    patch: Partial<{ open: string; close: string; closed: boolean }>
  ) => {
    const cur = oh[day] || { open: "09:00", close: "18:00", closed: false };
    updateFormData({ operating_hours: { ...oh, [day]: { ...cur, ...patch } } });
  };

  const toggleDay = (day: string) => {
    Haptics.selectionAsync();
    const cur = oh[day] || { open: "09:00", close: "18:00", closed: false };
    setDay(day, { closed: !cur.closed });
  };

  const openPicker = (day: string, field: "open" | "close") => {
    const cur = oh[day] || { open: "09:00", close: "18:00", closed: false };
    const fallback = field === "open" ? "09:00" : "18:00";
    const time = (field === "open" ? cur.open : cur.close) || fallback;
    Haptics.selectionAsync();
    setPicker({ day, field, time });
  };

  const handleTimeChange = (
    event: { type?: string } | unknown,
    d?: Date,
  ) => {
    const current = picker;
    const eventType = (event as { type?: string } | undefined)?.type;
    // The iOS wheel fires onChange continuously inside a Modal with its own Done
    // button. Android reports one result and AppDateTimePicker closes it.
    if (eventType === "dismissed") {
      setPicker(null);
      return;
    }
    if (!d || !current) return;

    const timeStr = `${String(d.getHours()).padStart(2, "0")}:${String(
      d.getMinutes(),
    ).padStart(2, "0")}`;

    // Keep picker preview time in sync with the spinner scroll position.
    setPicker((prev) => (prev ? { ...prev, time: timeStr } : prev));

    // §provider-onboarding-hours 2026-05: prevent inverted ranges so providers
    // don't end up with a saved "open after close" schedule that silently
    // breaks bookings later.
    const cur = oh[current.day] || { open: "09:00", close: "18:00", closed: false };
    if (current.field === "open") {
      const closeMins = minutesFromTime(cur.close || "18:00");
      const newMins = minutesFromTime(timeStr);
      if (newMins >= closeMins) {
        alertAfterSheetsHidden(
          ow("hours.openingTooLateTitle"),
          ow("hours.openingTooLateBody"),
        );
        return;
      }
      setDay(current.day, { open: timeStr });
    } else {
      const openMins = minutesFromTime(cur.open || "09:00");
      const newMins = minutesFromTime(timeStr);
      if (newMins <= openMins) {
        alertAfterSheetsHidden(
          ow("hours.closingTooEarlyTitle"),
          ow("hours.closingTooEarlyBody"),
        );
        return;
      }
      setDay(current.day, { close: timeStr });
    }
  };

  const copyToAll = (sourceDay: string) => {
    const src = oh[sourceDay] || { open: "09:00", close: "18:00", closed: false };
    const newHours: typeof oh = {};
    for (const day of DAYS) newHours[day] = { ...src };
    updateFormData({ operating_hours: newHours });
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
  };

  return (
    <View style={twStyle("gap-3")}>
      <View
        style={twStyle(
          `rounded-2xl border p-4 flex-row gap-2 ${isFreelancer ? "border-emerald-200 bg-emerald-50" : "border-indigo-100 bg-indigo-50"}`
        )}
      >
        <Ionicons
          name="information-circle"
          size={18}
          color={isFreelancer ? "#047857" : "#4338ca"}
          style={{ marginTop: 1 }}
        />
        <Text
          style={twStyle(
            `flex-1 text-sm leading-5 ${isFreelancer ? "text-emerald-900" : "text-indigo-900"}`
          )}
        >
          {isFreelancer
            ? ow("hours.freelancerHint")
            : ow("hours.teamHint")}
        </Text>
      </View>

      {/* Quick summary chips — tappable to toggle open/closed for fast setup */}
      <View style={twStyle("flex-row flex-wrap gap-1.5 mb-2")}>
        {DAYS.map((day, i) => {
          const h = oh[day];
          const open = !!(h && !h.closed);
          return (
            <TouchableOpacity
              key={day}
              onPress={() => toggleDay(day)}
              accessibilityRole="button"
              accessibilityLabel={ow("hours.toggleA11y", { day: ow(`hours.days.${day}`), state: open ? ow("hours.closed") : ow("hours.open") })}
              accessibilityState={{ selected: open }}
              activeOpacity={0.7}
              style={twStyle(
                `rounded-full px-3 py-1.5 ${open ? "bg-primary shadow-sm" : "bg-slate-100"}`,
              )}
            >
              <Text
                style={twStyle(
                  `text-[13px] font-semibold ${open ? "text-white" : "text-slate-500"}`,
                )}
              >
{ow(`hours.daysShort.${day}`)}
              </Text>
            </TouchableOpacity>
          );
        })}
      </View>

      {DAYS.map((day) => {
        const h = oh[day] || { open: "09:00", close: "18:00", closed: false };
        return (
          <View
            key={day}
            style={twStyle("rounded-[1.5rem] border border-slate-200 bg-white p-5 shadow-sm")}
          >
            <View style={twStyle("flex-row items-center justify-between")}>
              <TouchableOpacity
                onPress={() => toggleDay(day)}
                accessibilityRole="button"
                accessibilityLabel={ow("hours.toggleA11y", { day: ow(`hours.days.${day}`), state: h.closed ? ow("hours.open") : ow("hours.closed") })}
                accessibilityState={{ selected: !h.closed }}
                activeOpacity={0.7}
                style={twStyle("flex-1 pe-3")}
              >
<Text style={twStyle("text-[17px] font-semibold text-slate-900")}>
                  {ow(`hours.days.${day}`)}
                </Text>
                <Text
                  style={twStyle(
                    `mt-1 text-[12px] font-medium ${h.closed ? "text-slate-400" : "text-emerald-600"}`,
                  )}
                >
{h.closed ? ow("hours.tapToOpen") : ow("hours.tapToClose")}
                </Text>
              </TouchableOpacity>
              <View style={twStyle("flex-row items-center gap-3")}>
                {!h.closed ? (
                  <TouchableOpacity
                    onPress={() => copyToAll(day)}
                    style={twStyle("px-2 py-1")}
                    accessibilityRole="button"
                    accessibilityLabel={ow("hours.copyAllA11y", { day: ow(`hours.days.${day}`) })}
                  >
                    <Text style={twStyle("text-[13px] font-semibold text-slate-500")}>
{ow("hours.copyAll")}
                    </Text>
                  </TouchableOpacity>
                ) : null}
                <Text
                  style={twStyle(
                    `text-[14px] font-medium ${h.closed ? "text-slate-400" : "text-slate-700"}`
                  )}
                >
{h.closed ? ow("hours.closedLabel") : ow("hours.openLabel")}
                </Text>
                <Switch
                  value={!h.closed}
                  onValueChange={(v) => setDay(day, { closed: !v })}
                  trackColor={{ false: "#cbd5e1", true: Colors.primary }}
                  accessibilityLabel={ow("hours.openSwitchA11y", { day: ow(`hours.days.${day}`) })}
                />
              </View>
            </View>
            {!h.closed ? (
              <View style={twStyle("mt-4 flex-row gap-3")}>
                <TouchableOpacity
                  onPress={() => openPicker(day, "open")}
                  style={twStyle(
                    "flex-1 flex-row items-center justify-center gap-2 rounded-[1rem] border border-slate-200 bg-slate-50 py-3"
                  )}
                  accessibilityRole="button"
                  accessibilityLabel={ow("hours.setOpenA11y", { day: ow(`hours.days.${day}`), time: h.open || "09:00" })}
                >
                  <Ionicons name="time-outline" size={18} color="#64748b" />
                  <Text style={twStyle("text-[16px] font-semibold text-slate-900")}>
                    {h.open || "09:00"}
                  </Text>
                </TouchableOpacity>
                <View style={twStyle("items-center justify-center")}>
<Text style={twStyle("text-[15px] font-medium text-slate-400")}>{ow("hours.to")}</Text>
                </View>
                <TouchableOpacity
                  onPress={() => openPicker(day, "close")}
                  style={twStyle(
                    "flex-1 flex-row items-center justify-center gap-2 rounded-[1rem] border border-slate-200 bg-slate-50 py-3"
                  )}
                  accessibilityRole="button"
                  accessibilityLabel={ow("hours.setCloseA11y", { day: ow(`hours.days.${day}`), time: h.close || "18:00" })}
                >
                  <Ionicons name="time-outline" size={18} color="#64748b" />
                  <Text style={twStyle("text-[16px] font-semibold text-slate-900")}>
                    {h.close || "18:00"}
                  </Text>
                </TouchableOpacity>
              </View>
            ) : null}
          </View>
        );
      })}

      {picker && Platform.OS !== "ios" ? (
        <AppDateTimePicker
          value={new Date(`2000-01-01T${picker.time}:00`)}
          mode="time"
          is24Hour={false}
          onClose={() => setPicker(null)}
          onChange={handleTimeChange}
        />
      ) : null}

      <Modal
        visible={!!picker && Platform.OS === "ios"}
        transparent
        animationType="slide"
        onRequestClose={() => setPicker(null)}
      >
        <Pressable
          style={{ flex: 1, backgroundColor: "rgba(0,0,0,0.4)" }}
          onPress={() => setPicker(null)}
        >
          <View
            onStartShouldSetResponder={() => true}
            style={twStyle(
              "absolute bottom-0 left-0 right-0 rounded-t-3xl bg-white px-5 pb-10 pt-5"
            )}
          >
            <View style={twStyle("mb-1 flex-row items-center justify-between")}>
              <Text style={twStyle("text-[17px] font-semibold capitalize text-slate-900")}>
{picker?.field === "open" ? ow("hours.openingTime") : ow("hours.closingTime")}
                {picker?.day ? ` — ${ow(`hours.days.${picker.day}`)}` : ""}
              </Text>
              <TouchableOpacity
                onPress={() => setPicker(null)}
                accessibilityRole="button"
accessibilityLabel={ow("hours.donePickingA11y")}
                style={twStyle("px-2 py-1")}
              >
<Text style={twStyle("text-[16px] font-semibold text-primary")}>{ow("hours.done")}</Text>
              </TouchableOpacity>
            </View>
            <AppDateTimePicker
              value={new Date(`2000-01-01T${picker?.time ?? "09:00"}:00`)}
              mode="time"
              is24Hour={false}
              onClose={() => setPicker(null)}
              onChange={handleTimeChange}
            />
          </View>
        </Pressable>
      </Modal>
    </View>
  );
}

// ─── Step 13: Review ─────────────────────────────────────────────────────────

type ReviewRowProps = {
  icon: ComponentProps<typeof Ionicons>["name"];
  iconBg: string;
  iconColor: string;
  label: string;
  value: string;
  ok?: boolean;
  onPress?: () => void;
};

function ReviewRow({ icon, iconBg, iconColor, label, value, ok, onPress }: ReviewRowProps) {
  const ow = useOw();
  const content = (
    <>
      <View
        style={[
          twStyle("h-11 w-11 items-center justify-center rounded-full"),
          { backgroundColor: iconBg },
        ]}
      >
        <Ionicons name={icon} size={20} color={iconColor} />
      </View>
      <View style={twStyle("flex-1 min-w-0")}>
        <Text
          style={twStyle(
            "text-[12px] font-semibold uppercase tracking-wider text-slate-500 mb-0.5"
          )}
        >
          {label}
        </Text>
        <Text style={twStyle("text-[15px] font-medium text-slate-900")} numberOfLines={2}>
          {value}
        </Text>
      </View>
      {ok !== undefined ? (
        <Ionicons
          name={ok ? "checkmark-circle" : "alert-circle-outline"}
          size={22}
          color={ok ? "#10b981" : "#f59e0b"}
        />
      ) : null}
      {onPress ? <DirectionalIcon name="chevron-forward" size={16} color="#94a3b8" /> : null}
    </>
  );

  if (onPress) {
    return (
      <TouchableOpacity
        onPress={onPress}
        accessibilityRole="button"
        accessibilityLabel={ow("review.editA11y", { label })}
        style={twStyle("flex-row items-center gap-4 py-3.5 border-b border-slate-100 last:border-0")}
      >
        {content}
      </TouchableOpacity>
    );
  }

  return (
    <View
      style={twStyle("flex-row items-center gap-4 py-3.5 border-b border-slate-100 last:border-0")}
    >
      {content}
    </View>
  );
}

function Step13Review() {
  const ow = useOw();
  const { formData, editFromReview, updateFormData } = useOnboardingWizard();
  const a = formData.address;
  const hasRequiredPhotos = !!(formData.thumbnail_url && formData.avatar_url);
  const catCount = (formData.global_category_ids || []).length;
  const svcCount = (formData.services || []).length;
  const openDayCount = Object.values(formData.operating_hours || {}).filter(
    (h) => !h.closed
  ).length;

  const bizTypeLabel =
    formData.business_type === "salon"
      ? ow("review.bizSalon")
      : formData.business_type === "mobile"
        ? ow("review.bizMobile")
        : ow("review.bizBoth");

  return (
    <View style={twStyle("gap-4")}>
      <View
        style={twStyle(
          "rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 flex-row gap-2 items-center"
        )}
      >
        <Ionicons name="rocket-outline" size={18} color="#047857" />
        <Text style={twStyle("flex-1 text-sm font-semibold text-emerald-900")}>
{ow("review.almostThere")}
        </Text>
      </View>

      {/* Identity */}
      <View style={twStyle("rounded-2xl border-2 border-gray-200 bg-white p-4")}>
        <Text style={twStyle("mb-1 text-xs font-bold uppercase tracking-wide text-gray-400")}>
{ow("review.yourIdentity")}
        </Text>
        <ReviewRow
          icon="person-outline"
          iconBg="#f0f9ff"
          iconColor="#0284c7"
          label={ow("review.name")}
          value={formData.owner_name || ow("review.emDash")}
          ok={!!formData.owner_name}
          onPress={() => editFromReview(2)}
        />
        <ReviewRow
          icon="mail-outline"
          iconBg={formData.email_verified ? "#f0fdf4" : "#fffbeb"}
          iconColor={formData.email_verified ? "#16a34a" : "#d97706"}
          label={ow("review.email")}
          value={formData.owner_email || ow("review.emDash")}
          ok={formData.email_verified}
          onPress={() => editFromReview(2)}
        />
        <ReviewRow
          icon="phone-portrait-outline"
          iconBg={formData.phone_verified ? "#f0fdf4" : "#fffbeb"}
          iconColor={formData.phone_verified ? "#16a34a" : "#d97706"}
          label={ow("review.mobile")}
          value={formData.owner_phone || ow("review.emDash")}
          ok={formData.phone_verified}
          onPress={() => editFromReview(2)}
        />
        <ReviewRow
          icon="calendar-outline"
          iconBg={formData.date_of_birth ? "#f0fdf4" : "#fffbeb"}
          iconColor={formData.date_of_birth ? "#16a34a" : "#d97706"}
          label={ow("review.dateOfBirth")}
          value={formData.date_of_birth ? formatLegalDobDisplay(formData.date_of_birth) : ow("review.emDash")}
          ok={!!formData.date_of_birth}
          onPress={() => editFromReview(2)}
        />
      </View>

      {/* Business */}
      <View style={twStyle("rounded-2xl border-2 border-gray-200 bg-white p-4")}>
        <Text style={twStyle("mb-1 text-xs font-bold uppercase tracking-wide text-gray-400")}>
{ow("review.business")}
        </Text>
        <ReviewRow
          icon="briefcase-outline"
          iconBg="#fdf4ff"
          iconColor="#9333ea"
          label={ow("review.name")}
          value={formData.business_name || ow("review.emDash")}
          ok={!!formData.business_name}
          onPress={() => editFromReview(3)}
        />
        <ReviewRow
          icon="storefront-outline"
          iconBg="#fdf4ff"
          iconColor="#9333ea"
          label={ow("review.type")}
          value={bizTypeLabel}
          onPress={() => editFromReview(3)}
        />
        {formData.description ? (
          <ReviewRow
            icon="document-text-outline"
            iconBg="#fdf4ff"
            iconColor="#9333ea"
            label={ow("review.description")}
            value={
              formData.description.slice(0, 80) + (formData.description.length > 80 ? "…" : "")
            }
            ok
            onPress={() => editFromReview(3)}
          />
        ) : (
          <ReviewRow
            icon="document-text-outline"
            iconBg="#fdf4ff"
            iconColor="#9333ea"
            label={ow("review.description")}
            value={ow("review.descriptionMissing")}
            ok={false}
            onPress={() => editFromReview(3)}
          />
        )}
      </View>

      {/* Location & hours */}
      <View style={twStyle("rounded-2xl border-2 border-gray-200 bg-white p-4")}>
        <Text style={twStyle("mb-1 text-xs font-bold uppercase tracking-wide text-gray-400")}>
{ow("review.locationHours")}
        </Text>
        <ReviewRow
          icon="location-outline"
          iconBg="#f0fdf4"
          iconColor="#16a34a"
          label={ow("review.address")}
          value={a?.line1 ? `${a.line1}, ${a.city}` : ow("review.notSet")}
          ok={!!(a?.line1 && a?.city)}
          onPress={() => editFromReview(7)}
        />
        <ReviewRow
          icon="time-outline"
          iconBg="#f0fdf4"
          iconColor="#16a34a"
          label={ow("review.openDays")}
          value={ow("review.openDaysValue", { count: openDayCount })}
          ok={openDayCount > 0}
          onPress={() => editFromReview(13)}
        />
      </View>

      {(formData.business_type === "mobile" || formData.business_type === "both") && (
        <View style={twStyle("rounded-2xl border-2 border-gray-200 bg-white p-4")}>
          <Text style={twStyle("mb-1 text-xs font-bold uppercase tracking-wide text-gray-400")}>
{ow("review.travelFees")}
          </Text>
          <ReviewRow
            icon="car-outline"
            iconBg="#eff6ff"
            iconColor="#2563eb"
            label={ow("review.atHomeTravel")}
            value={formatTravelFeesSummary(formData.travel_fees, getTenantDefaultCurrency())}
            ok={formData.travel_fees?.enabled !== false}
            onPress={() => editFromReview(10)}
          />
        </View>
      )}

      {/* Categories & services */}
      <View style={twStyle("rounded-2xl border-2 border-gray-200 bg-white p-4")}>
        <Text style={twStyle("mb-1 text-xs font-bold uppercase tracking-wide text-gray-400")}>
{ow("review.catalogue")}
        </Text>
        <ReviewRow
          icon="pricetag-outline"
          iconBg="#fffbeb"
          iconColor="#d97706"
          label={ow("review.categories")}
          value={catCount > 0 ? ow("review.categoriesSelected", { count: catCount }) : ow("review.noneSelected")}
          ok={catCount > 0}
          onPress={() => editFromReview(11)}
        />
        <ReviewRow
          icon="cut-outline"
          iconBg="#fffbeb"
          iconColor="#d97706"
          label={ow("review.services")}
          value={svcCount > 0 ? ow("review.servicesAdded", { count: svcCount }) : ow("review.servicesAuto")}
          ok={svcCount >= 0}
          onPress={() => editFromReview(12)}
        />
        <ReviewRow
          icon="images-outline"
          iconBg="#fffbeb"
          iconColor="#d97706"
          label={ow("review.photos")}
          value={hasRequiredPhotos ? ow("review.photosOk") : ow("review.photosRequired")}
          ok={hasRequiredPhotos}
          onPress={() => editFromReview(8)}
        />
      </View>

      {formData.team_size !== "freelancer" ? (
        <View style={twStyle("rounded-2xl border-2 border-gray-200 bg-white p-4 gap-3")}>
          <Text style={twStyle("text-xs font-bold uppercase tracking-wide text-gray-400")}>
            {ow("review.ownerGoLiveTitle")}
          </Text>
          <View style={twStyle("flex-row items-center justify-between gap-3")}>
            <Text style={twStyle("flex-1 text-sm text-gray-800")}>{ow("review.ownerTakesAppointments")}</Text>
            <Switch
              value={formData.owner_takes_appointments !== false}
              onValueChange={(v) => updateFormData({ owner_takes_appointments: v })}
            />
          </View>
          <TextInput
            value={formData.owner_public_title ?? ""}
            onChangeText={(t) => updateFormData({ owner_public_title: t })}
            placeholder={ow("review.ownerPublicTitle")}
            maxLength={120}
            style={twStyle("rounded-xl border border-gray-200 px-3 py-2.5 text-sm text-gray-900")}
          />
          {(formData.services || []).length > 0 ? (
            <View style={twStyle("gap-2")}>
              <Text style={twStyle("text-sm font-medium text-gray-800")}>
                {ow("review.ownerServicesLabel")}
              </Text>
              {(formData.services || []).map((svc, idx) => {
                const all = (formData.services || []).map((_, i) => i);
                const selected =
                  !formData.owner_service_indexes?.length ||
                  formData.owner_service_indexes.includes(idx);
                return (
                  <TouchableOpacity
                    key={`${idx}-${svc.title ?? "svc"}`}
                    style={twStyle("flex-row items-center gap-2")}
                    onPress={() => {
                      const current = formData.owner_service_indexes?.length
                        ? [...formData.owner_service_indexes]
                        : all;
                      let next =
                        selected && formData.owner_service_indexes?.length
                          ? current.filter((i) => i !== idx)
                          : [...new Set([...current, idx])];
                      if (next.length === all.length) next = [];
                      updateFormData({ owner_service_indexes: next });
                    }}
                  >
                    <Ionicons
                      name={selected ? "checkbox" : "square-outline"}
                      size={20}
                      color={selected ? "#6366f1" : "#9ca3af"}
                    />
                    <Text style={twStyle("flex-1 text-sm text-gray-800")}>{svc.title}</Text>
                  </TouchableOpacity>
                );
              })}
              <Text style={twStyle("text-xs text-gray-500")}>{ow("review.ownerServicesAll")}</Text>
            </View>
          ) : null}
        </View>
      ) : (
        <View style={twStyle("rounded-2xl border-2 border-gray-200 bg-white p-4 gap-2")}>
          <Text style={twStyle("text-xs font-bold uppercase tracking-wide text-gray-400")}>
            {ow("review.ownerPublicTitle")}
          </Text>
          <TextInput
            value={formData.owner_public_title ?? ""}
            onChangeText={(t) => updateFormData({ owner_public_title: t })}
            placeholder={ow("review.ownerPublicTitle")}
            maxLength={120}
            style={twStyle("rounded-xl border border-gray-200 px-3 py-2.5 text-sm text-gray-900")}
          />
        </View>
      )}

      {/* Plan */}
      {formData.selected_plan_name ? (
        <View style={twStyle("rounded-2xl border-2 border-gray-200 bg-white p-4")}>
          <Text style={twStyle("mb-1 text-xs font-bold uppercase tracking-wide text-gray-400")}>
{ow("review.plan")}
          </Text>
          <ReviewRow
            icon="star-outline"
            iconBg="#fdf4ff"
            iconColor="#9333ea"
            label={ow("review.selectedPlan")}
            value={
              formData.selected_plan_is_free
                ? ow("review.planFreeSuffix", { name: formData.selected_plan_name })
                : formData.selected_plan_name
            }
            ok
          />
        </View>
      ) : null}
    </View>
  );
}

// ─── Step 14: Plan ───────────────────────────────────────────────────────────

type PlanRow = {
  id: string;
  name: string;
  price: string;
  period: string | null;
  description: string | null;
  is_popular: boolean;
  features: string[];
  is_free?: boolean;
  available_billing_periods?: ("monthly" | "yearly")[];
  apple_product_id_monthly?: string | null;
  apple_product_id_yearly?: string | null;
  ios_purchasable_periods?: ("monthly" | "yearly")[];
};

function planSelectionPatch(plan: PlanRow) {
  const periods = plan.available_billing_periods ?? (plan.is_free ? [] : []);
  return {
    selected_plan_id: plan.id,
    selected_plan_name: plan.name,
    selected_plan_is_free: Boolean(plan.is_free),
    selected_billing_period: plan.is_free ? undefined : defaultBillingPeriod(periods),
  };
}

const FEATURE_PREVIEW_COUNT = 4;

function PlanCard({
  plan,
  selected,
  onSelect,
}: {
  plan: PlanRow;
  selected: boolean;
  onSelect: () => void;
}) {
  const ow = useOw();
  const [expanded, setExpanded] = useState(false);
  const features = plan.features ?? [];
  const visibleFeatures = expanded ? features : features.slice(0, FEATURE_PREVIEW_COUNT);
  const extraCount = Math.max(0, features.length - FEATURE_PREVIEW_COUNT);

  return (
    <TouchableOpacity
      onPress={onSelect}
      activeOpacity={0.9}
      style={twStyle(
        `rounded-3xl border-2 p-4 ${selected ? "border-primary bg-rose-50" : "border-gray-200 bg-white"}`
      )}
      accessibilityRole="button"
      accessibilityLabel={plan.name}
      accessibilityState={{ selected }}
    >
      {/* Header row: name + badges + selection indicator */}
      <View style={twStyle("flex-row items-start justify-between gap-3")}>
        <View style={twStyle("flex-1 min-w-0")}>
          <View style={twStyle("flex-row flex-wrap items-center gap-2")}>
            <Text style={twStyle("text-lg font-bold text-gray-900")}>{plan.name}</Text>
            {plan.is_popular ? (
              <View
                style={twStyle("flex-row items-center gap-1 rounded-full bg-amber-400 px-2 py-0.5")}
              >
                <Ionicons name="star" size={10} color="#fff" />
<Text style={twStyle("text-[10px] font-bold text-white")}>{ow("plan.popular")}</Text>
              </View>
            ) : null}
            {plan.is_free ? (
              <View style={twStyle("rounded-full bg-emerald-100 px-2 py-0.5")}>
                <Text
                  style={twStyle("text-[10px] font-bold uppercase tracking-wider text-emerald-700")}
                >
{ow("plan.free")}
                </Text>
              </View>
            ) : null}
          </View>
          <View style={twStyle("mt-1.5 flex-row items-baseline gap-1")}>
            <Text style={twStyle("text-2xl font-extrabold text-primary")}>{plan.price}</Text>
            {plan.period ? (
              <Text style={twStyle("text-sm font-medium text-gray-500")}>{plan.period}</Text>
            ) : null}
          </View>
          {plan.description ? (
            <Text style={twStyle("mt-1.5 text-sm leading-5 text-gray-600")} numberOfLines={3}>
              {stripHtmlToPlainText(plan.description)}
            </Text>
          ) : null}
        </View>
        <View
          style={twStyle(
            `h-9 w-9 items-center justify-center rounded-full border-2 ${
              selected ? "border-primary bg-primary" : "border-gray-300 bg-white"
            }`
          )}
        >
          {selected ? <Ionicons name="checkmark" size={18} color="#fff" /> : null}
        </View>
      </View>

      {/* Features list */}
      {features.length > 0 ? (
        <View style={twStyle("mt-3 gap-2 border-t border-gray-100 pt-3")}>
          {visibleFeatures.map((f, i) => (
            <View key={`${plan.id}-feat-${i}`} style={twStyle("flex-row items-start gap-2")}>
              <View style={twStyle("mt-0.5")}>
                <Ionicons
                  name="checkmark-circle"
                  size={15}
                  color={selected ? Colors.primary : "#16a34a"}
                />
              </View>
              <Text style={twStyle("flex-1 text-[13px] leading-[19px] text-gray-700")}>
                {stripHtmlToPlainText(f)}
              </Text>
            </View>
          ))}
          {extraCount > 0 ? (
            <TouchableOpacity
              onPress={(e) => {
                e.stopPropagation();
                Haptics.selectionAsync();
                setExpanded((v) => !v);
              }}
              accessibilityRole="button"
              accessibilityLabel={
                expanded ? ow("plan.showFewerA11y") : ow("plan.showMoreA11y", { count: extraCount })
              }
              style={twStyle("mt-2 flex-row items-center gap-1.5 self-start py-1.5")}
            >
              <Text style={twStyle("text-[13px] font-semibold text-slate-900")}>
{expanded
                  ? ow("plan.showLess")
                  : ow("plan.moreFeatures", { count: extraCount })}
              </Text>
              <Ionicons name={expanded ? "chevron-up" : "chevron-down"} size={14} color="#0f172a" />
            </TouchableOpacity>
          ) : null}
        </View>
      ) : null}

      {/* Footer hint reinforcing the free/paid path so users know what's next */}
      <View
        style={twStyle(
          `mt-4 flex-row items-center gap-2 rounded-[1rem] px-4 py-3 ${
            plan.is_free ? "bg-emerald-50" : "bg-slate-100"
          }`
        )}
      >
        <Ionicons
          name={plan.is_free ? "rocket-outline" : "card-outline"}
          size={16}
          color={plan.is_free ? "#047857" : "#0f172a"}
        />
        <Text
          style={twStyle(
            `flex-1 text-[13px] font-semibold ${plan.is_free ? "text-emerald-800" : "text-slate-800"}`
          )}
        >
          {plan.is_free
            ? ow("plan.freeFooter")
            : ow("plan.paidFooter")}
        </Text>
      </View>
    </TouchableOpacity>
  );
}

function Step14Plan() {
  const ow = useOw();
  const { formData, updateFormData } = useOnboardingWizard();
  const [plans, setPlans] = useState<PlanRow[]>([]);
  const [loading, setLoading] = useState(true);
  const initialPlanId = useRef(formData.selected_plan_id);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await api.get<
          PlanRow[] | { plans?: PlanRow[]; data?: PlanRow[] }
        >("/api/public/pricing/plans");
        if (!active) return;
        const raw = res.data as
          | PlanRow[]
          | { plans?: PlanRow[]; data?: PlanRow[] }
          | null
          | undefined;
        const unsorted = Array.isArray(raw)
          ? raw
          : raw && typeof raw === "object" && Array.isArray((raw as { data?: PlanRow[] }).data)
            ? (raw as { data: PlanRow[] }).data
            : raw && typeof raw === "object" && Array.isArray((raw as { plans?: PlanRow[] }).plans)
              ? (raw as { plans: PlanRow[] }).plans
              : [];
        // §provider-onboarding-plan-order 2026-05: providers asked us to
        // surface the Free plan first so anyone who just wants to ship can
        // confirm-and-go without a card. We pin free plans to the top and
        // otherwise preserve the backend's curated ordering.
        const filtered = filterPricingPlansForOnboarding(unsorted);
        const list = [...filtered].sort((a, b) => {
          const aFree = a.is_free ? 1 : 0;
          const bFree = b.is_free ? 1 : 0;
          if (aFree !== bFree) return bFree - aFree;
          return 0;
        });
        setPlans(list);

        if (list.length === 0) {
          updateFormData({
            no_plans_available: true,
            selected_plan_id: undefined,
            selected_plan_name: undefined,
          });
        } else if (!initialPlanId.current?.trim()) {
          // Default selection: prefer the first Free plan so providers can
          // launch immediately. Fall back to the popular plan, then the first
          // returned plan.
          const free = list.find((p) => p.is_free);
          const popular = list.find((p) => p.is_popular);
          const chosen = free ?? popular ?? list[0];
          updateFormData({
            ...planSelectionPatch(chosen),
            no_plans_available: false,
          });
        } else {
          updateFormData({ no_plans_available: false });
        }
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [updateFormData]);

  if (loading) {
    return (
      <View style={twStyle("py-12 items-center gap-3")}>
        <ActivityIndicator color="#0f172a" size="large" />
<Text style={twStyle("text-[15px] font-medium text-slate-500")}>{ow("plan.loading")}</Text>
      </View>
    );
  }

  if (plans.length === 0) {
    return (
      <View style={twStyle("py-12 items-center gap-4")}>
        <View style={twStyle("h-16 w-16 items-center justify-center rounded-full bg-slate-100")}>
          <Ionicons name="pricetags-outline" size={32} color="#94a3b8" />
        </View>
        <Text
          style={twStyle("text-center text-[15px] leading-relaxed text-slate-500 max-w-[280px]")}
        >
{ow("plan.noneAvailable")}
        </Text>
      </View>
    );
  }

  const selectedPlan = plans.find((p) => p.id === formData.selected_plan_id);
  const billingPeriods = selectedPlan?.available_billing_periods ?? [];
  const useApple = shouldUseAppleIap();
  const checkoutPeriods = useApple
    ? billingPeriods.filter((period) =>
        period === "monthly"
          ? Boolean(selectedPlan?.apple_product_id_monthly?.trim())
          : Boolean(selectedPlan?.apple_product_id_yearly?.trim()),
      )
    : billingPeriods;
  const iosWebOnlyPeriods =
    useApple && selectedPlan && !selectedPlan.is_free
      ? billingPeriods.filter((period) => !checkoutPeriods.includes(period))
      : [];
  const showBillingToggle = Boolean(
    selectedPlan && !selectedPlan.is_free && checkoutPeriods.length > 1,
  );

  return (
    <View style={twStyle("gap-4")}>
      <View
        style={twStyle(
          "rounded-[1.5rem] border border-indigo-200 bg-indigo-50 px-5 py-4 shadow-sm"
        )}
      >
        <Text style={twStyle("text-[15px] leading-relaxed text-indigo-900")}>
{ow("plan.intro")}
        </Text>
      </View>
      {showBillingToggle ? (
        <View style={twStyle("flex-row rounded-2xl border border-slate-200 bg-slate-50 p-1")}>
          {checkoutPeriods.map((period) => {
            const active = (formData.selected_billing_period ?? defaultBillingPeriod(checkoutPeriods)) === period;
            return (
              <TouchableOpacity
                key={period}
                accessibilityRole="button"
                onPress={() => {
                  Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                  updateFormData({ selected_billing_period: period });
                }}
                style={twStyle(
                  `flex-1 items-center rounded-xl py-3 ${active ? "bg-white shadow-sm" : ""}`,
                )}
              >
                <Text
                  style={twStyle(
                    `text-[14px] font-semibold ${active ? "text-slate-900" : "text-slate-500"}`,
                  )}
                >
{period === "yearly" ? ow("plan.yearly") : ow("plan.monthly")}
                </Text>
              </TouchableOpacity>
            );
          })}
        </View>
      ) : null}
      {iosWebOnlyPeriods.length > 0 ? (
        <Text style={twStyle("text-center text-xs leading-5 text-slate-500 px-2")}>
          {iosWebOnlyPeriods.map((period) =>
            ow("plan.periodAvailableOnWeb", {
              period: period === "yearly" ? ow("plan.yearly") : ow("plan.monthly"),
            }),
          ).join(" ")}
        </Text>
      ) : null}
      {plans.map((p) => (
        <PlanCard
          key={p.id}
          plan={p}
          selected={formData.selected_plan_id === p.id}
          onSelect={() => {
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            updateFormData(planSelectionPatch(p));
          }}
        />
      ))}
    </View>
  );
}

// ─── Step: Travel fees (mobile / both) ──────────────────────────────────────

function StepTravelFees() {
  const ow = useOw();
  const { formData, updateFormData } = useOnboardingWizard();
  const onboardingScroll = useOnboardingScroll();
  const tf = formData.travel_fees ?? { enabled: true, use_platform_default: true };
  const currency = getTenantDefaultCurrency();
  const [limits, setLimits] = useState<PlatformTravelLimits | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await api.get<PlatformTravelLimits>(
          "/api/provider/travel-fees/platform-limits",
        );
        if (!cancelled && res.data && !res.error) {
          setLimits(res.data);
          updateFormData({ platform_travel_limits: res.data });
        }
      } catch {
        /* ignore — server re-validates on submit */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <View>
      <TravelFeesEditor
        value={tf}
        onChange={(patch) => updateFormData({ travel_fees: { ...tf, ...patch } })}
        platformLimits={limits}
        currency={currency}
        mode="onboarding"
        onFieldFocus={(ref) => onboardingScroll?.scrollToFocusedInput(ref)}
      />
      <Text style={twStyle("text-center text-sm text-gray-600 mt-3 px-2")}>
        {ow("travelFees.houseCallDepositHint")}
      </Text>
      <Text style={twStyle("text-center text-xs text-gray-500 mt-2")}>
{ow("travelFees.skipHint")}
      </Text>
    </View>
  );
}

// ─── Step body dispatcher ────────────────────────────────────────────────────

export function OnboardingStepBody() {
  const { currentStep } = useOnboardingWizard();
  switch (currentStep) {
    case 1:
      return <Step1TeamSize />;
    case 2:
      return <Step2Identity />;
    case 3:
      return <Step3Business />;
    case 4:
      return <Step4Payment />;
    case 5:
      return <Step5Software />;
    case 6:
      return <Step6Payroll />;
    case 7:
      return <Step7Location />;
    case 8:
      return <Step8Photos />;
    case 9:
      return <Step9Zones />;
    case 10:
      return <StepTravelFees />;
    case 11:
      return <Step10Categories />;
    case 12:
      return <Step11Services />;
    case 13:
      return <Step12Hours />;
    case 14:
      return <Step13Review />;
    case 15:
      return <Step14Plan />;
    default:
      return null;
  }
}
