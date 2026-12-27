import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Keyboard } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { useRouter, useRootNavigationState } from "expo-router";
import { useTranslation } from "@beautonomi/i18n";
import { confirmUseDifferentAccount } from "@/lib/confirm-use-different-account";
import { performProviderWizardStep1Back } from "@/lib/provider-wizard-exit-back";
import { api } from "@/lib/api-client";
import { useAuth } from "@/providers/AuthProvider";
import { useProvider } from "@/providers/ProviderContext";
import { useInAppPaystackCheckout } from "@/hooks/useInAppPaystackCheckout";
import { coerceOwnerPhoneToE164ForForm, phoneNumbersMatchProfile } from "./onboarding-phone";
import { applySignupPhoneHandoffToForm } from "@/lib/auth/signup-phone-handoff";
import { appleDisplayNameFallback, isApplePrimaryIdentity, isMailableEmail } from "@beautonomi/utils";
import { isAppReviewDemoUserId } from "@/lib/auth/app-review-demo";
import {
  finalizeOnboardingSuccess,
  probeProviderProfileExists,
  resolveCheckoutFlagsForRecovery,
  resumePendingOnboardingCheckout,
  type OnboardingCompletionData,
} from "./finalize-onboarding";
import {
  countVisibleSteps,
  CATEGORIES_STEP_ID,
  getNextStep,
  getPreviousStep,
  INITIAL_FORM,
  REVIEW_STEP_ID,
  STEPS,
  stepIsVisible,
  visibleStepIndex,
  wizardStepIdForKey,
  wizardStepKeyForId,
  ONBOARDING_STEP_MAP_VERSION,
  remapLegacyWebDraftNumericStep,
} from "./state";
import { suggestZonesForOnboardingAddress } from "./suggest-zones";
import { buildSubmitPayloadWithInvite, validateStep } from "./validation";
import type { OnboardingFormData } from "./types";
import {
  clearStoredOnboardingInviteToken,
  getStoredOnboardingInviteToken,
  redeemOnboardingInviteToken,
  storeOnboardingInviteToken,
} from "./invite-token";
import { alertAfterSheetsHidden } from "@/lib/after-modal-settled";

const LOCAL_DRAFT_KEY = "beautonomi_provider_onboarding_draft_local";

type DraftRow = {
  draft_data?: Partial<OnboardingFormData>;
  current_step?: number;
} | null;

interface OnboardingWizardContextValue {
  formData: Partial<OnboardingFormData>;
  updateFormData: (u: Partial<OnboardingFormData>) => void;
  currentStep: number;
  setCurrentStep: (n: number) => void;
  /**
   * Jump to an earlier step from the Review step. The next Continue (or Back)
   * returns straight to Review instead of walking the whole wizard again.
   */
  editFromReview: (n: number) => void;
  /** True while the user is editing a step they jumped to from Review. */
  editingFromReview: boolean;
  goNext: () => void | Promise<void>;
  isAdvancingStep: boolean;
  goBack: () => void;
  skipForward: () => void;
  isSubmitting: boolean;
  providerProfileExists: boolean;
  continueToApp: () => void;
  submitLabel: string;
  submitBusyLabel: string;
  savingDraft: boolean;
  loadingDraft: boolean;
  submit: () => Promise<void>;
  visibleTotal: number;
  visibleIndex: number;
  stepMeta: (typeof STEPS)[number] | undefined;
  canSkipCurrent: boolean;
}

const Ctx = createContext<OnboardingWizardContextValue | null>(null);

function mergePrefill(
  form: Partial<OnboardingFormData>,
  prefill: {
    full_name?: string | null;
    email?: string | null;
    email_verified?: boolean | null;
    phone?: string | null;
    phone_verified?: boolean | null;
  }
) {
  const fn = typeof prefill.full_name === "string" ? prefill.full_name.trim() : "";
  const em = typeof prefill.email === "string" ? prefill.email.trim() : "";
  const ph = typeof prefill.phone === "string" ? prefill.phone.trim() : "";
  if (!form.owner_name?.trim() && fn) form.owner_name = fn;
  if (!form.owner_email?.trim() && em && isMailableEmail(em)) form.owner_email = em;
  const e164 = coerceOwnerPhoneToE164ForForm(ph);
  if (!form.owner_phone?.trim() && e164) form.owner_phone = e164;
  const ownerDigits = form.owner_phone?.trim() || "";
  if (Boolean(prefill.phone_verified) && ownerDigits && phoneNumbersMatchProfile(ph, ownerDigits)) {
    form.phone_verified = true;
  }
  if (
    Boolean(prefill.email_verified) &&
    form.owner_email &&
    isMailableEmail(form.owner_email) &&
    em &&
    form.owner_email.trim().toLowerCase() === em.trim().toLowerCase()
  ) {
    form.email_verified = true;
  }
  if (!form.phone?.trim() && form.owner_phone) form.phone = form.owner_phone;
  if (!form.email?.trim() && form.owner_email && isMailableEmail(form.owner_email)) {
    form.email = form.owner_email;
  }
}

function scrubPlaceholderEmailsFromOnboardingForm(form: Partial<OnboardingFormData>) {
  if (form.owner_email && !isMailableEmail(form.owner_email)) {
    form.owner_email = "";
    form.email_verified = false;
  }
  if (form.email && !isMailableEmail(form.email)) {
    form.email = "";
  }
}

function applyAppleIdentityPrefill(
  form: Partial<OnboardingFormData>,
  user: { email?: string | null; user_metadata?: Record<string, unknown> } | null | undefined,
) {
  if (!isApplePrimaryIdentity(user as never)) return;
  const email = user?.email?.trim();
  if (email && isMailableEmail(email)) {
    form.owner_email = email;
    form.email = email;
    form.email_verified = true;
  }
  if (!form.owner_name?.trim()) {
    form.owner_name = appleDisplayNameFallback(user as never);
  }
}

interface OnboardingWizardProviderProps {
  children: ReactNode;
  /**
   * Optional starting step (1…STEPS.length). When provided, overrides the
   * step persisted on the saved draft so that deep-links from
   * dashboard/More can land the provider on a specific step (e.g. to fix
   * one missing field instead of restarting the whole wizard).
   */
  initialStep?: number;
  /**
   * When true, `?focus=` was present but did not map to a wizard step.
   * Do not resume the draft at an arbitrary step (often step 2 phone/email).
   */
  focusUnmapped?: boolean;
}

function resolveWizardEntryStep(
  draftStep: number,
  initialStep: number | undefined,
  focusUnmapped: boolean,
  form: Partial<OnboardingFormData>,
): number {
  let resolved: number;
  if (
    focusUnmapped &&
    !(typeof initialStep === "number" && initialStep >= 1 && initialStep <= STEPS.length)
  ) {
    resolved = 1;
  } else if (
    typeof initialStep === "number" &&
    initialStep >= 1 &&
    initialStep <= STEPS.length
  ) {
    resolved = initialStep;
  } else {
    resolved = draftStep;
  }

  if (
    resolved === 2 &&
    form.email_verified === true &&
    form.phone_verified === true
  ) {
    const next = getNextStep(2, form);
    if (next) resolved = next;
  }

  return resolved;
}

export function OnboardingWizardProvider({
  children,
  initialStep,
  focusUnmapped = false,
}: OnboardingWizardProviderProps) {
  const router = useRouter();
  const { t } = useTranslation();
  const owa = useCallback(
    (key: string) => t(`provider.mobile.screens.onboardingWizard.alerts.${key}`) as string,
    [t],
  );
  const { user, signOut } = useAuth();
  const navigationState = useRootNavigationState();
  const { refresh: refreshProvider } = useProvider();
  const [formData, setFormData] = useState<Partial<OnboardingFormData>>(() => ({
    ...INITIAL_FORM,
  }));
  const [currentStep, setCurrentStepState] = useState(1);
  const [loadingDraft, setLoadingDraft] = useState(true);
  const [savingDraft, setSavingDraft] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isAdvancingStep, setIsAdvancingStep] = useState(false);
  const [providerProfileExists, setProviderProfileExists] = useState(false);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isSubmittingRef = useRef(false);
  // `initialStep` is meant to override the saved draft only on the first
  // open after navigation. We capture it once so later renders don't bounce
  // the user back when the draft loader resolves.
  const initialStepRef = useRef<number | undefined>(initialStep);
  const focusUnmappedRef = useRef(focusUnmapped);

  useEffect(() => {
    initialStepRef.current = initialStep;
    focusUnmappedRef.current = focusUnmapped;
  }, [initialStep, focusUnmapped]);
  const paystackCheckout = useInAppPaystackCheckout();
  const appleIdentity = useMemo(() => isApplePrimaryIdentity(user), [user]);
  const demoIdentity = useMemo(() => isAppReviewDemoUserId(user?.id), [user?.id]);
  const validateOptions = useMemo(
    () => ({ appleIdentity, demoIdentity }),
    [appleIdentity, demoIdentity],
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const resumed = await resumePendingOnboardingCheckout(router);
        if (!cancelled && resumed) {
          await refreshProvider();
        }
      } catch {
        /* ignore */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [router, refreshProvider]);

  const updateFormData = useCallback((u: Partial<OnboardingFormData>) => {
    setFormData((prev) => ({ ...prev, ...u }));
  }, []);

  const setCurrentStep = useCallback((n: number) => {
    setCurrentStepState(Math.min(Math.max(1, n), STEPS.length));
  }, []);

  const [editingFromReview, setEditingFromReview] = useState(false);

  const editFromReview = useCallback((n: number) => {
    setCurrentStepState(Math.min(Math.max(1, n), STEPS.length));
    setEditingFromReview(true);
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const merged: Partial<OnboardingFormData> = { ...INITIAL_FORM };
        let step = 1;

        const draftRes = await api.get<DraftRow>("/api/provider/onboarding/draft");
        const row = !draftRes.error ? (draftRes.data as DraftRow) : null;
        if (!cancelled && row && typeof row === "object" && row.draft_data) {
          Object.assign(merged, row.draft_data);
          if (merged.current_step_key) {
            step = wizardStepIdForKey(merged.current_step_key);
          } else if (typeof row.current_step === "number" && row.current_step >= 1) {
            step = row.current_step;
            if (merged.step_map_version !== ONBOARDING_STEP_MAP_VERSION) {
              step = remapLegacyWebDraftNumericStep(step);
            }
          }
          try {
            await AsyncStorage.removeItem(LOCAL_DRAFT_KEY);
          } catch {
            /* ignore */
          }
        } else {
          try {
            const raw = await AsyncStorage.getItem(LOCAL_DRAFT_KEY);
            if (raw) {
              const parsed = JSON.parse(raw) as {
                draft_data?: Partial<OnboardingFormData>;
                current_step?: number;
              };
              if (parsed.draft_data) {
                Object.assign(merged, parsed.draft_data);
                if (merged.current_step_key) {
                  step = wizardStepIdForKey(merged.current_step_key);
                } else if (typeof parsed.current_step === "number" && parsed.current_step >= 1) {
                  step = parsed.current_step;
                  if (merged.step_map_version !== ONBOARDING_STEP_MAP_VERSION) {
                    step = remapLegacyWebDraftNumericStep(step);
                  }
                }
              }
            }
          } catch {
            /* ignore */
          }
        }

        const profileRes = await api.get<{
          full_name?: string | null;
          email?: string | null;
          email_verified?: boolean | null;
          phone?: string | null;
          phone_verified?: boolean | null;
        }>("/api/me/profile");
        if (!cancelled && !profileRes.error && profileRes.data) {
          mergePrefill(merged, profileRes.data);
        }
        if (!cancelled && user) {
          applyAppleIdentityPrefill(merged, user);
        }
        if (!cancelled) {
          scrubPlaceholderEmailsFromOnboardingForm(merged);
          await applySignupPhoneHandoffToForm(merged);
        }

        if (!cancelled && user) {
          const inviteToken = await getStoredOnboardingInviteToken();
          if (inviteToken) {
            const invitePrefill = await redeemOnboardingInviteToken(inviteToken);
            if (invitePrefill) Object.assign(merged, invitePrefill);
          }
        }

        const providerExists = await probeProviderProfileExists();
        if (!cancelled) {
          setProviderProfileExists(providerExists);
        }

        if (!cancelled) {
          setFormData(merged);
          let resolved = resolveWizardEntryStep(
            step,
            initialStepRef.current,
            focusUnmappedRef.current,
            merged,
          );
          if (providerExists) {
            resolved = STEPS.length;
          }
          while (resolved <= STEPS.length && !stepIsVisible(resolved, merged)) {
            const n = getNextStep(resolved, merged);
            if (n == null) {
              resolved = getPreviousStep(resolved, merged) ?? 1;
              break;
            }
            resolved = n;
          }
          setCurrentStepState(resolved);

          // Do not auto-submit on load — the provider must tap Submit on the
          // Plan step. Auto-submitting here surprised users returning to fix
          // draft data and could re-run onboarding against stale state.
        }
      } catch (e) {
        if (!cancelled) {
          alertAfterSheetsHidden(
            owa("errorTitle"),
            e instanceof Error ? e.message : owa("loadFailed"),
          );
        }
      } finally {
        if (!cancelled) setLoadingDraft(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [initialStep, focusUnmapped, user]);

  const persistDraft = useCallback(async (data: Partial<OnboardingFormData>, step: number) => {
    setSavingDraft(true);
    const stepKey = wizardStepKeyForId(step);
    const draftPayload = {
      ...data,
      step_map_version: ONBOARDING_STEP_MAP_VERSION,
      ...(stepKey != null ? { current_step_key: stepKey } : {}),
    };
    try {
      const res = await api.post("/api/provider/onboarding/draft", {
        draft_data: draftPayload,
        current_step: step,
      });
      if (res.error) {
        try {
          await AsyncStorage.setItem(
            LOCAL_DRAFT_KEY,
            JSON.stringify({ draft_data: draftPayload, current_step: step })
          );
        } catch {
          /* ignore */
        }
        return;
      }
      try {
        await AsyncStorage.removeItem(LOCAL_DRAFT_KEY);
      } catch {
        /* ignore */
      }
    } catch {
      try {
        await AsyncStorage.setItem(
          LOCAL_DRAFT_KEY,
          JSON.stringify({ draft_data: draftPayload, current_step: step })
        );
      } catch {
        /* ignore */
      }
    } finally {
      setSavingDraft(false);
    }
  }, []);

  useEffect(() => {
    if (loadingDraft || providerProfileExists) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      if (isSubmittingRef.current) return;
      // Save once the user has made any meaningful progress — identity (name/email/
      // phone or a verified flag), team size, or business/address — so verification
      // state survives an app restart even before the business-details step.
      const hasProgress =
        formData.business_name ||
        formData.address?.line1 ||
        formData.owner_name?.trim() ||
        formData.owner_email?.trim() ||
        formData.owner_phone?.trim() ||
        formData.email_verified ||
        formData.phone_verified ||
        formData.team_size;
      if (hasProgress) {
        void persistDraft(formData, currentStep);
      }
    }, 2000);
    return () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
    };
  }, [formData, currentStep, loadingDraft, persistDraft, providerProfileExists]);

  // Auto-migrate currentStep when the form changes make it invisible — e.g.
  // toggling business_type away from "mobile" hides step 9 (Service zones).
  // Without this, the progress bar shows the wrong percentage and Next/Back
  // briefly skip over the invisible step on first interaction.
  useEffect(() => {
    if (loadingDraft) return;
    if (stepIsVisible(currentStep, formData)) return;
    const previous = getPreviousStep(currentStep, formData);
    const next = getNextStep(currentStep, formData);
    const target = next ?? previous ?? 1;
    if (target !== currentStep) setCurrentStepState(target);
  }, [formData, currentStep, loadingDraft]);

  const goNext = useCallback(async () => {
    const v = validateStep(currentStep, formData, validateOptions);
    if (!v.valid) {
      alertAfterSheetsHidden(owa("checkStepTitle"), v.errors[0] ?? owa("completeRequiredFields"));
      return;
    }
    Keyboard.dismiss();
    if (editingFromReview && currentStep < REVIEW_STEP_ID) {
      setEditingFromReview(false);
      setCurrentStepState(REVIEW_STEP_ID);
      return;
    }

    let navFormData = formData;
    if (
      currentStep === 7 &&
      (formData.business_type === "mobile" || formData.business_type === "both")
    ) {
      setIsAdvancingStep(true);
      try {
        const result = await suggestZonesForOnboardingAddress(formData.address);
        const updates: Partial<OnboardingFormData> = { zone_suggest_status: result.status };
        if (result.status === "matched" && !(formData.selected_zone_ids?.length ?? 0)) {
          updates.selected_zone_ids = result.zoneIds;
        }
        navFormData = { ...formData, ...updates };
        setFormData(navFormData);
      } finally {
        setIsAdvancingStep(false);
      }
    }

    const next = getNextStep(currentStep, navFormData);
    if (next !== null) setCurrentStepState(next);
  }, [currentStep, formData, editingFromReview, validateOptions]);

  const goBack = useCallback(() => {
    Keyboard.dismiss();
    if (editingFromReview && currentStep < REVIEW_STEP_ID) {
      // Back = cancel the edit — return to Review rather than the previous step.
      setEditingFromReview(false);
      setCurrentStepState(REVIEW_STEP_ID);
      return;
    }
    const prev = getPreviousStep(currentStep, formData);
    if (prev !== null) setCurrentStepState(prev);
    else if (currentStep === 1) {
      performProviderWizardStep1Back(router, navigationState, () => {
        confirmUseDifferentAccount(t, signOut);
      });
    } else router.back();
  }, [currentStep, formData, router, editingFromReview, navigationState, t, signOut]);

  const skipForward = useCallback(() => {
    const meta = STEPS[currentStep - 1];
    if (!meta?.canSkip) return;
    Keyboard.dismiss();
    if (editingFromReview && currentStep < REVIEW_STEP_ID) {
      setEditingFromReview(false);
      setCurrentStepState(REVIEW_STEP_ID);
      return;
    }
    const next = getNextStep(currentStep, formData);
    if (next !== null) setCurrentStepState(next);
  }, [currentStep, formData, editingFromReview]);

  const continueToApp = useCallback(() => {
    router.replace("/(app)/(tabs)/dashboard" as never);
  }, [router]);

  const submit = useCallback(async () => {
    if (isSubmittingRef.current) return;

    if (providerProfileExists && currentStep === STEPS.length) {
      isSubmittingRef.current = true;
      setIsSubmitting(true);
      try {
        const inviteToken = await getStoredOnboardingInviteToken();
        const payload = buildSubmitPayloadWithInvite(formData, inviteToken);
        const res = await api.post<OnboardingCompletionData>(
          "/api/provider/onboarding",
          payload as Record<string, unknown>,
          { timeout: 120_000 },
        );
        const completionData =
          !res.error && res.data
            ? res.data
            : await resolveCheckoutFlagsForRecovery(formData);
        await finalizeOnboardingSuccess({
          data: completionData,
          formData,
          router,
          refreshProvider,
          userId: user?.id,
          showSuccessAlert: false,
          waitForCheckout: paystackCheckout.waitForCheckout,
        });
      } catch (e) {
        alertAfterSheetsHidden(owa("errorTitle"), e instanceof Error ? e.message : owa("couldNotContinue"));
      } finally {
        isSubmittingRef.current = false;
        setIsSubmitting(false);
      }
      return;
    }

    for (let s = 1; s <= STEPS.length; s++) {
      if (!stepIsVisible(s, formData)) continue;
      const v = validateStep(s, formData, validateOptions);
      if (!v.valid) {
        Keyboard.dismiss();
        setCurrentStepState(s);
        alertAfterSheetsHidden(owa("almostThereTitle"), v.errors[0] ?? owa("completeStepFirst"));
        return;
      }
    }

    if (!formData.team_size) {
      alertAfterSheetsHidden(owa("missingInfoTitle"), owa("selectTeamSize"));
      Keyboard.dismiss();
      setCurrentStepState(1);
      return;
    }
    if (!formData.phone_verified) {
      alertAfterSheetsHidden(owa("verifyPhoneTitle"), owa("verifyPhoneBody"));
      Keyboard.dismiss();
      setCurrentStepState(2);
      return;
    }
    if (!formData.global_category_ids?.length) {
      alertAfterSheetsHidden(owa("categoriesTitle"), owa("selectCategory"));
      Keyboard.dismiss();
      setCurrentStepState(CATEGORIES_STEP_ID);
      return;
    }

    const inviteToken = await getStoredOnboardingInviteToken();
    const payload = buildSubmitPayloadWithInvite(formData, inviteToken);
    const addr = payload.address as { line1?: string; city?: string; country?: string };
    if (!addr.line1 || !addr.city || !addr.country) {
      alertAfterSheetsHidden(owa("addressTitle"), owa("completeAddress"));
      Keyboard.dismiss();
      setCurrentStepState(7);
      return;
    }

    isSubmittingRef.current = true;
    setIsSubmitting(true);
    try {
      const res = await api.post<OnboardingCompletionData>(
        "/api/provider/onboarding",
        payload as Record<string, unknown>,
        { timeout: 120_000 },
      );

      if (res.error) {
        const errCode = (res.error as { code?: string }).code;
        const isTimeout = errCode === "TIMEOUT";

        if (isTimeout) {
          const profileExists = await probeProviderProfileExists();
          if (profileExists) {
            const recoveryFlags = await resolveCheckoutFlagsForRecovery(formData);
            setProviderProfileExists(true);
            await finalizeOnboardingSuccess({
              data: recoveryFlags,
              formData,
              router,
              refreshProvider,
              userId: user?.id,
              waitForCheckout: paystackCheckout.waitForCheckout,
            });
            return;
          }
          alertAfterSheetsHidden(owa("stillSettingUpTitle"), owa("stillSettingUpBody"));
          return;
        }

        const details = (res.error as { details?: unknown }).details;
        const msg =
          typeof details === "string"
            ? details
            : Array.isArray(details)
              ? details
                  .map((d: { message?: string }) => d.message)
                  .filter(Boolean)
                  .join("\n")
              : res.error.message;
        alertAfterSheetsHidden(owa("couldNotFinishTitle"), msg || owa("tryAgain"));
        return;
      }

      setProviderProfileExists(true);
      await clearStoredOnboardingInviteToken();
      await finalizeOnboardingSuccess({
        data: res.data,
        formData,
        router,
        refreshProvider,
        userId: user?.id,
        waitForCheckout: paystackCheckout.waitForCheckout,
      });
    } catch (e) {
      alertAfterSheetsHidden(owa("errorTitle"), e instanceof Error ? e.message : owa("submitFailed"));
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  }, [
    formData,
    refreshProvider,
    router,
    user?.id,
    providerProfileExists,
    currentStep,
    validateOptions,
    paystackCheckout.waitForCheckout,
  ]);

  const selectedPlanIsFree =
    formData.selected_plan_is_free ??
    (formData.selected_plan_name?.toLowerCase().includes("free") ?? false);

  const submitLabel =
    providerProfileExists && currentStep === STEPS.length
      ? "Continue to app"
      : currentStep === STEPS.length
        ? selectedPlanIsFree
          ? "Create my business"
          : "Create my business and continue to payment"
        : editingFromReview && currentStep < REVIEW_STEP_ID
          ? "Back to review"
          : "Continue";

  const submitBusyLabel =
    currentStep === STEPS.length ? "Creating profile…" : "Submitting…";

  const visibleTotal = useMemo(() => countVisibleSteps(formData), [formData]);
  const visibleIndex = useMemo(
    () => visibleStepIndex(currentStep, formData),
    [currentStep, formData]
  );
  const stepMeta = STEPS[currentStep - 1];
  const canSkipCurrent = Boolean(stepMeta?.canSkip);

  const value = useMemo(
    () => ({
      formData,
      updateFormData,
      currentStep,
      setCurrentStep,
      editFromReview,
      editingFromReview,
      goNext,
      isAdvancingStep,
      goBack,
      skipForward,
      isSubmitting,
      savingDraft,
      loadingDraft,
      providerProfileExists,
      continueToApp,
      submitLabel,
      submitBusyLabel,
      submit,
      visibleTotal,
      visibleIndex,
      stepMeta,
      canSkipCurrent,
    }),
    [
      formData,
      updateFormData,
      currentStep,
      setCurrentStep,
      editFromReview,
      editingFromReview,
      goNext,
      isAdvancingStep,
      goBack,
      skipForward,
      isSubmitting,
      savingDraft,
      loadingDraft,
      providerProfileExists,
      continueToApp,
      submitLabel,
      submitBusyLabel,
      submit,
      visibleTotal,
      visibleIndex,
      stepMeta,
      canSkipCurrent,
    ]
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useOnboardingWizard() {
  const c = useContext(Ctx);
  if (!c) throw new Error("useOnboardingWizard must be used within OnboardingWizardProvider");
  return c;
}
