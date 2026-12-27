import type { ExpoRouter } from "@/types/expo-router";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { api } from "@/lib/api-client";
import { clearPortalCache, setCachedPortal } from "@/lib/portal-cache";
import { getBackendUrl } from "@/config/public-env";
import type { OnboardingFormData } from "./types";
import { setBiometricPromptPending } from "@/lib/biometric-setup-prompt";
import type { InAppPaystackResult } from "@/hooks/useInAppPaystackCheckout";
import { verifyPaystackWithRetry } from "@/lib/payments/verifyPaystackWithRetry";
import { parseOnlineCheckoutReturnUrl } from "@/lib/payments/onlineCheckoutReturn";
import {
  getSubscriptionPaystackReturnUrl,
  getSubscriptionPaymentReturnDeepLink,
  matchesSubscriptionPaystackReturnUrl,
  pollSubscriptionProvisioned,
} from "@/lib/payments/providerPaystackReturn";
import {
  resolveSubscriptionPlanIdForCheckout,
  startPaidSubscriptionCheckout,
  type BillingPeriod,
} from "@/lib/subscription/start-paid-checkout";
import { startAppleSubscriptionCheckout } from "@/lib/subscription/start-apple-subscription-checkout";
import { shouldUseAppleIap } from "@/lib/iap/platform";
import { persistActiveProviderOrgHint } from "@/lib/active-provider-api-hint";
import { alertAfterSheetsHidden } from "@/lib/after-modal-settled";

/** Post-wizard setup hub (checklist), not identity verification. */
export const POST_ONBOARDING_ROUTE = "/(app)/onboarding" as const;

type WaitForCheckout = (
  url: string,
  options: {
    matchSuccess: (u: string) => boolean;
    matchCancel?: (u: string) => boolean;
    title?: string;
    returnUrl?: string;
  },
) => Promise<InAppPaystackResult>;

function resolveBillingPeriod(
  formData: Partial<OnboardingFormData>,
  checkoutPath: string | null | undefined,
): BillingPeriod {
  if (formData.selected_billing_period === "yearly" || formData.selected_billing_period === "monthly") {
    return formData.selected_billing_period;
  }
  if (!checkoutPath) return "monthly";
  try {
    const parsed = new URL(checkoutPath, "https://x.invalid");
    if (parsed.searchParams.get("billing_period") === "yearly") return "yearly";
  } catch {
    /* ignore */
  }
  return "monthly";
}

const LOCAL_DRAFT_KEY = "beautonomi_provider_onboarding_draft_local";
const ONBOARDING_CHECKOUT_PENDING_KEY = "beautonomi_provider_onboarding_checkout_pending";
const ONBOARDING_CHECKOUT_PENDING_TTL_MS = 2 * 60 * 60 * 1000;

type PendingOnboardingCheckout = {
  reference?: string;
  orderId?: string | null;
  createdAt: number;
};

async function savePendingOnboardingCheckout(payload: {
  reference?: string;
  orderId?: string | null;
}): Promise<void> {
  try {
    const pending: PendingOnboardingCheckout = {
      reference: payload.reference?.trim() || undefined,
      orderId: payload.orderId ?? null,
      createdAt: Date.now(),
    };
    await AsyncStorage.setItem(ONBOARDING_CHECKOUT_PENDING_KEY, JSON.stringify(pending));
  } catch {
    /* ignore */
  }
}

async function clearPendingOnboardingCheckout(): Promise<void> {
  try {
    await AsyncStorage.removeItem(ONBOARDING_CHECKOUT_PENDING_KEY);
  } catch {
    /* ignore */
  }
}

async function readPendingOnboardingCheckout(): Promise<PendingOnboardingCheckout | null> {
  try {
    const raw = await AsyncStorage.getItem(ONBOARDING_CHECKOUT_PENDING_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PendingOnboardingCheckout;
    if (!parsed || typeof parsed !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}

async function completeCheckoutAfterReturn(options: {
  result: InAppPaystackResult;
  reference?: string | null;
  orderId?: string | null;
  router: ExpoRouter;
}): Promise<boolean> {
  const { result, reference: initialReference, orderId, router } = options;

  if (result.outcome === "start_failed") {
    alertAfterSheetsHidden(
      "Payment unavailable",
      "We couldn't open secure checkout. Please try again from Settings.",
      [
        {
          text: "Open subscription",
          onPress: () => router.replace("/(app)/(tabs)/more/settings/subscription" as never),
        },
        { text: "Continue to app", style: "cancel", onPress: () => router.replace(POST_ONBOARDING_ROUTE as never) },
      ],
    );
    return false;
  }

  if (result.outcome === "cancel") {
    if (initialReference?.trim()) {
      void verifyPaystackWithRetry(initialReference.trim(), {
        redirectStatus: "cancelled",
        maxAttempts: 1,
      });
    }
    await clearPendingOnboardingCheckout();
    const { trackProviderCheckoutFunnelClient } = await import(
      "@/lib/subscription/track-checkout-funnel"
    );
    trackProviderCheckoutFunnelClient("provider_checkout_abandoned", {
      source: "onboarding_checkout",
      platform: "mobile",
    });
    alertAfterSheetsHidden(
      "Payment cancelled",
      "No charge was made. Complete your subscription any time from Settings.",
      [
        {
          text: "Open subscription",
          onPress: () => router.replace("/(app)/(tabs)/more/settings/subscription" as never),
        },
        {
          text: "Continue to app",
          style: "cancel",
          onPress: () => router.replace(POST_ONBOARDING_ROUTE as never),
        },
      ],
    );
    return false;
  }

  const isClosed = result.outcome === "closed";
  if (result.outcome !== "success" && !isClosed) {
    return false;
  }

  let reference = initialReference?.trim() || null;
  let checkoutSessionId: string | null = null;
  let flutterwaveTransactionId: string | null = null;
  if (result.outcome === "success" && result.url) {
    if (matchesSubscriptionPaystackReturnUrl(result.url, { cancelled: true })) {
      const cancelRef = parseOnlineCheckoutReturnUrl(result.url).reference || initialReference;
      if (cancelRef?.trim()) {
        void verifyPaystackWithRetry(cancelRef.trim(), { redirectStatus: "cancelled", maxAttempts: 1 });
      }
      await clearPendingOnboardingCheckout();
      alertAfterSheetsHidden(
        "Payment not completed",
        "Something went wrong. Complete your subscription any time from Settings.",
        [
          {
            text: "Open subscription",
            onPress: () => router.replace("/(app)/(tabs)/more/settings/subscription" as never),
          },
          {
            text: "Continue to app",
            style: "cancel",
            onPress: () => router.replace(POST_ONBOARDING_ROUTE as never),
          },
        ],
      );
      return false;
    }
    const parsed = parseOnlineCheckoutReturnUrl(result.url);
    if (parsed.reference) reference = parsed.reference;
    checkoutSessionId = parsed.sessionId;
    flutterwaveTransactionId = parsed.transactionId;
  }

  const verifyResult = reference
    ? await verifyPaystackWithRetry(reference, {
        sessionId: checkoutSessionId,
        transactionId: flutterwaveTransactionId,
      })
    : null;
  if (verifyResult?.status === "failed") {
    alertAfterSheetsHidden(
      "Payment not completed",
      verifyResult.errorMessage || "Something went wrong. Complete your subscription any time from Settings.",
      [
        {
          text: "Open subscription",
          onPress: () => router.replace("/(app)/(tabs)/more/settings/subscription" as never),
        },
        {
          text: "Continue to app",
          style: "cancel",
          onPress: () => router.replace(POST_ONBOARDING_ROUTE as never),
        },
      ],
    );
    return false;
  }

  const pollResult = await pollSubscriptionProvisioned({
    orderId: orderId ?? null,
    maxAttempts: 6,
    delayMs: 1500,
  });
  await clearPendingOnboardingCheckout();
  if (pollResult.state !== "provisioned") {
    const { setSubscriptionActivationPending } = await import(
      "@/lib/subscription/subscription-activation-pending"
    );
    await setSubscriptionActivationPending();
  }
  router.replace(POST_ONBOARDING_ROUTE as never);
  return true;
}

export async function resumePendingOnboardingCheckout(router: ExpoRouter): Promise<boolean> {
  const pending = await readPendingOnboardingCheckout();
  if (!pending?.reference?.trim()) return false;
  if (Date.now() - (pending.createdAt ?? 0) > ONBOARDING_CHECKOUT_PENDING_TTL_MS) {
    await clearPendingOnboardingCheckout();
    return false;
  }

  const verifyResult = await verifyPaystackWithRetry(pending.reference.trim());
  if (verifyResult?.status === "failed") {
    await clearPendingOnboardingCheckout();
    return false;
  }

  await pollSubscriptionProvisioned({
    orderId: pending.orderId ?? null,
    maxAttempts: 6,
    delayMs: 1500,
  });
  await clearPendingOnboardingCheckout();
  router.replace(POST_ONBOARDING_ROUTE as never);
  return true;
}

export interface OnboardingCompletionData {
  message?: string;
  provider?: { id?: string } | null;
  subscription_endpoint?: string | null;
  selected_plan_id?: string | null;
  selected_subscription_plan_id?: string | null;
  selected_plan_is_free?: boolean;
  requires_checkout?: boolean;
  checkout_path?: string | null;
  already_completed?: boolean;
  subscription_active?: boolean;
}

type PlanRow = { id: string; is_free?: boolean };

function requiresCheckoutFromCompletion(data: OnboardingCompletionData | null | undefined): boolean {
  if (!data) return false;
  return data.requires_checkout ?? Boolean(data.subscription_endpoint);
}

async function refreshProviderPortal(userId: string | undefined): Promise<void> {
  if (!userId?.trim()) return;
  const portalRes = await api.get<{ portal?: string; role?: string; provider_status?: string }>(
    "/api/me/portal",
  );
  const portal = portalRes.data?.portal?.trim();
  if (portal === "provider" || portal === "admin") {
    setCachedPortal(userId, portal);
    return;
  }
  const role = portalRes.data?.role;
  const status = portalRes.data?.provider_status;
  if (
    role === "provider_owner" ||
    role === "provider_staff" ||
    (role === "provider_onboarding" && (status === "active" || status === "pending_approval"))
  ) {
    setCachedPortal(userId, "provider");
  }
}

/**
 * When the server body is unavailable (timeout), infer checkout need without
 * opening checkout for free plans.
 */
export async function resolveCheckoutFlagsForRecovery(
  formData: Partial<OnboardingFormData>,
): Promise<Pick<OnboardingCompletionData, "requires_checkout" | "selected_plan_id" | "selected_plan_is_free">> {
  const selectedPlanId = formData.selected_plan_id ?? null;

  const subRes = await api.get<{ subscription?: { status?: string } | null; is_free?: boolean }>(
    "/api/provider/subscription",
  );
  if (!subRes.error && subRes.data?.subscription?.status === "active") {
    return {
      selected_plan_id: selectedPlanId,
      selected_plan_is_free: subRes.data.is_free ?? false,
      requires_checkout: false,
    };
  }

  if (formData.selected_plan_is_free === true) {
    return {
      selected_plan_id: selectedPlanId,
      selected_plan_is_free: true,
      requires_checkout: false,
    };
  }

  if (selectedPlanId) {
    const plansRes = await api.get<PlanRow[] | { data?: PlanRow[]; plans?: PlanRow[] }>(
      "/api/public/pricing/plans",
    );
    const raw = plansRes.data;
    const list = Array.isArray(raw)
      ? raw
      : raw && typeof raw === "object" && Array.isArray((raw as { data?: PlanRow[] }).data)
        ? (raw as { data: PlanRow[] }).data
        : raw && typeof raw === "object" && Array.isArray((raw as { plans?: PlanRow[] }).plans)
          ? (raw as { plans: PlanRow[] }).plans
          : [];
    const match = list.find((p) => p.id === selectedPlanId);
    if (match?.is_free) {
      return {
        selected_plan_id: selectedPlanId,
        selected_plan_is_free: true,
        requires_checkout: false,
      };
    }
    if (match && !match.is_free) {
      return {
        selected_plan_id: selectedPlanId,
        selected_plan_is_free: false,
        requires_checkout: true,
      };
    }
  }

  const billingPeriod = formData.selected_billing_period;
  const paidPeriodSelected = billingPeriod === "monthly" || billingPeriod === "yearly";
  if (formData.selected_plan_is_free === false || paidPeriodSelected) {
    return {
      selected_plan_id: selectedPlanId,
      selected_plan_is_free: false,
      requires_checkout: true,
    };
  }

  return {
    selected_plan_id: selectedPlanId,
    selected_plan_is_free: false,
    requires_checkout: false,
  };
}

export async function finalizeOnboardingSuccess(options: {
  data: OnboardingCompletionData | null;
  formData: Partial<OnboardingFormData>;
  router: ExpoRouter;
  refreshProvider: () => Promise<void>;
  userId?: string | null;
  showSuccessAlert?: boolean;
  /**
   * Passed from a React component via `useInAppPaystackCheckout().waitForCheckout`.
   * When provided, paid-plan checkout runs natively (Bearer-authenticated) instead
   * of opening an unauthenticated WebView that would 401 and redirect to login.
   */
  waitForCheckout?: WaitForCheckout;
}): Promise<void> {
  const { data, formData, router, refreshProvider, userId, showSuccessAlert = true, waitForCheckout } = options;

  try {
    await AsyncStorage.removeItem(LOCAL_DRAFT_KEY);
  } catch {
    /* ignore */
  }

  clearPortalCache();
  const newProviderId = data?.provider?.id?.trim();
  if (newProviderId) {
    await persistActiveProviderOrgHint(userId, newProviderId);
  }
  await refreshProvider();
  await refreshProviderPortal(userId ?? undefined);

  const requiresCheckout = requiresCheckoutFromCompletion(data);
  const planId = data?.selected_plan_id ?? formData.selected_plan_id;

  if (userId?.trim()) {
    await setBiometricPromptPending(userId.trim());
  }

  // Only enter Paystack checkout for paid plans. Free plans have requiresCheckout=false
  // from the server, but guard explicitly on selected_plan_is_free as a safety net.
  const selectedPlanIsFree =
    data?.selected_plan_is_free ?? formData.selected_plan_is_free ?? false;
  if (planId && requiresCheckout && !selectedPlanIsFree) {
    // Native path: call the API directly with the provider's Bearer token.
    // This replaces the old unauthenticated WebView which caused a 401 → login redirect.
    if (waitForCheckout) {
      const billingPeriod = resolveBillingPeriod(formData, data?.checkout_path);
      try {
        const subscriptionPlanId = await resolveSubscriptionPlanIdForCheckout({
          selectedSubscriptionPlanId: data?.selected_subscription_plan_id,
          pricingPlanId: planId,
        });

        if (!subscriptionPlanId) {
          alertAfterSheetsHidden(
            "Checkout failed",
            "This plan is not linked to a subscription yet. Complete checkout from Settings or contact support.",
            [
              {
                text: "Open subscription",
                onPress: () =>
                  router.replace("/(app)/(tabs)/more/settings/subscription" as never),
              },
              { text: "Skip for now", style: "cancel", onPress: () => router.replace(POST_ONBOARDING_ROUTE as never) },
            ],
          );
          return;
        }

        if (shouldUseAppleIap()) {
          const subEligibility = await api.get<{
            ios_purchase_eligible?: boolean;
            ios_purchase_eligible_reason?: string | null;
          }>("/api/provider/subscription");
          if (
            !subEligibility.error &&
            subEligibility.data?.ios_purchase_eligible === false
          ) {
            alertAfterSheetsHidden(
              "Checkout unavailable",
              subEligibility.data.ios_purchase_eligible_reason?.trim() ||
                "This subscription must be managed outside the App Store for your account.",
              [
                {
                  text: "Open subscription",
                  onPress: () =>
                    router.replace("/(app)/(tabs)/more/settings/subscription" as never),
                },
                {
                  text: "Skip for now",
                  style: "cancel",
                  onPress: () => router.replace(POST_ONBOARDING_ROUTE as never),
                },
              ],
            );
            return;
          }

          const plansRes = await api.get<
            Array<{ plan_id: string; billing_period: string; apple_product_id?: string | null }>
          >("/api/provider/subscription/plans");
          let providerId = newProviderId;
          if (!providerId) {
            const profileRes = await api.get<{ id?: string }>("/api/provider/profile");
            providerId = profileRes.data?.id?.trim();
          }
          const planOption = plansRes.data?.find(
            (p) => p.plan_id === subscriptionPlanId && p.billing_period === billingPeriod,
          );
          if (!providerId || !planOption?.apple_product_id) {
            alertAfterSheetsHidden(
              "Checkout failed",
              "This plan is not available as an App Store purchase yet. Complete checkout from Subscription in the app — iOS cannot use web billing.",
              [
                {
                  text: "Open subscription",
                  onPress: () =>
                    router.replace("/(app)/(tabs)/more/settings/subscription" as never),
                },
                {
                  text: "Skip for now",
                  style: "cancel",
                  onPress: () => router.replace(POST_ONBOARDING_ROUTE as never),
                },
              ],
            );
            return;
          }
          const appleCheckout = await startAppleSubscriptionCheckout({
            subscriptionPlanId,
            billingPeriod,
            appleProductId: planOption.apple_product_id,
            providerId,
          });
          if (appleCheckout.ok) {
            router.replace(POST_ONBOARDING_ROUTE as never);
            return;
          }
          if (appleCheckout.cancelled) {
            const { trackProviderCheckoutFunnelClient: trackAbandon } = await import(
              "@/lib/subscription/track-checkout-funnel"
            );
            trackAbandon("provider_checkout_abandoned", {
              source: "onboarding_iap",
              platform: "ios",
              gateway: "apple",
            });
            alertAfterSheetsHidden(
              "Payment cancelled",
              "No charge was made. Complete your subscription any time from Settings.",
              [
                {
                  text: "Open subscription",
                  onPress: () =>
                    router.replace("/(app)/(tabs)/more/settings/subscription" as never),
                },
                {
                  text: "Continue to app",
                  style: "cancel",
                  onPress: () => router.replace(POST_ONBOARDING_ROUTE as never),
                },
              ],
            );
            return;
          }
          if (!appleCheckout.ok) {
            alertAfterSheetsHidden(
              "Checkout failed",
              appleCheckout.error || "Unable to complete App Store subscription.",
              [
                {
                  text: "Open subscription",
                  onPress: () =>
                    router.replace("/(app)/(tabs)/more/settings/subscription" as never),
                },
                {
                  text: "Skip for now",
                  style: "cancel",
                  onPress: () => router.replace(POST_ONBOARDING_ROUTE as never),
                },
              ],
            );
          }
          return;
        }

        const checkoutStart = await startPaidSubscriptionCheckout({
          subscriptionPlanId,
          billingPeriod,
          inApp: true,
        });

        if (!checkoutStart.ok) {
          if (checkoutStart.errorCode === "CONFLICT" || checkoutStart.status === 409) {
            router.replace(POST_ONBOARDING_ROUTE as never);
            return;
          }
          alertAfterSheetsHidden(
            "Checkout failed",
            checkoutStart.error || "Unable to start subscription checkout. You can complete it from Settings.",
            [
              {
                text: "Open subscription",
                onPress: () =>
                  router.replace("/(app)/(tabs)/more/settings/subscription" as never),
              },
              { text: "Skip for now", style: "cancel", onPress: () => router.replace(POST_ONBOARDING_ROUTE as never) },
            ],
          );
          return;
        }

        if (checkoutStart.alreadyActive) {
          router.replace(POST_ONBOARDING_ROUTE as never);
          return;
        }

        await savePendingOnboardingCheckout({
          reference: checkoutStart.reference,
          orderId: checkoutStart.orderId ?? null,
        });

        const subscriptionReturnUrl = getSubscriptionPaymentReturnDeepLink();
        const result = await waitForCheckout(checkoutStart.authorizationUrl, {
          returnUrl: subscriptionReturnUrl,
          matchSuccess: (u) => matchesSubscriptionPaystackReturnUrl(u, { success: true }),
          matchCancel: (u) => matchesSubscriptionPaystackReturnUrl(u, { cancelled: true }),
        });

        await completeCheckoutAfterReturn({
          result,
          reference: checkoutStart.reference ?? null,
          orderId: checkoutStart.orderId ?? null,
          router,
        });
      } catch (e) {
        alertAfterSheetsHidden(
          "Checkout failed",
          e instanceof Error ? e.message : "Unable to start checkout.",
          [
            {
              text: "Open subscription settings",
              onPress: () =>
                router.replace("/(app)/(tabs)/more/settings/subscription" as never),
            },
            { text: "Skip for now", style: "cancel", onPress: () => router.replace(POST_ONBOARDING_ROUTE as never) },
          ],
        );
      }
      return;
    }

    if (shouldUseAppleIap()) {
      alertAfterSheetsHidden(
        "Checkout unavailable",
        "Complete your subscription from Subscription in the app. Web checkout is not available on iPhone.",
        [
          {
            text: "Open subscription",
            onPress: () =>
              router.replace("/(app)/(tabs)/more/settings/subscription" as never),
          },
          {
            text: "Skip for now",
            style: "cancel",
            onPress: () => router.replace(POST_ONBOARDING_ROUTE as never),
          },
        ],
      );
      return;
    }

    // Fallback: open the web checkout page via WebView. Only reached when
    // waitForCheckout is not passed (e.g. in unit tests / non-React contexts).
    const base = (getBackendUrl() || "").replace(/\/$/, "");
    if (!base) {
      alertAfterSheetsHidden(
        "Couldn't open payment page",
        "We saved your profile, but we can't open the secure payment page from this build. Please open Beautonomi in your browser to complete payment, or contact support.",
        [
          {
            text: "Open subscription settings",
            onPress: () => {
              router.replace("/(app)/(tabs)/more/settings/subscription" as never);
            },
          },
        ],
      );
      return;
    }

    const billingPeriod = resolveBillingPeriod(formData, data?.checkout_path);
    const checkoutPath =
      data?.checkout_path ||
      `/provider/subscription-checkout?planId=${encodeURIComponent(planId)}`;
    const separator = checkoutPath.includes("?") ? "&" : "?";
    const url = `${base}${checkoutPath}${separator}billing_period=${billingPeriod}&in_app=1&return_to=dashboard`;
    router.replace({
      pathname: "/(app)/(tabs)/more/in-app-browser",
      params: {
        url: encodeURIComponent(url),
        title: "Complete subscription",
        returnTo: "onboarding",
      },
    } as never);
    return;
  }

  if (showSuccessAlert && data?.selected_plan_is_free && formData.selected_plan_name) {
    alertAfterSheetsHidden(
      "You're all set",
      `You're on ${formData.selected_plan_name} — ready to go.`,
      [{ text: "Continue", onPress: () => router.replace(POST_ONBOARDING_ROUTE as never) }],
    );
    return;
  }

  router.replace(POST_ONBOARDING_ROUTE as never);
}

export async function probeProviderProfileExists(): Promise<boolean> {
  const res = await api.get<{
    memberships?: Array<{ relationship?: string }>;
  }>("/api/provider/memberships");
  if (res.error || !Array.isArray(res.data?.memberships)) {
    return false;
  }
  return res.data.memberships.some((m) => m.relationship === "owner");
}
