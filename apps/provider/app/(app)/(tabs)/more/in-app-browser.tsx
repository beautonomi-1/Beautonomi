/**
 * In-app WebView for provider dashboard / payment / receipt URLs.
 * Route: (app)/(tabs)/more/in-app-browser?url=<encoded>&title=<encoded>
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  View,
  Text,
  ActivityIndicator,
  TouchableOpacity,
  StyleSheet,
  Platform,
} from "react-native";
import { openUrlAfterSheetsHidden } from "@/lib/after-modal-settled";
import { WebView } from "react-native-webview";
import type { WebViewMessageEvent } from "react-native-webview";
import { useRouter, useLocalSearchParams } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { LinearGradient } from "expo-linear-gradient";
import { SafeAreaView } from "react-native-safe-area-context";
import { useTranslation } from "@beautonomi/i18n";
import { Colors } from "@/constants/colors";
import { api } from "@/lib/api-client";
import { inAppWebViewUserAgentProps } from "@/config/public-env";
import { useConfigBundle } from "@/providers/ConfigBundleProvider";
import { verificationPolicyFromBundle } from "@/lib/verification/policy";
import { isAllowedInAppWebViewUrl, getWebViewOriginWhitelist } from "@/lib/webview-allowlist";
import { DirectionalIcon } from "@/components/ui/DirectionalIcon";
import { POST_ONBOARDING_ROUTE } from "@/features/provider-onboarding/finalize-onboarding";

export default function InAppBrowserScreen() {
  const { t } = useTranslation();
  const ib = useCallback(
    (key: string, opts?: Record<string, unknown>) =>
      t(`provider.mobile.screens.inAppBrowser.${key}`, opts) as string,
    [t],
  );
  const router = useRouter();
  const { bundle } = useConfigBundle();
  const verificationRequired = verificationPolicyFromBundle(bundle).required_for_providers;
  const params = useLocalSearchParams<{ url?: string; title?: string; returnTo?: string }>();
  const rawUrl = params.url ? decodeURIComponent(params.url) : "";
  const displayTitle = params.title ? decodeURIComponent(params.title) : ib("defaultTitle");
  // Optional post-success destination passed by the caller (e.g. the onboarding
  // wizard sends "onboarding" so paid checkout lands on the setup hub checklist).
  const screenReturnTo = typeof params.returnTo === "string" ? params.returnTo : undefined;

  const [error, setError] = useState<string | null>(null);
  const [paymentResult, setPaymentResult] = useState<{
    status: "success" | "pending" | "failed";
    title: string;
    message: string;
    returnToDashboard?: boolean;
    /** Optional post-success destination, e.g. "verify-identity". */
    returnTo?: string;
  } | null>(null);

  const onWebMessage = useCallback((e: WebViewMessageEvent) => {
    try {
      const raw = JSON.parse(e.nativeEvent.data) as {
        type?: string;
        status?: string;
        message?: string;
        order_id?: string | null;
        return_to?: string;
      };
      // Ads budget: `/provider/settings/ads/payment-return` posts BEAUTONOMI_ADS_PAYMENT_DONE.
      // Provider subscription / renew / initialize-payment: Paystack callback lands on
      // `/provider/subscription?payment_success=true&in_app=1`, which posts subscription status
      // (see apps/web `provider/subscription/page.tsx`) so the shell can pop back to native UI.
      if (raw?.type === "BEAUTONOMI_ADS_PAYMENT_DONE") {
        const isCancelled = raw.status === "cancelled";
        if (isCancelled && raw.order_id) {
          void api.post(`/api/provider/ads/budget-orders/${encodeURIComponent(raw.order_id)}/abandon`, {});
        }
        const status: "success" | "pending" | "failed" =
          raw.status === "pending"
            ? "pending"
            : raw.status === "failed" || isCancelled
              ? "failed"
              : "success";
        Haptics.notificationAsync(
          status === "failed"
            ? Haptics.NotificationFeedbackType.Error
            : status === "pending"
              ? Haptics.NotificationFeedbackType.Warning
              : Haptics.NotificationFeedbackType.Success
        );
        setPaymentResult({
          status,
          title:
            status === "success"
              ? ib("adPaymentComplete")
              : status === "pending"
                ? ib("paymentSyncing")
                : isCancelled
                  ? ib("paymentCancelled")
                  : ib("paymentNotCompleted"),
          message:
            raw.message ||
            (status === "success"
              ? ib("adPaymentSuccess")
              : status === "pending"
                ? ib("adPaymentPending")
                : isCancelled
                  ? ib("adPaymentCancelled")
                  : ib("adPaymentFailed")),
        });
        return;
      }
      if (raw?.type === "BEAUTONOMI_TERMINAL_PAYMENT_DONE") {
        const isCancelled = raw.status === "cancelled";
        const status: "success" | "pending" | "failed" =
          raw.status === "pending"
            ? "pending"
            : raw.status === "failed" || isCancelled
              ? "failed"
              : "success";
        Haptics.notificationAsync(
          status === "failed"
            ? Haptics.NotificationFeedbackType.Error
            : status === "pending"
              ? Haptics.NotificationFeedbackType.Warning
              : Haptics.NotificationFeedbackType.Success,
        );
        setPaymentResult({
          status,
          title:
            status === "success"
              ? ib("terminalOrderPaid")
              : status === "pending"
                ? ib("paymentSyncing")
                : isCancelled
                  ? ib("paymentCancelled")
                  : ib("paymentNotCompleted"),
          message:
            raw.message ||
            (status === "success"
              ? ib("terminalPaymentSuccess")
              : status === "pending"
                ? ib("terminalPaymentPending")
                : isCancelled
                  ? ib("terminalPaymentCancelled")
                  : ib("terminalPaymentFailed")),
        });
        return;
      }
      if (raw?.type === "subscription_success") {
        // Prefer the caller-supplied screen destination (e.g. onboarding hub)
        // over the web-echoed return_to.
        const returnTo = screenReturnTo ?? raw.return_to;
        const returnToOnboarding = returnTo === "onboarding";
        const returnToVerify = returnTo === "verify-identity";
        const returnToDashboard = returnTo === "dashboard" || returnToVerify;
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
        setPaymentResult({
          status: "success",
          title:
            returnToOnboarding || returnToDashboard
              ? ib("readyToLaunch")
              : ib("subscriptionPaymentComplete"),
          message: returnToOnboarding
            ? ib("continueToSetupHub")
            : returnToVerify
              ? verificationRequired
                ? ib("verifyIdentityRequired")
                : ib("verifyIdentityOptional")
              : returnToDashboard
                ? ib("continueToDashboard")
                : ib("returnToSubscription"),
          returnToDashboard,
          returnTo,
        });
        return;
      }
      if (raw?.type === "subscription_failed") {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
        setPaymentResult({
          status: "failed",
          title: ib("paymentNotCompleted"),
          message: ib("subscriptionPaymentFailed"),
        });
        return;
      }
      if (raw?.type === "subscription_pending") {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
        setPaymentResult({
          status: "pending",
          title: ib("paymentSyncing"),
          message: raw.message || ib("subscriptionPaymentPending"),
        });
        return;
      }
      if (raw?.type === "subscription_cancelled") {
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
        setPaymentResult({
          status: "failed",
          title: ib("paymentCancelled"),
          message: ib("subscriptionPaymentCancelled"),
        });
      }
    } catch {
      // ignore non-JSON messages
    }
  }, [ib, screenReturnTo, verificationRequired]);

  const isValid = rawUrl.startsWith("https://") || rawUrl.startsWith("http://");
  const isAllowlisted = isValid && isAllowedInAppWebViewUrl(rawUrl);
  const redirectedRef = useRef(false);

  useEffect(() => {
    if (!rawUrl || !isValid || isAllowlisted || redirectedRef.current) return;
    redirectedRef.current = true;
    openUrlAfterSheetsHidden(rawUrl).catch(() => {});
    router.back();
  }, [rawUrl, isValid, isAllowlisted, router]);

  const openExternally = useCallback(() => {
    if (!rawUrl || !isValid) return;
    openUrlAfterSheetsHidden(rawUrl).catch(() => {});
  }, [rawUrl, isValid]);

  if (!rawUrl || !isValid) {
    return (
      <SafeAreaView style={styles.container} edges={["top", "bottom"]}>
        <View style={styles.header}>
          <TouchableOpacity
            onPress={() => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              router.back();
            }}
            style={styles.backBtn}
            accessibilityLabel={ib("goBackA11y")}
            accessibilityRole="button"
          >
            <DirectionalIcon name="arrow-back" size={24} color={Colors.primary} />
          </TouchableOpacity>
          <Text style={styles.headerTitle} numberOfLines={1}>
            {displayTitle}
          </Text>
        </View>
        <View style={styles.centered}>
          <Text style={styles.errorText}>{ib("invalidLink")}</Text>
          <TouchableOpacity
            onPress={() => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              router.back();
            }}
            style={styles.backLink}
          >
            <Text style={styles.backLinkText}>{ib("goBack")}</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  if (!isAllowlisted) {
    return (
      <SafeAreaView style={styles.container} edges={["top", "bottom"]}>
        <View style={styles.header}>
          <TouchableOpacity
            onPress={() => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              router.back();
            }}
            style={styles.backBtn}
            accessibilityLabel={ib("goBackA11y")}
            accessibilityRole="button"
          >
            <DirectionalIcon name="arrow-back" size={24} color={Colors.primary} />
          </TouchableOpacity>
          <Text style={styles.headerTitle} numberOfLines={1}>
            {displayTitle}
          </Text>
        </View>
        <View style={styles.centered}>
          <ActivityIndicator size="large" color={Colors.primary} />
          <Text style={[styles.errorText, { marginTop: 16 }]}>{ib("openingInBrowser")}</Text>
        </View>
      </SafeAreaView>
    );
  }

  // Expo web: no native WebView parity for all flows; open system browser.
  if (Platform.OS === "web") {
    return (
      <SafeAreaView style={styles.container} edges={["top", "bottom"]}>
        <View style={styles.header}>
          <TouchableOpacity
            onPress={() => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              router.back();
            }}
            style={styles.backBtn}
            accessibilityLabel={ib("goBackA11y")}
            accessibilityRole="button"
          >
            <DirectionalIcon name="arrow-back" size={24} color={Colors.primary} />
          </TouchableOpacity>
          <Text style={styles.headerTitle} numberOfLines={1}>
            {displayTitle}
          </Text>
        </View>
        <View style={styles.centered}>
          <Text style={styles.errorText}>
            {ib("webPreview")}
          </Text>
          <TouchableOpacity
            onPress={() => {
              Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
              openExternally();
            }}
            style={styles.backLink}
          >
            <Text style={styles.backLinkText}>{ib("openLink")}</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.container} edges={["top"]}>
      <View style={styles.header}>
        <TouchableOpacity
          onPress={() => {
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            router.back();
          }}
          style={styles.backBtn}
          accessibilityLabel={ib("goBackA11y")}
          accessibilityRole="button"
        >
          <DirectionalIcon name="arrow-back" size={24} color={Colors.primary} />
        </TouchableOpacity>
        <Text style={styles.headerTitle} numberOfLines={1}>
          {displayTitle}
        </Text>
        <TouchableOpacity
          onPress={() => {
            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
            openExternally();
          }}
          style={styles.openExternalBtn}
          accessibilityLabel={ib("openExternalA11y")}
          accessibilityRole="button"
        >
          <Ionicons name="open-outline" size={22} color={Colors.gray[600]} />
        </TouchableOpacity>
      </View>

      {error ? (
        <View style={styles.centered}>
          <Text style={styles.errorText}>{error}</Text>
          <TouchableOpacity
            onPress={() => {
              setError(null);
            }}
            style={styles.backLink}
          >
            <Text style={styles.backLinkText}>{ib("tryAgain")}</Text>
          </TouchableOpacity>
        </View>
      ) : paymentResult ? (
        <LinearGradient
          colors={
            paymentResult.status === "failed"
              ? ["#fff1f2", "#ffffff", "#fff7ed"]
              : paymentResult.status === "pending"
                ? ["#fffbeb", "#ffffff", "#fff7ed"]
                : ["#f0fdf4", "#ffffff", "#fdf2f8"]
          }
          style={styles.resultShell}
        >
          <View style={styles.resultCard}>
            <View
              style={[
                styles.resultIcon,
                paymentResult.status === "failed"
                  ? styles.resultIconFailed
                  : paymentResult.status === "pending"
                    ? styles.resultIconPending
                    : styles.resultIconSuccess,
              ]}
            >
              <Ionicons
                name={
                  paymentResult.status === "failed"
                    ? "close"
                    : paymentResult.status === "pending"
                      ? "time-outline"
                      : "checkmark"
                }
                size={34}
                color={Colors.white}
              />
            </View>
            <Text style={styles.resultEyebrow}>
              {paymentResult.status === "success"
                ? ib("eyebrowConfirmed")
                : paymentResult.status === "pending"
                  ? ib("eyebrowPending")
                  : ib("eyebrowActionNeeded")}
            </Text>
            <Text style={styles.resultTitle}>{paymentResult.title}</Text>
            <Text style={styles.resultMessage}>{paymentResult.message}</Text>
            <View style={styles.resultDivider} />
            <View style={styles.resultStepRow}>
              <Ionicons name="shield-checkmark-outline" size={18} color={Colors.gray[500]} />
              <Text style={styles.resultStepText}>
                {ib("paymentsVerifiedNote")}
              </Text>
            </View>
            <TouchableOpacity
              onPress={() => {
                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                if (paymentResult.status === "success") {
                  if (paymentResult.returnTo === "onboarding") {
                    router.replace(POST_ONBOARDING_ROUTE as never);
                    return;
                  }
                  if (paymentResult.returnTo === "verify-identity") {
                    router.replace("/(app)/(tabs)/more/settings/verification" as never);
                    return;
                  }
                  if (paymentResult.returnToDashboard) {
                    router.replace("/(app)/(tabs)/dashboard" as never);
                    return;
                  }
                }
                router.back();
              }}
              style={styles.resultButton}
              accessibilityLabel={ib("returnToAppA11y")}
              accessibilityRole="button"
            >
              <Text style={styles.resultButtonText}>
                {paymentResult.returnTo === "onboarding" && paymentResult.status === "success"
                  ? ib("goToSetupHub")
                  : paymentResult.returnTo === "verify-identity" && paymentResult.status === "success"
                    ? ib("continue")
                    : paymentResult.returnToDashboard && paymentResult.status === "success"
                      ? ib("goToDashboard")
                      : ib("returnToApp")}
              </Text>
              <DirectionalIcon name="arrow-forward" size={18} color={Colors.white} />
            </TouchableOpacity>
          </View>
        </LinearGradient>
      ) : (
        <WebView
          source={{ uri: rawUrl }}
          {...inAppWebViewUserAgentProps()}
          style={styles.webview}
          originWhitelist={getWebViewOriginWhitelist()}
          mediaCapturePermissionGrantType="prompt"
          allowsInlineMediaPlayback
          mediaPlaybackRequiresUserAction={false}
          onShouldStartLoadWithRequest={(request: { url: string }) => {
            const u = request.url;
            if (u.startsWith("provider://")) {
              openUrlAfterSheetsHidden(u).catch(() => {});
              return false;
            }
            if (!isAllowedInAppWebViewUrl(u)) {
              openUrlAfterSheetsHidden(u).catch(() => {});
              return false;
            }
            return true;
          }}
          onMessage={onWebMessage}
          onError={() => {
            setError(ib("couldNotLoad"));
          }}
          onHttpError={() => {
            setError(ib("pageError"));
          }}
          startInLoadingState
          setSupportMultipleWindows={false}
          allowsBackForwardNavigationGestures
          renderLoading={() => (
            <View style={styles.webviewLoading}>
              <ActivityIndicator size="large" color={Colors.primary} />
            </View>
          )}
        />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: Colors.white },
  webview: { flex: 1 },
  header: {
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 8,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: Colors.gray[200],
  },
  backBtn: { padding: 8, marginEnd: 4 },
  openExternalBtn: { padding: 8, marginStart: 4 },
  headerTitle: {
    flex: 1,
    fontSize: 17,
    fontWeight: "600",
    color: Colors.gray[900],
  },
  webviewLoading: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: Colors.white,
  },
  centered: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
  },
  errorText: { textAlign: "center", color: Colors.gray[600] },
  backLink: { marginTop: 16 },
  backLinkText: { fontSize: 14, fontWeight: "500", color: Colors.primary },
  resultShell: {
    flex: 1,
    justifyContent: "center",
    padding: 24,
  },
  resultCard: {
    borderRadius: 30,
    backgroundColor: "rgba(255,255,255,0.94)",
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: "rgba(17,24,39,0.08)",
    paddingHorizontal: 22,
    paddingVertical: 28,
    alignItems: "center",
    shadowColor: "#111827",
    shadowOffset: { width: 0, height: 18 },
    shadowOpacity: 0.12,
    shadowRadius: 28,
    elevation: 8,
  },
  resultIcon: {
    width: 76,
    height: 76,
    borderRadius: 38,
    alignItems: "center",
    justifyContent: "center",
    marginBottom: 16,
  },
  resultIconSuccess: { backgroundColor: "#16a34a" },
  resultIconPending: { backgroundColor: "#f59e0b" },
  resultIconFailed: { backgroundColor: "#dc2626" },
  resultEyebrow: {
    fontSize: 12,
    fontWeight: "800",
    color: Colors.primary,
    textTransform: "uppercase",
    letterSpacing: 0.8,
    textAlign: "center",
    marginBottom: 8,
  },
  resultTitle: {
    fontSize: 25,
    fontWeight: "800",
    color: Colors.gray[900],
    textAlign: "center",
  },
  resultMessage: {
    marginTop: 10,
    fontSize: 15,
    lineHeight: 22,
    color: Colors.gray[600],
    textAlign: "center",
  },
  resultDivider: {
    width: "100%",
    height: StyleSheet.hairlineWidth,
    backgroundColor: Colors.gray[200],
    marginVertical: 18,
  },
  resultStepRow: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    borderRadius: 16,
    backgroundColor: Colors.gray[50],
    padding: 12,
  },
  resultStepText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 17,
    color: Colors.gray[600],
  },
  resultButton: {
    marginTop: 24,
    borderRadius: 999,
    backgroundColor: Colors.primary,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 8,
    paddingHorizontal: 24,
    paddingVertical: 14,
    width: "100%",
  },
  resultButtonText: {
    color: Colors.white,
    fontSize: 15,
    fontWeight: "700",
  },
});
