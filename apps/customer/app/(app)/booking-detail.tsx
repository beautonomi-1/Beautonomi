import { useEffect, useState, useCallback, useRef, useMemo } from "react";
import { View, Text, TextInput, Linking, TouchableOpacity, ScrollView, ActivityIndicator, Pressable, Alert, Share, Platform, Modal, type ViewStyle } from "react-native";
import { KeyboardAwareScrollView } from "react-native-keyboard-controller";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { Ionicons } from "@expo/vector-icons";
import { useLocalSearchParams, Stack, router, useFocusEffect } from "expo-router";
import * as ExpoLinking from "expo-linking";
import { useAuth } from "@/providers/AuthProvider";
import { useModuleConfig } from "@/providers/ConfigBundleProvider";
import { APP_URL, getBackendUrl, withWebApiTenantHeaders } from "@/config/public-env";
import { api } from "@/lib/api-client";
import { emitNotificationBadgeRefresh } from "@/lib/notification-badge-events";
import { setActiveBookingId } from "@/lib/active-screen-context";
import { Colors } from "@/constants/colors";
import { usePaystackPayment } from "@/hooks/usePaystackPayment";
import { useInAppPaystackCheckout } from "@/hooks/useInAppPaystackCheckout";
import { useScreenTracking } from "@/hooks/useScreenTracking";
import { useResponsive } from "@/hooks/useResponsive";
import { StaticMapImage, openInMaps } from "@/components/StaticMapImage";
import { BookingLiveSyncIndicator } from "@/components/bookings/BookingLiveSyncIndicator";
import { BookingReferencePanel } from "@/components/bookings/BookingReferencePanel";
import { formatBookingLiveStageLabel } from "@/lib/booking-live-stage";
import { SafetyPanicButton } from "@/components/SafetyPanicButton";
import { Skeleton } from "@/components/Skeleton";
import { haptic } from "@/lib/haptics";
import { getApiErrorCode, getApiErrorMessage } from "@/lib/api-error";
import { hasSupabaseAccessToken, pushLoginWithReturnTo, redirectLoginIfAuthRequired } from "@/lib/customer-auth-routing";
import { supabase } from "@/lib/supabase/client";
import { nextRealtimeTopic } from "@/lib/supabase/realtime-topic";
import { downloadPdf } from "@/lib/pdf-file";
import { shareCustomerBookingReceipt } from "@/lib/share-receipt";
import { trackAdditionalChargePaid, trackBookingCancelled } from "@/lib/analytics";
import * as FileSystem from "expo-file-system/legacy";
import * as Clipboard from "expo-clipboard";
import { getTenantDefaultCurrency } from "@/lib/config-bundle";
import {
  subtractMoney,
  addMoney,
  formatMoney,
  multiplyMoney,
  normalizeTipPercentPresets,
  percentOf,
  roundCurrency,
  bookingAddonLineLabel,
  bookingProductLineLabel,
  collectBookingAddonLines,
  collectBookingProductLines,
  googleCalendarUrl,
  outlookCalendarUrl,
  bookingCalendarEndFromStart,
  isChargeOutstanding,
  statusToneColors,
  computeDepositDue,
  type BookingDisplayTone,
} from "@beautonomi/utils";
import { BookingStatementCard } from "@/components/booking/BookingStatementCard";
import { DeviceCalendarUserError, hasStoredDeviceCalendarEvent, removeBookingFromDeviceCalendar, saveBookingToDeviceCalendar } from "@/lib/device-calendar";
import { captureError } from "@/lib/sentry";
import { openAppSettings } from "@/lib/native-permissions";
import {
  ARRIVAL_PIN_CUSTOMER_HEADING,
  ARRIVAL_PIN_CUSTOMER_SUBTITLE,
  ARRIVAL_PIN_CUSTOMER_SUBTITLE_WITH_QR,
  ARRIVAL_QR_CUSTOMER_SUBTITLE_WITH_PIN,
  ARRIVAL_PIN_FALLBACK_LABEL,
  ARRIVAL_PIN_LENGTH_HINT,
  ARRIVAL_PIN_PLACEHOLDER,
  buildCustomerRebookParams,
  type RebookServiceLine,
  slaSettingsFromHours,
  buildCustomerTrackingSteps,
  getBookingLifecycleDisplay,
  getBookingPaymentDisplay,
  getCustomerEtaUiParts,
  isBookingArrivalVerificationActive,
  normalizeProviderTimezone,
  resolveEffectiveBookingLifecycleStatus,
  type CustomerTrackingStepKey,
} from "@beautonomi/utils";
import { pendingConfirmationSlaDisplay } from "@/lib/pending-confirmation-sla-copy";
import {
  customerLifecycleDescription,
  customerLifecycleTitle,
  customerPaymentDisplayLabel,
  customerStatusPillLabel,
} from "@/lib/customer-booking-display-labels";
import QRCode from "react-native-qrcode-svg";
import { useTranslation } from "@beautonomi/i18n";
import { BottomSheet } from "@/components/ui/BottomSheet";
import { isCancelledPaystackUrl } from "@/lib/paystack-webview-utils";
import { parseOnlineCheckoutReturnUrl } from "@/lib/payments/onlineCheckoutReturn";
import {
  getBookingPaymentCallbackAuthPrefix,
  getNativePaystackReturnUrl,
  CUSTOMER_NATIVE_PAYSTACK_PATHS,
  getCustomerPaystackAuthReturnUrl,
  matchesBookingPaymentCallbackReturnUrl,
  matchesPaystackAuthSessionReturn,
} from "@/lib/payments/customerPaystackReturn";
import { markReferenceProcessing } from "@/lib/paystack-verify-guard";
import { verifyPaystackWithRetry } from "@/lib/payments/verifyPaystackWithRetry";
import { useSavedCards } from "@/hooks/useSavedCards";
import { useOwnedGiftCards } from "@/features/gift-cards/useOwnedGiftCards";
import { OwnedGiftCardPicker } from "@/features/gift-cards/OwnedGiftCardPicker";
import { endTextAlign } from "@/lib/rtlText";
import { getTenantLocaleTag } from "@/lib/locale";

const DEFAULT_TZ = "Africa/Johannesburg";

/**
 * §Launch-audit 2026-04-18: canonicalise legacy offset-style zones
 * (e.g. "GMT+2") before handing to `toLocaleDateString`/`toLocaleTimeString`.
 * Without this the RN JS engine's `Intl` throws and we fall back to the
 * device's own clock, which was showing customers confusingly-shifted
 * times for providers with non-IANA zone values. See supabase
 * migration 511 for the database-side fix-up.
 */
function resolveBookingTimezone(tz?: string | null): string {
  return normalizeProviderTimezone(tz) ?? DEFAULT_TZ;
}

function formatDate(s: string, tz?: string | null) {
  const parsed = parseValidDate(s);
  if (!parsed) return "—";
  try {
    return parsed.toLocaleDateString(getTenantLocaleTag(), {
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
      timeZone: resolveBookingTimezone(tz),
    });
  } catch {
    return parsed.toLocaleDateString(getTenantLocaleTag(), {
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
    });
  }
}
function formatTime(s: string, tz?: string | null) {
  const parsed = parseValidDate(s);
  if (!parsed) return "—";
  try {
    return parsed.toLocaleTimeString(getTenantLocaleTag(), {
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
      timeZone: resolveBookingTimezone(tz),
    });
  } catch {
    return parsed.toLocaleTimeString(getTenantLocaleTag(), {
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    });
  }
}

function parseValidDate(value: unknown): Date | null {
  if (typeof value !== "string" || !value) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

function bookingPaymentToneColor(tone: BookingDisplayTone): string {
  return statusToneColors(tone).dot;
}

const COMPLETION_MODAL_STORAGE_KEY = "booking_completion_modal_seen_";
const RUNNING_LATE_MINUTES = [10, 15, 20, 30, 45] as const;

type CustomerLifecycleHint = "upcoming" | "late_window" | "awaiting_close_out" | "past" | null;

function isExpiredPendingBooking(booking: {
  status?: string;
  cancellation_reason?: string | null;
}): boolean {
  if (booking.status !== "cancelled") return false;
  const reason = String(booking.cancellation_reason ?? "");
  return (
    reason.includes("not confirmed in time") ||
    reason.includes("did not confirm this request before the appointment time")
  );
}

function lifecycleHintBanner(
  hint: CustomerLifecycleHint,
  bd: (key: string) => string,
): {
  title: string;
  body: string;
  backgroundColor: string;
  borderColor: string;
  icon: keyof typeof Ionicons.glyphMap;
  iconColor: string;
} | null {
  switch (hint) {
    case "late_window":
      return {
        title: bd("lifecycleLateWindowTitle"),
        body: bd("lifecycleLateWindowBody"),
        backgroundColor: "#FFFBEB",
        borderColor: "#FDE68A",
        icon: "time-outline",
        iconColor: "#D97706",
      };
    case "awaiting_close_out":
      return {
        title: bd("lifecycleAwaitingCloseOutTitle"),
        body: bd("lifecycleAwaitingCloseOutBody"),
        backgroundColor: "#F5F3FF",
        borderColor: "#DDD6FE",
        icon: "alert-circle-outline",
        iconColor: "#7C3AED",
      };
    case "past":
      return {
        title: bd("lifecyclePastTitle"),
        body: bd("lifecyclePastBody"),
        backgroundColor: "#F9FAFB",
        borderColor: "#E5E7EB",
        icon: "calendar-outline",
        iconColor: "#6B7280",
      };
    default:
      return null;
  }
}

type BookingReviewSummary = {
  id: string;
  booking_id?: string;
  rating?: number;
  comment?: string | null;
};

export default function BookingDetailScreen() {
  useScreenTracking("Booking Detail");
  const bookingParams = useLocalSearchParams<{
    id?: string | string[];
    charge_id?: string;
    focus?: string;
    refund_confirm?: string | string[];
    refund_dispute?: string | string[];
    charge_cancelled?: string | string[];
    payment_return?: string | string[];
    action?: string | string[];
  }>();
  /** Expo Router may pass `id` as a string[]; cancel/PDF must use the real UUID. */
  const id = useMemo(() => {
    const raw = bookingParams.id;
    const v = Array.isArray(raw) ? raw[0] : raw;
    return typeof v === "string" ? v.trim() : "";
  }, [bookingParams.id]);
  /** charge_id forwarded by notification deep-link to focus a specific charge */
  const chargeIdParam = useMemo(() => {
    const raw = bookingParams.charge_id;
    const v = Array.isArray(raw) ? raw[0] : raw;
    return typeof v === "string" ? v.trim() : "";
  }, [bookingParams.charge_id]);
  /** focus=additional_charge forwarded by notification deep-link */
  const focusParam = useMemo(() => {
    const raw = bookingParams.focus;
    const v = Array.isArray(raw) ? raw[0] : raw;
    return typeof v === "string" ? v.trim() : "";
  }, [bookingParams.focus]);
  const refundConfirmParam = useMemo(() => {
    const raw = bookingParams.refund_confirm;
    const v = Array.isArray(raw) ? raw[0] : raw;
    return typeof v === "string" ? v.trim() : "";
  }, [bookingParams.refund_confirm]);
  const refundDisputeParam = useMemo(() => {
    const raw = bookingParams.refund_dispute;
    const v = Array.isArray(raw) ? raw[0] : raw;
    return typeof v === "string" ? v.trim() : "";
  }, [bookingParams.refund_dispute]);
  const chargeCancelledParam = useMemo(() => {
    const raw = bookingParams.charge_cancelled;
    const v = Array.isArray(raw) ? raw[0] : raw;
    return typeof v === "string" ? v.trim() : "";
  }, [bookingParams.charge_cancelled]);
  const paymentReturnParam = useMemo(() => {
    const raw = bookingParams.payment_return;
    const v = Array.isArray(raw) ? raw[0] : raw;
    return typeof v === "string" ? v.trim() : "";
  }, [bookingParams.payment_return]);
  /** action=pay_remaining forwarded by the `/bookings/{id}/pay` App Link */
  const actionParam = useMemo(() => {
    const raw = bookingParams.action;
    const v = Array.isArray(raw) ? raw[0] : raw;
    return typeof v === "string" ? v.trim() : "";
  }, [bookingParams.action]);
  const cashRefundRespondedRef = useRef(false);
  const [cashRefundActionLoading, setCashRefundActionLoading] = useState(false);
  const { contentPadding, contentMaxWidth, isTablet } = useResponsive();
  const constraint = (isTablet || Platform.OS === "web") ? { maxWidth: contentMaxWidth, alignSelf: "center" as const, width: "100%" as const } : {};
  const { user } = useAuth();
  const { defaultCard: defaultSavedCard } = useSavedCards();
  const { t } = useTranslation();
  const errTitle = t("customer.mobile.screens.authLogin.errorTitle");
  const bd = useCallback(
    (key: string, options?: Record<string, string | number>) => {
      const fullKey = `customer.mobile.screens.bookingDetail.${key}`;
      return (options != null ? t(fullKey, options as never) : t(fullKey)) as string;
    },
    [t],
  );
  const onDemandConfig = useModuleConfig("on_demand");
  const { pay, loading: payLoading, error: payError, paystackModal } = usePaystackPayment();
  const payRemainingCheckout = useInAppPaystackCheckout();
  const [booking, setBooking] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const [icsLoading, setIcsLoading] = useState(false);
  const [nativeCalLoading, setNativeCalLoading] = useState(false);
  const [storedCalendarEvent, setStoredCalendarEvent] = useState(false);
  const [activeTab, setActiveTab] = useState<"tracking" | "receipt" | "details">("tracking");
  const [cancelReasonModalOpen, setCancelReasonModalOpen] = useState(false);
  const [cancelPreviewOpen, setCancelPreviewOpen] = useState(false);
  const [cancelPreviewLoading, setCancelPreviewLoading] = useState(false);
  const [cancelPreview, setCancelPreview] = useState<{
    currency?: string;
    expected_cancellation_fee?: number;
    expected_wallet_refund?: number;
    in_person_refund_due?: number;
    penalty_waived_reason?: string;
    is_late_cancellation?: boolean;
    refund_capped_by_paid_amount?: boolean;
    guest_shares_refunded?: number;
    group?: {
      ref_number: string | null;
      guest_count: number;
      other_bookings_cancelled: number;
      other_bookings_wallet_refund: number;
      other_bookings_cancellation_fee: number;
      other_bookings_in_person_refund_due: number;
    } | null;
  } | null>(null);
  const [cancelReasonText, setCancelReasonText] = useState("");
  const cancelPendingRef = useRef<{ version?: number } | null>(null);
  const [resendCooldownUntil, setResendCooldownUntil] = useState<number | null>(null);
  const [showFallbackInput, setShowFallbackInput] = useState(false);
  const [fallbackOtp, setFallbackOtp] = useState("");
  const [isVerifying, setIsVerifying] = useState(false);
  const [isResending, setIsResending] = useState(false);
  const [pinSecondsLeft, setPinSecondsLeft] = useState<number | null>(null);
  const [qrSecondsLeft, setQrSecondsLeft] = useState<number | null>(null);
  const [showCompletionModal, setShowCompletionModal] = useState(false);
  const [payRemainingLoading, setPayRemainingLoading] = useState(false);
  const [payAmountType, setPayAmountType] = useState<"deposit" | "full">("deposit");
  const [payRemainingUseWallet, setPayRemainingUseWallet] = useState(false);
  const [payRemainingTipAmount, setPayRemainingTipAmount] = useState(0);
  const [payRemainingGiftCode, setPayRemainingGiftCode] = useState("");
  // Stable per-mount key so a double-tap or client retry of "Pay remaining
  // balance" can't create two Paystack sessions / wallet-gift debits for the
  // same booking. The server only caches successful responses, so a genuine
  // retry after an error still proceeds normally.
  const payRemainingIdempotencyKeyRef = useRef(
    typeof crypto !== "undefined" && "randomUUID" in crypto
      ? crypto.randomUUID()
      : `pay-remaining-${Date.now()}`,
  );
  const [walletBalance, setWalletBalance] = useState(0);
  const [additionalChargePayLoadingId, setAdditionalChargePayLoadingId] = useState<string | null>(
    null,
  );
  const [additionalChargeApproveLoadingId, setAdditionalChargeApproveLoadingId] = useState<string | null>(null);
  const [additionalChargeCardLoadingId, setAdditionalChargeCardLoadingId] = useState<string | null>(null);
  const [additionalPayUseWallet, setAdditionalPayUseWallet] = useState(false);
  const [additionalPayGiftCode, setAdditionalPayGiftCode] = useState("");
  const giftPickerCurrency = booking?.currency || getTenantDefaultCurrency();
  const { cards: ownedGiftCards } = useOwnedGiftCards({
    currency: giftPickerCurrency,
    userId: user?.id,
    enabled: Boolean(user),
  });
  const [myReview, setMyReview] = useState<BookingReviewSummary | null>(null);
  const [runningLateOpen, setRunningLateOpen] = useState(false);
  const [runningLateSubmitting, setRunningLateSubmitting] = useState(false);
  const hasLoadedOnce = useRef(false);
  const [lastLiveUpdateAt, setLastLiveUpdateAt] = useState<number | null>(null);
  const referralPostedBookingIds = useRef<Set<string>>(new Set());
  const scrollViewRef = useRef<ScrollView>(null);
  const chargesSectionYRef = useRef(0);
  const focusAppliedRef = useRef(false);
  const chargeFetchAttemptedRef = useRef(false);
  const [chargeFocusFetchStatus, setChargeFocusFetchStatus] = useState<"idle" | "loading" | "done">("idle");
  const [shouldScrollToCharges, setShouldScrollToCharges] = useState(false);
  const [highlightedChargeId, setHighlightedChargeId] = useState<string | null>(null);
  /** `${bookingId}:${chargeId}` already auto-started (or skipped) from a deep link. */
  const chargeAutoPayKeyRef = useRef<string | null>(null);
  /** Booking id whose `action=pay_remaining` deep link was already consumed. */
  const payRemainingAutoStartedRef = useRef<string | null>(null);
  /** Latest pay handler; it is declared after the loading early-returns so hooks cannot reference it directly. */
  const payAdditionalChargeRef = useRef<
    ((chargeId: string, chargeAmount: number) => Promise<void>) | null
  >(null);
  const [groupPaymentSummary, setGroupPaymentSummary] = useState<{
    amount_paid: number;
    currency: string;
  } | null>(null);

  const load = useCallback(async (opts?: { silent?: boolean }) => {
    if (!id) {
      if (!opts?.silent) {
        setLoading(false);
        setError(bd("loadBookingNotFound"));
        setBooking(null);
      }
      return;
    }
    if (!opts?.silent) {
      setLoading(true);
      setError(null);
    }
    try {
      const res = await api.get<any>(`/api/me/bookings/${id}`);
      if (res.error) {
        if (!opts?.silent) {
          setError(getApiErrorMessage(res.error, bd("loadFailed")));
          setBooking(null);
        }
      } else {
        const raw = res.data as Record<string, unknown> | null | undefined;
        const row =
          raw && typeof raw === "object" && "booking" in raw && (raw as { booking?: unknown }).booking
            ? (raw as { booking: unknown }).booking
            : raw && typeof raw === "object" && "data" in raw && (raw as { data?: unknown }).data
              ? (raw as { data: unknown }).data
              : raw;
        if (row) {
          setBooking(row);
          setError(null);
          setLastLiveUpdateAt(Date.now());
        } else if (!opts?.silent) {
          setBooking(null);
          setError(bd("loadBookingNotFound"));
        }
        hasLoadedOnce.current = true;
      }
    } catch (e) {
      if (!opts?.silent) {
        setError(getApiErrorMessage(e as Error, bd("loadFailed")));
        setBooking(null);
      }
    } finally {
      if (!opts?.silent) setLoading(false);
    }
  }, [id, bd]);

  useEffect(() => {
    load();
  }, [id, load]);

  useEffect(() => {
    if (!id || Platform.OS === "web") {
      setStoredCalendarEvent(false);
      return;
    }
    let cancelled = false;
    void hasStoredDeviceCalendarEvent(id).then((has) => {
      if (!cancelled) setStoredCalendarEvent(has);
    });
    return () => {
      cancelled = true;
    };
  }, [id, booking?.scheduled_at, booking?.status]);

  const respondCashRefund = useCallback(
    async (refundId: string, action: "confirm" | "dispute") => {
      if (!id || cashRefundActionLoading) return;
      setCashRefundActionLoading(true);
      try {
        const res = await api.post(`/api/me/bookings/${id}/refunds/${refundId}/respond`, {
          action,
        });
        if (res.error) {
          Alert.alert(errTitle, getApiErrorMessage(res.error, bd("loadFailed")));
          return;
        }
        Alert.alert(
          bd("cashRefundTitle"),
          action === "dispute" ? bd("cashRefundDisputed") : bd("cashRefundConfirmed"),
        );
        await load({ silent: true });
      } finally {
        setCashRefundActionLoading(false);
      }
    },
    [id, cashRefundActionLoading, errTitle, bd, load],
  );

  useEffect(() => {
    const refundId = refundDisputeParam || refundConfirmParam;
    if (!id || !refundId || cashRefundRespondedRef.current) return;
    cashRefundRespondedRef.current = true;
    const action = refundDisputeParam ? ("dispute" as const) : ("confirm" as const);
    void respondCashRefund(refundId, action).finally(() => {
      router.setParams({ refund_confirm: undefined, refund_dispute: undefined });
    });
  }, [id, refundConfirmParam, refundDisputeParam, respondCashRefund]);

  useEffect(() => {
    const groupId = booking?.group_booking_id;
    if (!booking?.is_group_booking || !groupId) {
      setGroupPaymentSummary(null);
      return;
    }
    let cancelled = false;
    api
      .get<{ amount_paid?: number; currency?: string | null }>(`/api/me/group-bookings/${encodeURIComponent(groupId)}`)
      .then((res) => {
        if (cancelled || res.error || !res.data) {
          if (!cancelled) setGroupPaymentSummary(null);
          return;
        }
        setGroupPaymentSummary({
          amount_paid: Number(res.data.amount_paid ?? 0),
          currency: res.data.currency?.trim() || booking.currency || getTenantDefaultCurrency(),
        });
      })
      .catch(() => {
        if (!cancelled) setGroupPaymentSummary(null);
      });
    return () => {
      cancelled = true;
    };
  }, [booking?.group_booking_id, booking?.is_group_booking, booking?.currency]);

  useEffect(() => {
    if (!id || !booking || booking.status !== "completed") {
      setMyReview(null);
      return;
    }
    let cancelled = false;
    api
      .get<{
        review?: BookingReviewSummary | null;
        reviews?: BookingReviewSummary[];
      }>(`/api/me/reviews?booking_id=${encodeURIComponent(id)}`)
      .then((res) => {
        if (cancelled) return;
        if (res.error) {
          setMyReview(null);
          return;
        }
        const row = res.data?.review ?? (Array.isArray(res.data?.reviews) ? res.data.reviews[0] : null) ?? null;
        setMyReview(row);
      })
      .catch(() => {
        if (!cancelled) setMyReview(null);
      });
    return () => {
      cancelled = true;
    };
  }, [id, booking]);

  // Referral conversion (same as web confirmation): once per booking id per session; ignore expected 400/404.
  useEffect(() => {
    if (!id || !booking) return;
    if (referralPostedBookingIds.current.has(id)) return;
    void api.post("/api/me/referrals/track", { booking_id: id }).then((res) => {
      if (!res.error) {
        referralPostedBookingIds.current.add(id);
        return;
      }
      const st = (res.error as { status?: number }).status;
      // Expected when no referrer, program off, booking not paid yet, or already converted — do not
      // mark posted so we can retry after payment or when rules apply.
      if (st === 400 || st === 404) return;
      // Transient wallet failure — row rolled back; safe to retry on next open
      if (st === 503) return;
    });
  }, [id, booking]);

  useEffect(() => {
    if (!user?.id) return;
    void api
      .get<{ wallet?: { balance: number }; data?: { wallet?: { balance: number } } }>("/api/me/wallet")
      .then((res) => {
        const raw = res.data as { wallet?: { balance: number }; data?: { wallet?: { balance: number } } } | null;
        const wallet = raw?.data?.wallet ?? raw?.wallet;
        if (wallet?.balance != null) setWalletBalance(Number(wallet.balance) || 0);
      })
      .catch(() => {});
  }, [user?.id]);

  // Refetch when screen gains focus after initial load (e.g. return from in-app browser after paying additional charge)
  useFocusEffect(
    useCallback(() => {
      if (id && hasLoadedOnce.current) load();
    }, [id, load])
  );

  // Clear bell-badge rows for this booking when opened directly (not via notifications list)
  useFocusEffect(
    useCallback(() => {
      if (!id) return;
      void api
        .post("/api/me/notifications/mark-related-read", { booking_id: id })
        .then(() => emitNotificationBadgeRefresh())
        .catch(() => {});
    }, [id]),
  );

  // Track active booking so NotificationBannerListener suppresses redundant banners.
  useFocusEffect(
    useCallback(() => {
      if (id) setActiveBookingId(id);
      return () => setActiveBookingId(null);
    }, [id]),
  );

  // Reset notification focus when deep-link params change (repeat taps, new charge, etc.).
  useEffect(() => {
    focusAppliedRef.current = false;
    chargeFetchAttemptedRef.current = false;
    setChargeFocusFetchStatus("idle");
    setShouldScrollToCharges(false);
    setHighlightedChargeId(null);
  }, [id, focusParam, chargeIdParam]);

  // Tracking / arrival notifications should land on the Tracking tab (PIN, QR, ETA).
  useEffect(() => {
    if (focusParam === "tracking" || focusParam === "arrival") {
      setActiveTab("tracking");
    }
  }, [focusParam, id, chargeIdParam]);

  const mergeAdditionalCharges = useCallback((incoming: any[]) => {
    if (!incoming.length) return;
    setBooking((prev: any) => {
      if (!prev) return prev;
      const existing: any[] = prev.additional_charges ?? [];
      const byId = new Map(existing.map((c) => [String(c.id), c]));
      for (const row of incoming) {
        if (row?.id) byId.set(String(row.id), row);
      }
      return { ...prev, additional_charges: Array.from(byId.values()) };
    });
  }, []);

  // Fallback fetch when deep-link charge_id is not yet in the booking payload.
  // Kept in its own effect (no chargeFocusFetchStatus in deps) so setting "loading"
  // does not re-run cleanup and cancel the in-flight request.
  useEffect(() => {
    if (!id) return;

    // focus=additional_charge: always fetch charges API so stale booking payloads
    // do not show "Payment request unavailable" before we have fresh data.
    if (focusParam === "additional_charge" && !chargeIdParam) {
      if (chargeFetchAttemptedRef.current) return;
      chargeFetchAttemptedRef.current = true;
      setChargeFocusFetchStatus("loading");

      const safetyTimer = setTimeout(() => {
        setChargeFocusFetchStatus("done");
      }, 8000);

      void api
        .get<{ charges?: any[]; data?: { charges?: any[] } }>(
          `/api/me/bookings/${encodeURIComponent(id)}/additional-charges`,
        )
        .then((res) => {
          const raw = res.data as { charges?: any[]; data?: { charges?: any[] } } | null | undefined;
          const rows = raw?.data?.charges ?? raw?.charges ?? [];
          if (Array.isArray(rows) && rows.length > 0) {
            mergeAdditionalCharges(rows);
          }
        })
        .catch(() => {})
        .finally(() => {
          clearTimeout(safetyTimer);
          setChargeFocusFetchStatus("done");
        });

      return () => {
        clearTimeout(safetyTimer);
      };
    }

    if (!chargeIdParam) {
      return;
    }

    const charges: any[] = booking?.additional_charges ?? [];
    if (charges.some((c) => String(c.id) === chargeIdParam)) {
      setChargeFocusFetchStatus("done");
      return;
    }

    if (chargeFetchAttemptedRef.current) return;
    chargeFetchAttemptedRef.current = true;
    setChargeFocusFetchStatus("loading");

    const safetyTimer = setTimeout(() => {
      setChargeFocusFetchStatus("done");
    }, 8000);

    void api
      .get<{ charges?: any[]; data?: { charges?: any[] } }>(
        `/api/me/bookings/${encodeURIComponent(id)}/additional-charges`,
      )
      .then((res) => {
        const raw = res.data as { charges?: any[]; data?: { charges?: any[] } } | null | undefined;
        const rows = raw?.data?.charges ?? raw?.charges ?? [];
        if (Array.isArray(rows) && rows.length > 0) {
          mergeAdditionalCharges(rows);
        }
      })
      .catch(() => {})
      .finally(() => {
        clearTimeout(safetyTimer);
        setChargeFocusFetchStatus("done");
      });

    return () => {
      clearTimeout(safetyTimer);
    };
  }, [id, chargeIdParam, focusParam, booking?.additional_charges, mergeAdditionalCharges]);

  // When arriving from an additional-charge notification deep-link, auto-switch to the
  // receipt tab so the customer sees the full payment options immediately.
  useEffect(() => {
    if (!booking || !id) return;
    const wantsChargeFocus = focusParam === "additional_charge" || focusParam === "refund" || chargeIdParam !== "";
    if (!wantsChargeFocus) return;

    setActiveTab("receipt");

    if (chargeIdParam && chargeFocusFetchStatus !== "done") {
      return;
    }

    if (focusAppliedRef.current) return;
    focusAppliedRef.current = true;
    setShouldScrollToCharges(true);

    const charges: any[] = booking.additional_charges ?? [];
    const targetCharge =
      chargeIdParam !== "" ? charges.find((c) => String(c.id) === chargeIdParam) : null;
    const highlightId = chargeIdParam || (targetCharge ? String(targetCharge.id) : "");
    const rowToHighlight =
      highlightId !== ""
        ? charges.find((c: any) => String(c.id) === highlightId)
        : null;
    if (
      rowToHighlight &&
      (rowToHighlight.status === "pending" || rowToHighlight.status === "approved")
    ) {
      setHighlightedChargeId(String(rowToHighlight.id));
      const clearTimer = setTimeout(() => setHighlightedChargeId(null), 2500);
      return () => clearTimeout(clearTimer);
    }
  }, [booking, focusParam, chargeIdParam, chargeFocusFetchStatus, id]);

  useEffect(() => {
    if (!booking || chargeFocusFetchStatus !== "done") return;
    if (!chargeIdParam && focusParam !== "additional_charge" && focusParam !== "refund") return;
    const timer = setTimeout(() => {
      router.setParams({ focus: "", charge_id: "", charge_cancelled: "", payment_return: "" });
    }, 2800);
    return () => clearTimeout(timer);
  }, [booking, chargeFocusFetchStatus, chargeIdParam, focusParam]);

  // Highlight + scroll when a charge_id target appears after async fallback fetch.
  useEffect(() => {
    if (!chargeIdParam || !booking) return;
    const row = (booking.additional_charges ?? []).find(
      (c: any) => String(c.id) === chargeIdParam,
    );
    if (!row || (row.status !== "pending" && row.status !== "approved")) return;
    setActiveTab("receipt");
    setShouldScrollToCharges(true);
    setHighlightedChargeId(chargeIdParam);
    const clearTimer = setTimeout(() => setHighlightedChargeId(null), 2500);
    return () => clearTimeout(clearTimer);
  }, [booking?.additional_charges, chargeIdParam, booking]);

  // Scroll to the charges section once the receipt tab has rendered its layout.
  useEffect(() => {
    if (activeTab !== "receipt" || !shouldScrollToCharges) return;
    const timer = setTimeout(() => {
      setShouldScrollToCharges(false);
      if (chargesSectionYRef.current > 0) {
        scrollViewRef.current?.scrollTo({
          y: Math.max(0, chargesSectionYRef.current - 20),
          animated: true,
        });
      }
    }, 200);
    return () => clearTimeout(timer);
  }, [activeTab, shouldScrollToCharges]);

  // While provider is en route, poll for ETA + live location (realtime may omit JSONB-heavy columns in some setups)
  useEffect(() => {
    if (!id || !booking) return;
    const locType = booking.location_type;
    const stage = booking.current_stage;
    // Stage is source of truth — `provider_en_route_at` stays set after the visit (historical), so it must not imply "still en route".
    const enRoute = stage === "provider_on_way";
    const arrived = stage === "provider_arrived" || !!(booking as { provider_arrived_at?: string }).provider_arrived_at;
    const terminal = booking.status === "cancelled" || booking.status === "completed";
    if (locType !== "at_home" || !enRoute || arrived || terminal) return;
    const interval = setInterval(() => {
      load({ silent: true });
    }, 15000);
    return () => clearInterval(interval);
  }, [id, load, booking]);

  // After arrival, provider confirms via OTP (their app) or QR scan; poll until verified so we
  // are not solely dependent on Realtime for clearing PIN/QR UI when verification completes.
  useEffect(() => {
    if (!id || !booking) return;
    const locType = booking.location_type;
    const stage = booking.current_stage;
    const arrived =
      stage === "provider_arrived" || !!(booking as { provider_arrived_at?: string }).provider_arrived_at;
    const terminal = booking.status === "cancelled" || booking.status === "completed";
    const verified = Boolean((booking as { arrival_otp_verified?: boolean }).arrival_otp_verified);
    if (locType !== "at_home" || !arrived || verified || terminal) return;
    const interval = setInterval(() => {
      load({ silent: true });
    }, 15000);
    return () => clearInterval(interval);
  }, [id, load, booking]);

  // Show post-completion modal once per booking when opening a completed booking
  useEffect(() => {
    if (!id || !booking || booking.status !== "completed") return;
    let mounted = true;
    (async () => {
      try {
        const seen = await AsyncStorage.getItem(COMPLETION_MODAL_STORAGE_KEY + id);
        if (mounted && !seen) setShowCompletionModal(true);
      } catch {
        // ignore
      }
    })();
    return () => { mounted = false; };
  }, [id, booking]);

  const dismissCompletionModal = useCallback((markSeen: boolean) => {
    if (markSeen && id) {
      AsyncStorage.setItem(COMPLETION_MODAL_STORAGE_KEY + id, "1").catch(() => {});
    }
    setShowCompletionModal(false);
  }, [id]);

  const handleCompletionWriteReview = useCallback(() => {
    dismissCompletionModal(true);
    haptic.light();
    router.push({ pathname: "/(app)/review-write", params: { bookingId: booking?.id ?? id } });
  }, [dismissCompletionModal, booking?.id, id]);

  // Countdown for arrival PIN expiry
  const pinExpiresAt = booking?.arrival_otp_expires_at;
  const trackingStepInput = booking
    ? {
        status: booking.status,
        locationType: booking.location_type,
        currentStage: booking.current_stage,
        arrivalOtpVerified: booking.arrival_otp_verified,
      }
    : null;

  const needsPinDisplay =
    !!booking &&
    !!trackingStepInput &&
    isBookingArrivalVerificationActive(trackingStepInput) &&
    !!booking.arrival_otp;

  const qrPayloadForDisplay = (() => {
    if (!booking) return null;
    const raw = (booking as { qr_code_data?: unknown }).qr_code_data;
    if (raw == null) return null;
    if (typeof raw === "string") return raw.trim() || null;
    if (typeof raw === "object") {
      try {
        return JSON.stringify(raw);
      } catch {
        return null;
      }
    }
    return null;
  })();
  const needsQrDisplay =
    !!booking &&
    !!trackingStepInput &&
    isBookingArrivalVerificationActive(trackingStepInput) &&
    !(booking as { qr_code_verified?: boolean }).qr_code_verified &&
    !!qrPayloadForDisplay;

  /** Default platform mode: OTP + QR both enabled — customer may use either; provider confirms once. */
  const bothArrivalMethodsVisible = Boolean(needsPinDisplay && needsQrDisplay);

  const qrExpiresAt = (booking as { qr_code_expires_at?: string })?.qr_code_expires_at;
  const qrVerificationCode = (() => {
    if (!booking) return null;
    const raw = (booking as { qr_code_data?: unknown }).qr_code_data;
    if (raw && typeof raw === "object" && raw !== null && "verification_code" in raw) {
      const v = (raw as { verification_code?: unknown }).verification_code;
      return typeof v === "string" ? v : null;
    }
    return null;
  })();
  useEffect(() => {
    if (!needsQrDisplay || !qrExpiresAt) {
      setQrSecondsLeft(null);
      return;
    }
    const tick = () => {
      const left = Math.max(0, Math.ceil((new Date(qrExpiresAt).getTime() - Date.now()) / 1000));
      setQrSecondsLeft(left);
    };
    tick();
    const interval = setInterval(tick, 1000);
    return () => clearInterval(interval);
  }, [needsQrDisplay, qrExpiresAt]);

  useEffect(() => {
    if (!needsPinDisplay || !pinExpiresAt) {
      setPinSecondsLeft(null);
      return;
    }
    const tick = () => {
      const left = Math.max(0, Math.ceil((new Date(pinExpiresAt).getTime() - Date.now()) / 1000));
      setPinSecondsLeft(left);
    };
    tick();
    const interval = setInterval(tick, 1000);
    return () => clearInterval(interval);
  }, [needsPinDisplay, pinExpiresAt]);

  // Realtime booking + additional-charge updates — silent reload keeps joined fields consistent.
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    if (!id) return;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleReload = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        loadRef.current({ silent: true });
        setLastLiveUpdateAt(Date.now());
        haptic.success();
      }, 400);
    };
    const channel = supabase
      .channel(nextRealtimeTopic(`booking-detail-${id}`))
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "bookings",
          filter: `id=eq.${id}`,
        },
        scheduleReload,
      )
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "additional_charges",
          filter: `booking_id=eq.${id}`,
        },
        scheduleReload,
      )
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "additional_charges",
          filter: `booking_id=eq.${id}`,
        },
        scheduleReload,
      )
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "booking_refunds",
          filter: `booking_id=eq.${id}`,
        },
        scheduleReload,
      )
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "booking_payments",
          filter: `booking_id=eq.${id}`,
        },
        scheduleReload,
      )
      .subscribe();

    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      supabase.removeChannel(channel);
    };
  }, [id]);

  // Poll fallback while receipt tab is open and charges are pending or focus is resolving.
  useEffect(() => {
    if (!id || !booking || activeTab !== "receipt") return;
    const charges: any[] = booking.additional_charges ?? [];
    const hasUnpaid = charges.some(
      (c) => c.status === "pending" || c.status === "approved",
    );
    const resolvingFocus = chargeIdParam !== "" && chargeFocusFetchStatus === "loading";
    if (!hasUnpaid && !resolvingFocus) return;
    const interval = setInterval(() => {
      load({ silent: true });
    }, 15000);
    return () => clearInterval(interval);
  }, [id, load, booking, activeTab, chargeIdParam, chargeFocusFetchStatus]);

  const penaltyWaivedLine = useCallback(
    (code?: string | null) => {
      if (!code) return null;
      const keyByCode: Record<string, string> = {
        pending: "cancelPreviewPenaltyWaivedPending",
        grace: "cancelPreviewPenaltyWaivedGrace",
        provider_rescheduled: "cancelPreviewPenaltyWaivedRescheduled",
        no_penalty_policy: "cancelPreviewPenaltyWaivedNoPenaltyPolicy",
        provider_cancelled: "cancelPreviewPenaltyWaivedProvider",
      };
      const key = keyByCode[code];
      if (!key) return null;
      return bd(key);
    },
    [bd],
  );

  const handleCancel = useCallback(async () => {
    if (!booking) return;
    setCancelPreviewLoading(true);
    setCancelPreviewOpen(true);
    setCancelPreview(null);
    try {
      const preview = await api.get<{
        allowed?: boolean;
        reason?: string;
        currency?: string;
        expected_cancellation_fee?: number;
        expected_wallet_refund?: number;
        in_person_refund_due?: number;
        penalty_waived_reason?: string;
        is_late_cancellation?: boolean;
        refund_capped_by_paid_amount?: boolean;
        guest_shares_refunded?: number;
        group?: {
          ref_number: string | null;
          guest_count: number;
          other_bookings_cancelled: number;
          other_bookings_wallet_refund: number;
          other_bookings_cancellation_fee: number;
          other_bookings_in_person_refund_due: number;
        } | null;
      }>(`/api/me/bookings/${id}/cancel-preview`);
      const p = preview.data;
      if (preview.error || !p?.allowed) {
        setCancelPreviewOpen(false);
        Alert.alert(bd("cannotCancelTitle"), preview.error?.message || p?.reason || bd("cancellationNotAllowed"));
        return;
      }
      setCancelPreview(p);
      const version = typeof booking.version === "number" ? booking.version : undefined;
      cancelPendingRef.current = { version };
    } catch {
      setCancelPreviewOpen(false);
      Alert.alert(bd("cancelBookingTitle"), bd("cancelDefaultConfirm"), [
        { text: bd("keepBookingCta"), style: "cancel" },
        {
          text: bd("cancelBookingCta"),
          style: "destructive",
          onPress: () => {
            const version = typeof booking.version === "number" ? booking.version : undefined;
            cancelPendingRef.current = { version };
            setCancelReasonText("");
            setCancelReasonModalOpen(true);
          },
        },
      ]);
    } finally {
      setCancelPreviewLoading(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [booking, id, bd]);

  const submitCancellation = useCallback(async (reason: string) => {
    setCancelReasonModalOpen(false);
    setCancelling(true);
    haptic.medium();
    try {
      const cancelBookingId = String(booking?.id ?? id).trim();
      if (!cancelBookingId) {
        Alert.alert(errTitle, bd("missingBookingRefBody"));
        setCancelling(false);
        return;
      }
      const pending = cancelPendingRef.current;
      const res = await api.post<{ booking?: unknown; refund_status?: string }>(
        `/api/me/bookings/${encodeURIComponent(cancelBookingId)}/cancel`,
        {
        reason: reason.trim() || bd("cancelReasonDefault"),
        ...(pending?.version !== undefined ? { version: pending.version } : {}),
        },
      );
      if (res.error) {
        const st = (res.error as { status?: number }).status;
        if (st === 409 && getApiErrorCode(res.error) === "RESCHEDULE_IN_PROGRESS") {
          Alert.alert(bd("rescheduleInProgressTitle"), bd("rescheduleInProgressBody"));
        } else if (st === 409) {
          Alert.alert(bd("cancelConflictTitle"), bd("cancelConflictBody"));
          load();
        } else {
          Alert.alert(errTitle, res.error.message || bd("failedToCancel"));
        }
      } else {
        haptic.success();
        trackBookingCancelled(cancelBookingId, reason.trim() || undefined);
        if (res.data?.refund_status === "pending") {
          Alert.alert(bd("refundProcessingTitle"), bd("refundProcessingBody"));
        }
        load();
      }
    } catch (e) {
      Alert.alert(errTitle, getApiErrorMessage(e as Error, bd("failedToCancel")));
    } finally {
      setCancelling(false);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- load is stable
  }, [booking, id, bd, errTitle]);

  const openInBrowser = useCallback(() => {
    router.push("/(app)/(tabs)/home" as never);
  }, []);

  const handleReschedule = useCallback(() => {
    if (!booking) return;
    const cr = (booking as { customer_reschedule?: { allowed?: boolean } }).customer_reschedule;
    if (cr?.allowed === false) return;
    haptic.light();
    const lines = (booking.services ?? []) as Array<{ staff_id?: string | null }>;
    if (booking.group_booking_id) {
      router.push({ pathname: "/(app)/group-booking-detail", params: { id: booking.group_booking_id } });
      return;
    }
    const canRescheduleInPlace =
      lines.length > 0 && lines.every((s) => Boolean(s.staff_id));
    if (canRescheduleInPlace) {
      router.push({ pathname: "/(app)/booking-reschedule", params: { id: booking.id } });
      return;
    }
    const provider = booking.provider;
    if (provider?.slug) {
      const serviceIds = (booking.services ?? [])
        .map((s: any) => s.offering_id)
        .filter(Boolean)
        .join(",");
      const staffId = (booking.services ?? []).find((s: any) => s.staff_id)?.staff_id;
      const rescheduleParams: Record<string, string> = {
        slug: provider.slug,
        reschedule_booking_id: booking.id,
      };
      if (serviceIds) rescheduleParams.service_ids = serviceIds;
      else if (booking.services?.[0]?.offering_id) rescheduleParams.service_id = booking.services[0].offering_id;
      if (staffId) rescheduleParams.staff_id = staffId;
      if ((booking as any).location_type) rescheduleParams.location_type = (booking as any).location_type;
      if ((booking as any).location_type !== "at_home" && (booking as any).location_id) {
        rescheduleParams.location_id = (booking as any).location_id;
      }
      router.push({
        pathname: "/(app)/book",
        params: rescheduleParams,
      });
    } else {
      openInBrowser();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- openInBrowser stable
  }, [booking]);

  const handleRebook = useCallback(() => {
    if (!booking) return;
    haptic.light();
    const provider = booking.provider;
    if (!provider?.slug) {
      openInBrowser();
      return;
    }
    const location = (booking as { location?: { id?: string } }).location;
    router.push({
      pathname: "/(app)/book",
      params: buildCustomerRebookParams(
        provider.slug,
        (booking.services ?? []) as RebookServiceLine[],
        {
          locationId:
            booking.location_type === "at_home"
              ? null
              : ((booking as { location_id?: string | null }).location_id ?? location?.id ?? null),
          locationType: booking.location_type,
        },
      ),
    });
  // eslint-disable-next-line react-hooks/exhaustive-deps -- openInBrowser stable
  }, [booking]);

  const isCashBooking = (booking as any)?.payment_provider === "cash";
  const needsPayment =
    booking &&
    !isCashBooking &&
    booking.status === "pending" &&
    booking.payment_status === "pending" &&
    booking.total_amount > 0;

  // Outstanding amount the customer can still pay online. Prefer the server's
  // computed `outstanding_balance`; fall back to total − total_paid for a freshly
  // created card booking that never completed payment (status `pending_payment`).
  const outstandingForPay = (() => {
    const ob = (booking as any)?.outstanding_balance;
    if (typeof ob === "number" && ob > 0) return ob;
    const total = Number((booking as any)?.total_amount ?? 0);
    const paid = Number((booking as any)?.total_paid ?? 0);
    return Math.max(0, subtractMoney(total, paid));
  })();

  // World-class retry: any non-cash, non-terminal booking with money still owed
  // can be paid in-app. This includes the bug state where card checkout was
  // declined/abandoned and the booking is stuck at `pending_payment` /
  // `payment_status: pending` with no completed payment. Mirrors the web
  // `canPayOutstandingOnline` rule. Routed through `pay-remaining`, which the
  // server already accepts for `pending`, `partially_paid`, and
  // `partially_refunded` payment states.
  const canPayOnline =
    !!booking &&
    !isCashBooking &&
    booking.status !== "cancelled" &&
    booking.status !== "completed" &&
    booking.status !== "no_show" &&
    (booking.payment_status === "pending" ||
      booking.payment_status === "partially_paid" ||
      booking.payment_status === "partially_refunded") &&
    outstandingForPay > 0;

  const handlePay = async () => {
    if (!booking) return;
    if (!user?.email) {
      Alert.alert(bd("emailRequiredTitle"), bd("emailRequiredBody"));
      return;
    }
    const result = await pay({
      booking_id: booking.id,
      amount: booking.total_amount,
      email: user.email,
      currency: booking.currency || getTenantDefaultCurrency(),
    });
    if (result.success || result.dismissed) {
      await load();
    }
  };

  // Show the pay-remaining flow for every payable booking except the strict
  // `pending`/`pending` case still served by the legacy "Pay Now" button
  // (`needsPayment`), so we never render two pay buttons at once.
  const showPayRemaining = canPayOnline;
  const isFullyUnpaid = booking?.payment_status === "pending";
  const depositStillDue = computeDepositDue({
    paymentOption: (booking as { payment_option?: string | null } | null)?.payment_option,
    depositRequired: (booking as { deposit_required?: boolean | null } | null)?.deposit_required,
    depositAmount: Number((booking as { deposit_amount?: number | null } | null)?.deposit_amount ?? 0),
    covered: Math.max(
      Math.max(
        0,
        Number((booking as { total_paid?: number | null } | null)?.total_paid ?? 0) -
          Number((booking as { total_refunded?: number | null } | null)?.total_refunded ?? 0),
      ),
      Number((booking as { wallet_amount?: number | null } | null)?.wallet_amount ?? 0) +
        Number((booking as { gift_card_amount?: number | null } | null)?.gift_card_amount ?? 0),
    ),
    outstanding: typeof (booking as { outstanding_balance?: number } | null)?.outstanding_balance === "number"
      ? Number((booking as { outstanding_balance?: number }).outstanding_balance)
      : Math.max(
          0,
          Number((booking as { total_amount?: number | null } | null)?.total_amount ?? 0) -
            Number((booking as { total_paid?: number | null } | null)?.total_paid ?? 0),
        ),
    currency: booking?.currency,
  });
  const showDepositPayChoice = Boolean(booking) && depositStillDue > 0.01;

  const [payRemainingTipPreview, setPayRemainingTipPreview] = useState<{
    tips_enabled: boolean;
    service_tip_base: number;
    tip_presets?: number[];
  } | null>(null);
  const [payRemainingTipChoice, setPayRemainingTipChoice] = useState<number | "custom">(0);
  const [payRemainingCustomTip, setPayRemainingCustomTip] = useState("");

  useEffect(() => {
    if (!id || !showPayRemaining) {
      setPayRemainingTipPreview(null);
      return;
    }
    let cancelled = false;
    void api
      .get<{ tips_enabled?: boolean; service_tip_base?: number; tip_presets?: number[] }>(
        `/api/me/bookings/${id}/pay-remaining`,
      )
      .then((res) => {
        if (cancelled || !res.data) return;
        setPayRemainingTipPreview({
          tips_enabled: res.data.tips_enabled !== false,
          service_tip_base: Number(res.data.service_tip_base ?? 0),
          tip_presets: Array.isArray(res.data.tip_presets) ? res.data.tip_presets : undefined,
        });
      });
    return () => {
      cancelled = true;
    };
  }, [id, showPayRemaining]);

  const payRemainingTipPresets = useMemo(
    () => normalizeTipPercentPresets(payRemainingTipPreview?.tip_presets),
    [payRemainingTipPreview?.tip_presets],
  );

  const payRemainingTipCurrency = booking?.currency ?? getTenantDefaultCurrency();

  useEffect(() => {
    const base = payRemainingTipPreview?.service_tip_base ?? 0;
    if (!payRemainingTipPreview?.tips_enabled || base <= 0) {
      setPayRemainingTipAmount(0);
      return;
    }
    if (payRemainingTipChoice === "custom") {
      setPayRemainingTipAmount(
        roundCurrency(Math.max(0, Number(payRemainingCustomTip) || 0)),
      );
      return;
    }
    if (payRemainingTipChoice === 0) {
      setPayRemainingTipAmount(0);
      return;
    }
    setPayRemainingTipAmount(percentOf(base, payRemainingTipChoice, payRemainingTipCurrency));
  }, [
    payRemainingTipPreview,
    payRemainingTipChoice,
    payRemainingCustomTip,
    payRemainingTipCurrency,
  ]);

  const handlePayRemaining = async (amountType?: "deposit" | "full") => {
    if (!id || !booking) return;
    haptic.light();
    setPayRemainingLoading(true);
    const payRemainingReturnTo = `/(app)/booking-detail?id=${encodeURIComponent(id)}`;
    try {
      const hasToken = await hasSupabaseAccessToken();
      if (!hasToken) {
        setPayRemainingLoading(false);
        pushLoginWithReturnTo(payRemainingReturnTo);
        return;
      }
      const res = await api.post<{
        authorization_url?: string;
        fully_settled?: boolean;
        paystack_amount?: number;
        wallet_amount_applied?: number;
        gift_card_amount_applied?: number;
        reference?: string;
      }>(`/api/me/bookings/${id}/pay-remaining`, {
        callback_url: getCustomerPaystackAuthReturnUrl(
          `/account-settings/bookings/${encodeURIComponent(id)}/payment-callback`,
        ),
        use_wallet: payRemainingUseWallet,
        tip_amount:
          (amountType ?? (showDepositPayChoice ? payAmountType : "full")) === "deposit"
            ? 0
            : payRemainingTipAmount,
        amount_type:
          amountType ??
          (showDepositPayChoice ? payAmountType : "full"),
        ...(payRemainingGiftCode.trim()
          ? { gift_card_code: payRemainingGiftCode.trim().toUpperCase() }
          : {}),
        idempotency_key: payRemainingIdempotencyKeyRef.current,
      }, {
        headers: { "Idempotency-Key": payRemainingIdempotencyKeyRef.current },
        timeout: 120_000,
      });
      if (res.error) {
        if (await redirectLoginIfAuthRequired(payRemainingReturnTo, res.error)) {
          setPayRemainingLoading(false);
          return;
        }
        Alert.alert(
          errTitle,
          getApiErrorMessage(res.error, bd("payRemainingBalanceFallback")),
        );
        return;
      }
      if (res.data?.fully_settled) {
        haptic.success();
        await load();
        return;
      }
      const url = res.data?.authorization_url;
      if (!url) {
        Alert.alert(
          errTitle,
          getApiErrorMessage({ message: bd("couldNotStartPayment") }, bd("payRemainingBalanceFallback")),
        );
        return;
      }

      // Expo Web: full redirect → Next.js booking payment-callback verifies.
      if (Platform.OS === "web") {
        window.location.assign(url);
        return;
      } else {
        const returnUrl = getNativePaystackReturnUrl(CUSTOMER_NATIVE_PAYSTACK_PATHS.booking);
        let paymentReference = res.data?.reference ?? null;
        if (paymentReference) {
          markReferenceProcessing(paymentReference);
        }
        const checkoutResult = await payRemainingCheckout.waitForCheckout(url, {
          title: bd("payRemainingBalanceTitle"),
          returnUrl,
          matchSuccess: (rawUrl) =>
            (matchesPaystackAuthSessionReturn(rawUrl, returnUrl) ||
              matchesBookingPaymentCallbackReturnUrl(rawUrl, id)) &&
            !isCancelledPaystackUrl(rawUrl),
          matchCancel: (rawUrl) => isCancelledPaystackUrl(rawUrl),
        });
        if (checkoutResult.outcome === "start_failed") {
          Alert.alert(errTitle, bd("couldNotStartPayment"));
          return;
        }
        if (checkoutResult.outcome === "cancel") {
          if (paymentReference) {
            void verifyPaystackWithRetry(paymentReference, {
              redirectStatus: "cancelled",
              maxAttempts: 1,
            });
          }
          Alert.alert(
            bd("paymentPendingTitle"),
            bd("paymentCancelledRetryBody"),
          );
          return;
        }
        let checkoutSessionId: string | null = null;
        let checkoutTransactionId: string | null = null;
        if (checkoutResult.outcome === "success" && checkoutResult.url) {
          const parsed = parseOnlineCheckoutReturnUrl(checkoutResult.url);
          if (parsed.status === "failed" || parsed.status === "cancelled") {
            const failRef = parsed.reference || paymentReference;
            if (failRef) {
              void verifyPaystackWithRetry(failRef, {
                redirectStatus: parsed.status,
                sessionId: parsed.sessionId,
                transactionId: parsed.transactionId,
                maxAttempts: 1,
              });
            }
            Alert.alert(
              bd("paymentPendingTitle"),
              bd("paymentCancelledRetryBody"),
            );
            return;
          }
          if (parsed.reference) paymentReference = parsed.reference;
          checkoutSessionId = parsed.sessionId;
          checkoutTransactionId = parsed.transactionId;
        }
        if (paymentReference) {
          await verifyPaystackWithRetry(paymentReference, {
            sessionId: checkoutSessionId,
            transactionId: checkoutTransactionId,
          });
        }
      }

      const MAX_ATTEMPTS = 10;
      const POLL_INTERVAL_MS = 2000;
      let cleared = false;
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        try {
          const check = await api.get<{
            payment_status?: string;
            outstanding_balance?: number;
          }>(`/api/me/bookings/${encodeURIComponent(id)}`);
          const checkData = (check.data ?? null) as
            | { payment_status?: string; outstanding_balance?: number }
            | null;
          const depositSatisfied =
            showDepositPayChoice &&
            (checkData?.payment_status === "partially_paid" ||
              checkData?.payment_status === "paid");
          if (
            checkData?.payment_status === "paid" ||
            depositSatisfied ||
            (typeof checkData?.outstanding_balance === "number" &&
              checkData.outstanding_balance <= 0 &&
              !showDepositPayChoice)
          ) {
            cleared = true;
            break;
          }
        } catch {
          // ignore poll errors
        }
        if (attempt < MAX_ATTEMPTS - 1) {
          await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
        }
      }

      if (cleared) {
        haptic.success();
        await load();
      } else {
        Alert.alert(bd("paymentPendingTitle"), bd("paymentPendingBody"));
      }
    } catch (e) {
      Alert.alert(errTitle, getApiErrorMessage(e as Error, bd("payRemainingBalanceFallback")));
    } finally {
      setPayRemainingLoading(false);
    }
  };

  // `/bookings/{id}/pay` App Link → start pay-remaining once the booking has loaded.
  useEffect(() => {
    if (actionParam !== "pay_remaining" || !booking || !id) return;
    if (payRemainingAutoStartedRef.current === id) return;
    payRemainingAutoStartedRef.current = id;
    router.setParams({ action: "" });
    if (!showPayRemaining) return;
    setActiveTab("receipt");
    if (showDepositPayChoice) return;
    void handlePayRemaining("full");
  // eslint-disable-next-line react-hooks/exhaustive-deps -- handlePayRemaining is recreated each render; ref guard runs it once
  }, [actionParam, booking, id, showPayRemaining]);

  // Pay-additional deep link → start checkout for that charge once, unless the customer just
  // cancelled (show retry copy) or is returning from a payment that is still settling.
  useEffect(() => {
    if (!booking || !id || focusParam !== "additional_charge" || !chargeIdParam) return;
    const key = `${id}:${chargeIdParam}`;
    if (chargeAutoPayKeyRef.current === key) return;
    if (chargeCancelledParam === "1") {
      chargeAutoPayKeyRef.current = key;
      Alert.alert(bd("paymentPendingTitle"), bd("paymentCancelledRetryBody"));
      return;
    }
    if (paymentReturnParam === "1") {
      chargeAutoPayKeyRef.current = key;
      return;
    }
    const row = ((booking.additional_charges ?? []) as Array<{ id?: unknown; status?: string; amount?: unknown }>).find(
      (c) => String(c.id) === chargeIdParam,
    );
    if (!row) return;
    chargeAutoPayKeyRef.current = key;
    if (row.status !== "pending" && row.status !== "approved") return;
    void payAdditionalChargeRef.current?.(chargeIdParam, Number(row.amount || 0));
  }, [booking, id, focusParam, chargeIdParam, chargeCancelledParam, paymentReturnParam, bd]);

  const downloadReceiptNative = useCallback(async () => {
    const bid = booking?.id;
    if (!bid) return;
    haptic.light();
    try {
      await downloadPdf({
        router,
        pdfPath: `/api/bookings/${encodeURIComponent(bid)}/receipt/pdf`,
        signedUrlPath: `/api/bookings/${encodeURIComponent(bid)}/receipt/signed-url`,
        filename: `booking-${booking.booking_number ?? bid}.pdf`,
        title: bd("downloadReceiptTitle"),
        label: bd("downloadReceiptTitle"),
      });
    } catch (e) {
      Alert.alert(bd("downloadReceiptTitle"), e instanceof Error ? e.message : bd("downloadReceiptGenericError"));
    }
  }, [booking, bd]);

  const handleAddToCalendarIcs = useCallback(async () => {
    if (!id) return;
    haptic.light();
    setIcsLoading(true);
    try {
      const { data } = await supabase.auth.getSession();
      const token = data.session?.access_token;
      if (!token) {
        Alert.alert(bd("signInForCalendarTitle"), bd("signInForCalendarBody"));
        return;
      }
      const icsBookingId = encodeURIComponent(String(booking?.id ?? id).trim());
      const url = `${getBackendUrl().replace(/\/$/, "")}/api/me/bookings/${icsBookingId}/calendar.ics`;
      if (!url.startsWith("http")) {
        Alert.alert(errTitle, bd("failedToLoadCalendarFile"));
        return;
      }
      const response = await fetch(
        url,
        withWebApiTenantHeaders({
          method: "GET",
          headers: { Authorization: `Bearer ${token}` },
          credentials: "omit",
        }),
      );
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        const msg = text
          ? getApiErrorMessage({ message: text, status: response.status }, bd("failedToLoadCalendarFile"))
          : bd("failedToLoadCalendarFile");
        Alert.alert(errTitle, msg);
        return;
      }
      const icsText = await response.text();
      const filename = `booking-${booking?.booking_number ?? id}.ics`;
      if (!FileSystem.cacheDirectory) {
        Alert.alert(errTitle, bd("failedToLoadCalendarFile"));
        return;
      }
      const fileUri = `${FileSystem.cacheDirectory}${filename}`;
      await FileSystem.writeAsStringAsync(fileUri, icsText, { encoding: FileSystem.EncodingType.UTF8 });
      await Share.share({
        url: fileUri,
        title: bd("calendarIcsCta"),
        message: Platform.OS === "android" ? icsText : undefined,
      });
    } catch (e) {
      Alert.alert(errTitle, e instanceof Error ? e.message : bd("failedToLoadCalendarFile"));
    } finally {
      setIcsLoading(false);
    }
  }, [id, booking?.id, booking?.booking_number, bd, errTitle]);

  const handleSaveToDeviceCalendar = useCallback(
    async (params: { title: string; description: string; location: string; start: Date; end: Date }) => {
      if (Platform.OS === "web") {
        Alert.alert(bd("notAvailableOnWebTitle"), bd("notAvailableOnWebBody"));
        return;
      }
      if (!id) return;
      haptic.light();
      setNativeCalLoading(true);
      try {
        const tz = resolveBookingTimezone((booking as { display_time_zone?: string | null })?.display_time_zone);
        await saveBookingToDeviceCalendar({
          bookingId: id,
          title: params.title,
          description: params.description,
          location: params.location,
          start: params.start,
          end: params.end,
          timeZone: tz,
        });
        setStoredCalendarEvent(true);
        haptic.success();
        Alert.alert(
          storedCalendarEvent ? bd("calendarUpdatedTitle") : bd("savedToCalendarTitle"),
          storedCalendarEvent ? bd("calendarUpdatedBody") : bd("savedToCalendarBody"),
        );
      } catch (e) {
        captureError(e, { scope: "device_calendar_save", bookingId: id });
        if (e instanceof DeviceCalendarUserError && e.openSettings) {
          Alert.alert(bd("calendarAccessTitle"), bd("calendarAccessBody"), [
            { text: bd("calendarGoogleCta"), onPress: () => Linking.openURL(googleCalendarUrl({ ...params, timeZone: resolveBookingTimezone((booking as { display_time_zone?: string | null })?.display_time_zone) })) },
            { text: bd("calendarOpenSettings"), onPress: () => void openAppSettings() },
            { text: "OK", style: "cancel" },
          ]);
        } else {
          const message =
            e instanceof DeviceCalendarUserError
              ? e.message
              : bd("couldNotSaveCalendarBody");
          Alert.alert(bd("couldNotSaveCalendarTitle"), message, [
            { text: bd("calendarGoogleCta"), onPress: () => Linking.openURL(googleCalendarUrl({ ...params, timeZone: resolveBookingTimezone((booking as { display_time_zone?: string | null })?.display_time_zone) })) },
            { text: "OK", style: "cancel" },
          ]);
        }
      } finally {
        setNativeCalLoading(false);
      }
    },
    [booking, bd, id, storedCalendarEvent],
  );

  const handleRefreshArrivalVerification = async () => {
    if (!id || isResending || (resendCooldownUntil != null && Date.now() < resendCooldownUntil)) return;
    setIsResending(true);
    try {
      const res = await api.post<{ data?: { arrival_otp_expires_at?: string }; error?: { message?: string; code?: string } }>(
        `/api/me/bookings/${id}/resend-arrival-otp`,
        {}
      );
      if (res.error) {
        const msg = res.error.message || bd("resendFailed");
        const retryAfter = res.error.code === "RATE_LIMITED" ? bd("rateLimitPleaseWait") : "";
        Alert.alert(errTitle, msg + retryAfter);
        if (res.error.code === "RATE_LIMITED") setResendCooldownUntil(Date.now() + 90000);
      } else {
        haptic.success();
        setResendCooldownUntil(Date.now() + 90000);
        await load();
      }
    } catch (e) {
      Alert.alert(errTitle, getApiErrorMessage(e as Error, bd("failedToResendCode")));
    } finally {
      setIsResending(false);
    }
  };

  const handleVerifyFallback = async () => {
    const code = fallbackOtp.replace(/\D/g, "");
    if (!id || isVerifying) return;
    if (code.length !== 4 && code.length !== 6) {
      Alert.alert(t("common.required"), bd("arrivalPinIncompleteBody"));
      return;
    }
    setIsVerifying(true);
    try {
      const res = await api.post<{ data?: { booking: any }; error?: { message?: string } }>(
        `/api/me/bookings/${id}/verify-arrival`,
        { otp: code }
      );
      if (res.error) {
        Alert.alert(errTitle, res.error.message || bd("verificationFailed"));
      } else {
        setFallbackOtp("");
        setShowFallbackInput(false);
        await load();
      }
    } catch (e) {
      Alert.alert(errTitle, getApiErrorMessage(e as Error, bd("failedToVerify")));
    } finally {
      setIsVerifying(false);
    }
  };

  const handleReportRunningLate = async (delayMinutes: number) => {
    if (!id) return;
    setRunningLateSubmitting(true);
    try {
      const res = await api.post<{ delay_minutes?: number }>(
        `/api/me/bookings/${encodeURIComponent(id)}/running-late`,
        { delay_minutes: delayMinutes },
      );
      if (res.error) {
        Alert.alert(bd("runningLateCouldNotSendTitle"), getApiErrorMessage(res.error, bd("runningLateTryAgainFallback")));
        return;
      }
      haptic.success();
      Alert.alert(bd("runningLateSentTitle"), bd("runningLateSentBody"));
      setRunningLateOpen(false);
      await load({ silent: true });
    } catch (e) {
      Alert.alert(bd("runningLateCouldNotSendTitle"), getApiErrorMessage(e as Error, bd("runningLateTryAgainFallback")));
    } finally {
      setRunningLateSubmitting(false);
    }
  };

  if (loading && !booking) {
    return (
      <>
        <Stack.Screen options={{ title: bd("stackTitle"), headerBackTitle: bd("backHeader") }} />
        <View style={{ flex: 1, backgroundColor: Colors.white, padding: 16 }}>
          <Skeleton width="45%" height={20} />
          <Skeleton width="70%" height={14} style={{ marginTop: 10 }} />
          <Skeleton width="100%" height={120} borderRadius={12} style={{ marginTop: 20 }} />
          <Skeleton width="100%" height={88} borderRadius={12} style={{ marginTop: 12 }} />
          <Skeleton width="100%" height={88} borderRadius={12} style={{ marginTop: 12 }} />
          <Skeleton width="100%" height={48} borderRadius={12} style={{ marginTop: 20 }} />
        </View>
      </>
    );
  }

  if (error && !booking) {
    return (
      <>
        <Stack.Screen options={{ title: bd("stackTitle"), headerBackTitle: bd("backHeader") }} />
        <View style={{ flex: 1, backgroundColor: Colors.white, padding: 24, alignItems: "center", justifyContent: "center" }}>
          <Text style={{ color: Colors.gray[600], marginBottom: 16 }}>{error}</Text>
          <TouchableOpacity onPress={() => load()} style={{ backgroundColor: Colors.primary, paddingHorizontal: 24, paddingVertical: 12, borderRadius: 12 }}>
            <Text style={{ color: Colors.white, fontWeight: "600" }}>{bd("retry")}</Text>
          </TouchableOpacity>
        </View>
      </>
    );
  }

  if (!booking) return null;

  const provider = booking.provider;
  // Effective lifecycle: if payment has actually settled, treat a stuck
  // `pending_payment` row as `pending` for all UI rules on this screen.
  const _bookingOutstanding = (booking as any).outstanding_balance;
  const _effectiveStatus = resolveEffectiveBookingLifecycleStatus({
    status: booking.status,
    paymentStatus: booking.payment_status,
    outstandingBalance: _bookingOutstanding,
  });
  const lifecycleDisplay = getBookingLifecycleDisplay({
    status: booking.status,
    providerName: provider?.business_name,
    paymentStatus: booking.payment_status,
    outstandingBalance: _bookingOutstanding,
    lifecycleHint: ((booking as { lifecycle_hint?: CustomerLifecycleHint }).lifecycle_hint ??
      null) as CustomerLifecycleHint,
    depositDueAt: showDepositPayChoice
      ? (booking as { deposit_due_at?: string | null }).deposit_due_at
      : null,
  });
  const paymentDisplay = getBookingPaymentDisplay({
    paymentStatus: booking.payment_status,
    paymentProvider: (booking as any).payment_provider,
    outstandingBalance: _bookingOutstanding,
    paymentOption: (booking as any).payment_option,
    depositRequired: (booking as any).deposit_required,
  });
  const location = booking.location;
  const services = booking.services ?? booking.booking_services ?? [];
  const isActive = ["pending", "confirmed", "started", "in_progress", "waiting", "checked_in"].includes(_effectiveStatus);
  const isAtHome = booking.location_type === "at_home";
  const lifecycleHint = ((booking as { lifecycle_hint?: CustomerLifecycleHint }).lifecycle_hint ??
    null) as CustomerLifecycleHint;
  const providerDisplayName = provider?.business_name || bd("providerFallback");
  const paymentDisplayInput = {
    paymentStatus: booking.payment_status,
    paymentProvider: (booking as any).payment_provider,
    outstandingBalance: _bookingOutstanding,
    paymentOption: (booking as any).payment_option,
    depositRequired: (booking as any).deposit_required,
  };
  const localizedLifecycleTitle = customerLifecycleTitle(_effectiveStatus, lifecycleHint, bd);
  const localizedLifecycleDescription = customerLifecycleDescription(
    _effectiveStatus,
    lifecycleHint,
    providerDisplayName,
    bd,
  );
  const localizedPaymentChipLabel = customerPaymentDisplayLabel(paymentDisplayInput, bd);
  const pendingSlaCopy = lifecycleDisplay.isAwaitingProviderConfirmation &&
    !(booking as { recurring_series_id?: string | null }).recurring_series_id
    ? ((booking as { pending_confirmation_sla?: { body?: string } }).pending_confirmation_sla ??
      pendingConfirmationSlaDisplay({
        scheduledAt: booking.scheduled_at ?? booking.selected_datetime,
        createdAt: (booking as { created_at?: string }).created_at,
        paymentStatus: booking.payment_status,
        timezone:
          (booking.provider as { timezone?: string | null } | undefined)?.timezone ??
          (booking as { display_time_zone?: string | null }).display_time_zone,
        workingHours: (location?.working_hours ?? null) as
          | import("@beautonomi/utils").WorkingHoursJson
          | null,
        settings: slaSettingsFromHours(
          booking.provider as {
            confirmation_sla_hours?: number | null;
            unconfirmed_expire_hours_before_slot?: number | null;
          } | undefined,
        ),
      }))
    : null;
  const customerRunningLateAt = (booking as { customer_running_late_at?: string | null })
    .customer_running_late_at;
  const customerRunningLateMinutes = (booking as { customer_running_late_minutes?: number | null })
    .customer_running_late_minutes;
  const providerLateAckAt = (booking as { provider_late_ack_at?: string | null }).provider_late_ack_at;
  const lifecycleBanner = lifecycleHintBanner(lifecycleHint, bd);
  const apiCanReportRunningLate = (booking as { can_report_running_late?: boolean })
    .can_report_running_late;
  const canReportRunningLate =
    typeof apiCanReportRunningLate === "boolean"
      ? apiCanReportRunningLate
      : false;
  const isExpiredPending = isExpiredPendingBooking(booking);
  const canCancel = isActive && !["started", "in_progress", "waiting", "checked_in"].includes(_effectiveStatus);
  const customerReschedule = (booking as {
    customer_reschedule?: { allowed?: boolean; code?: string; hours_before?: number };
  }).customer_reschedule;
  const rescheduleAllowed = customerReschedule?.allowed !== false;
  const rescheduleCutoffNote =
    customerReschedule?.allowed === false &&
    customerReschedule?.code === "CUSTOMER_RESCHEDULE_CUTOFF";
  const canShowReschedule = canCancel && rescheduleAllowed;
  const bookingNumberFull =
    typeof booking.booking_number === "string" ? booking.booking_number.trim() : "";
  const bookingRef = bookingNumberFull || (booking.id ? booking.id.slice(0, 8).toUpperCase() : "");
  const helpUrl = (onDemandConfig?.ui_copy as Record<string, string> | undefined)?.waiting_help_url?.trim();

  /** House-call journey is over — do not treat historical timestamps as "still en route". */
  const isHouseCallJourneyClosed = ["completed", "cancelled", "no_show"].includes(_effectiveStatus);
  const isProviderEnRoute =
    isAtHome &&
    !isHouseCallJourneyClosed &&
    booking.current_stage === "provider_on_way";
  const isProviderArrived =
    isAtHome &&
    !isHouseCallJourneyClosed &&
    (booking.current_stage === "provider_arrived" ||
      !!(booking as { provider_arrived_at?: string | null }).provider_arrived_at);
  const estimatedArrival = parseValidDate((booking as any).estimated_arrival);

  const customerTrackingSteps = buildCustomerTrackingSteps({
    status: booking.status,
    locationType: booking.location_type,
    currentStage: booking.current_stage,
    arrivalOtpVerified: booking.arrival_otp_verified,
  });

  const trackingMilestoneLabel = (key: CustomerTrackingStepKey): string => {
    switch (key) {
      case "received":
        return bd("milestoneRequestReceived");
      case "accepted":
        return bd("milestoneConfirmedByProvider");
      case "salonCheckedIn":
        return bd("statusCheckedIn");
      case "enRoute":
        return bd("milestoneProviderEnRoute");
      case "arrived":
        return bd("milestoneProviderArrived");
      case "inProgress":
        return bd("milestoneServiceInProgress");
      case "completed":
        return bd("milestoneCompleted");
      case "cancelled":
        return bd("milestoneBookingCancelled");
      case "no_show":
        return bd("statusNoShow");
      default:
        return key;
    }
  };

  const trackingStatusHeadline = (() => {
    if (_effectiveStatus === "completed") return bd("statusServiceCompleted");
    if (_effectiveStatus === "started" || _effectiveStatus === "in_progress") {
      return bd("statusServiceInProgress");
    }
    if (_effectiveStatus === "cancelled") return bd("statusBookingCancelled");
    if (_effectiveStatus === "no_show") return bd("statusNoShow");
    if (_effectiveStatus === "pending_payment") return bd("statusPaymentPending");
    if (_effectiveStatus === "pending") return bd("statusAwaitingConfirmation");
    if (_effectiveStatus === "waiting" || _effectiveStatus === "checked_in") {
      return bd("statusCheckedIn");
    }
    if (!isAtHome && booking.current_stage === "client_arrived") {
      return bd("statusCheckedIn");
    }
    if (isProviderArrived) return bd("statusProviderArrived");
    if (isProviderEnRoute) return bd("statusProviderEnRoute");
    if (_effectiveStatus === "confirmed") return bd("statusVisitConfirmed");
    return localizedLifecycleTitle;
  })();

  const detailAddonRows = Array.isArray((booking as any).addons)
    ? ((booking as any).addons as Record<string, unknown>[])
    : Array.isArray((booking as any).booking_addons)
      ? ((booking as any).booking_addons as Record<string, unknown>[])
      : [];
  const platformFeeAmount = Number((booking as any).platform_fee_amount ?? (booking as any).service_fee_amount ?? 0);
  const rawPlatformFeePercentage = Number(
    (booking as any).platform_fee_percentage ?? (booking as any).service_fee_percentage ?? 0,
  );
  const platformFeePercentage =
    Number.isFinite(rawPlatformFeePercentage) && rawPlatformFeePercentage > 0
      ? rawPlatformFeePercentage <= 1
        ? rawPlatformFeePercentage * 100
        : rawPlatformFeePercentage
      : 0;
  const packageName = (booking as { package_name?: string | null }).package_name;
  const promotionDiscountAmount = Number((booking as any).promotion_discount_amount || 0);
  const loyaltyDiscountAmount = Number((booking as any).loyalty_discount_amount || 0);
  const membershipDiscountAmount = Number((booking as any).membership_discount_amount || 0);
  const genericDiscountAmount =
    packageName ||
    promotionDiscountAmount > 0 ||
    loyaltyDiscountAmount > 0 ||
    membershipDiscountAmount > 0
      ? 0
      : Math.max(0, Number(booking.discount_amount || 0));

  /** Subtotal / tax / fees / total — same figures as Receipt (Details tab parity). */
  const renderPaymentBreakdownCore = () => {
    const bookingCurrency = booking.currency || getTenantDefaultCurrency();
    const moneyFmt = (amount: number) => formatMoney(amount, bookingCurrency);
    const statement = (booking as { statement?: Parameters<typeof BookingStatementCard>[0]["statement"]; booking_statement_v1?: boolean })
      .statement;
    const statementEnabled = (booking as { booking_statement_v1?: boolean }).booking_statement_v1 !== false;
    if (statementEnabled && statement?.totals) {
      return (
        <BookingStatementCard
          statement={statement}
          labels={{
            extraCharges: bd("additionalChargesTitle"),
            payments: bd("paymentTotalPaid"),
            refunds: bd("paymentStatusRefunded"),
            netPaid: bd("paymentNetPaid"),
            balanceDue: bd("paymentOutstandingBalance"),
            settled: bd("paymentSettled"),
            bookingProtection: bd("paymentPlatformFee"),
            bookingProtectionPct: (pct) => bd("paymentPlatformFeePct", { rate: pct }),
            membership: bd("paymentMembership"),
            travel: bd("paymentTravelFee"),
            tip: bd("paymentTip"),
            subtotal: bd("paymentSubtotal"),
            total: bd("paymentTotal"),
            paidOn: (date) => bd("additionalChargePaidOn", { date }),
            promotion: bd("paymentPromotion"),
            loyalty: bd("paymentLoyalty"),
            packageDiscount: bd("paymentPackage"),
            cancellationFee: bd("paymentCancellationFee"),
            grandTotal: bd("paymentTotal"),
            grossPaid: bd("paymentTotalPaid"),
            chargePaid: bd("additionalChargePaid"),
            chargePending: bd("additionalChargePending"),
            chargeAwaitingPayment: bd("additionalChargeAwaitingPayment"),
            chargeDeclined: bd("additionalChargeDeclined"),
            chargeRefunded: bd("paymentStatusRefunded"),
            chargePartiallyRefunded: bd("paymentStatusPartiallyRefunded"),
          }}
        />
      );
    }
    return (
    <>
      {packageName ? (
        <View style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 4 }}>
          <Text style={{ fontSize: 14, color: Colors.gray[500] }}>{bd("paymentPackage")}</Text>
          <Text
            style={{ fontSize: 14, color: Colors.gray[700], flex: 1, textAlign: endTextAlign(), marginStart: 12 }}
            numberOfLines={2}
          >
            {packageName}
          </Text>
        </View>
      ) : null}
      {collectBookingAddonLines(booking).map((line) => (
        <View key={line.id} style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 4 }}>
          <Text style={{ fontSize: 14, color: Colors.gray[700], flex: 1, marginEnd: 12 }}>{bookingAddonLineLabel(line)}</Text>
          <Text style={{ fontSize: 14, color: Colors.gray[700] }}>{moneyFmt(line.totalPrice)}</Text>
        </View>
      ))}
      {collectBookingProductLines(booking).map((line) => (
        <View key={line.id} style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 4 }}>
          <Text style={{ fontSize: 14, color: Colors.gray[700], flex: 1, marginEnd: 12 }}>{bookingProductLineLabel(line)}</Text>
          <Text style={{ fontSize: 14, color: Colors.gray[700] }}>{moneyFmt(line.totalPrice)}</Text>
        </View>
      ))}
      {booking.subtotal != null && (
        <View style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 4 }}>
          <Text style={{ fontSize: 14, color: Colors.gray[500] }}>{bd("paymentSubtotal")}</Text>
          <Text style={{ fontSize: 14, color: Colors.gray[700] }}>
            {moneyFmt(Number(booking.subtotal) || 0)}
          </Text>
        </View>
      )}
      {booking.tax_amount > 0 && (
        <View style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 4 }}>
          <Text style={{ fontSize: 14, color: Colors.gray[500] }}>
            {Number((booking as any).tax_rate || 0) > 0
              ? bd("paymentTaxWithRate", { rate: Number((booking as any).tax_rate) })
              : bd("paymentTax")}
          </Text>
          <Text style={{ fontSize: 14, color: Colors.gray[700] }}>{moneyFmt(Number(booking.tax_amount))}</Text>
        </View>
      )}
      {genericDiscountAmount > 0 && (
        <View style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 4 }}>
          <Text style={{ fontSize: 14, color: Colors.gray[500] }}>{bd("paymentDiscount")}</Text>
          <Text style={{ fontSize: 14, color: "#16a34a" }}>-{moneyFmt(genericDiscountAmount)}</Text>
        </View>
      )}
      {loyaltyDiscountAmount > 0 && (
        <View style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 4 }}>
          <Text style={{ fontSize: 14, color: Colors.gray[500] }}>
            {Number((booking as any).loyalty_points_used || 0) > 0
              ? bd("paymentLoyaltyPts", {
                  points: Number((booking as any).loyalty_points_used).toLocaleString(),
                })
              : bd("paymentLoyalty")}
          </Text>
          <Text style={{ fontSize: 14, color: "#16a34a" }}>-{moneyFmt(loyaltyDiscountAmount)}</Text>
        </View>
      )}
      {membershipDiscountAmount > 0 && (
        <View style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 4 }}>
          <Text style={{ fontSize: 14, color: Colors.gray[500] }}>{bd("paymentMembership")}</Text>
          <Text style={{ fontSize: 14, color: "#16a34a" }}>-{moneyFmt(membershipDiscountAmount)}</Text>
        </View>
      )}
      {promotionDiscountAmount > 0 && (
        <View style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 4 }}>
          <Text style={{ fontSize: 14, color: Colors.gray[500] }}>{bd("paymentPromotion")}</Text>
          <Text style={{ fontSize: 14, color: "#16a34a" }}>-{moneyFmt(promotionDiscountAmount)}</Text>
        </View>
      )}
      {Number((booking as any).travel_fee) > 0 && (
        <View style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 4 }}>
          <Text style={{ fontSize: 14, color: Colors.gray[500] }}>{bd("paymentTravelFee")}</Text>
          <Text style={{ fontSize: 14, color: Colors.gray[700] }}>{moneyFmt(Number((booking as any).travel_fee))}</Text>
        </View>
      )}
      {platformFeeAmount > 0 && (
        <View style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 4 }}>
          <Text style={{ fontSize: 14, color: Colors.gray[500] }}>
            {platformFeePercentage > 0
              ? bd("paymentPlatformFeePct", {
                  rate: platformFeePercentage.toFixed(platformFeePercentage % 1 === 0 ? 0 : 1),
                })
              : bd("paymentPlatformFee")}
          </Text>
          <Text style={{ fontSize: 14, color: Colors.gray[700] }}>{moneyFmt(platformFeeAmount)}</Text>
        </View>
      )}
      {Number((booking as any).tip_amount) > 0 && (
        <View style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 4 }}>
          <Text style={{ fontSize: 14, color: Colors.gray[500] }}>{bd("paymentTip")}</Text>
          <Text style={{ fontSize: 14, color: Colors.gray[700] }}>{moneyFmt(Number((booking as any).tip_amount))}</Text>
        </View>
      )}
      {Number((booking as any).cancellation_fee) > 0 && (
        <View style={{ flexDirection: "row", justifyContent: "space-between", marginBottom: 4 }}>
          <Text style={{ fontSize: 14, color: Colors.gray[500] }}>{bd("paymentCancellationFee")}</Text>
          <Text style={{ fontSize: 14, color: Colors.gray[700] }}>{moneyFmt(Number((booking as any).cancellation_fee))}</Text>
        </View>
      )}
      <View style={{ flexDirection: "row", justifyContent: "space-between", borderTopWidth: 1, borderTopColor: Colors.gray[200], paddingTop: 8, marginTop: 4 }}>
        <Text style={{ fontSize: 16, fontWeight: "700", color: Colors.gray[900] }}>{bd("paymentTotal")}</Text>
        <Text style={{ fontSize: 16, fontWeight: "700", color: Colors.gray[900] }}>{moneyFmt(Number(booking.total_amount || 0))}</Text>
      </View>
      {(booking as any).deposit_required && (booking as any).payment_option === "deposit" && Number((booking as any).deposit_amount || 0) > 0 && (
        <View style={{ marginTop: 6, flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
          <Text style={{ fontSize: 13, color: Colors.gray[600] }}>
{(booking as any).deposit_percentage ? bd("paymentDepositPct", { pct: String((booking as any).deposit_percentage) }) : bd("paymentDeposit")}
          </Text>
          <Text style={{ fontSize: 13, fontWeight: "600", color: Colors.gray[700] }}>
            {moneyFmt(Number((booking as any).deposit_amount))}
          </Text>
        </View>
      )}
      {/* §Finance-truth 2026-05: payments breakdown — wallet/gift are payment
          methods, not discounts. Migration 582 makes `total_paid` include
          wallet/gift settlement amounts, so we show the canonical breakdown
          (wallet → gift card → card/online → total paid) rather than treating
          wallet/gift as deductions from total. */}
      {(() => {
        const walletPaid = Number((booking as any).wallet_amount || 0);
        const giftPaid = Number((booking as any).gift_card_amount || 0);
        const totalPaid = Number((booking as any).total_paid || 0);
        const otherPaid = Math.max(0, subtractMoney(subtractMoney(totalPaid, walletPaid), giftPaid));
        if (walletPaid <= 0 && giftPaid <= 0 && totalPaid <= 0) return null;
        return (
          <View style={{ marginTop: 8 }}>
            {walletPaid > 0 && (
              <View style={{ marginTop: 4, flexDirection: "row", justifyContent: "space-between" }}>
                <Text style={{ fontSize: 13, color: Colors.gray[600] }}>{bd("paymentPaidWallet")}</Text>
                <Text style={{ fontSize: 13, fontWeight: "600", color: Colors.gray[700] }}>
                  {moneyFmt(walletPaid)}
                </Text>
              </View>
            )}
            {giftPaid > 0 && (
              <View style={{ marginTop: 4, flexDirection: "row", justifyContent: "space-between" }}>
                <Text style={{ fontSize: 13, color: Colors.gray[600] }}>{bd("paymentPaidGiftCard")}</Text>
                <Text style={{ fontSize: 13, fontWeight: "600", color: Colors.gray[700] }}>
                  {moneyFmt(giftPaid)}
                </Text>
              </View>
            )}
            {otherPaid > 0 && (
              <View style={{ marginTop: 4, flexDirection: "row", justifyContent: "space-between" }}>
                <Text style={{ fontSize: 13, color: Colors.gray[600] }}>{bd("paymentPaidCardOther")}</Text>
                <Text style={{ fontSize: 13, fontWeight: "600", color: Colors.gray[700] }}>
                  {moneyFmt(otherPaid)}
                </Text>
              </View>
            )}
            {totalPaid > 0 && (
              <View
                style={{
                  marginTop: 6,
                  paddingTop: 6,
                  borderTopWidth: 1,
                  borderTopColor: Colors.gray[100],
                  flexDirection: "row",
                  justifyContent: "space-between",
                }}
              >
                <Text style={{ fontSize: 13, color: Colors.gray[600], fontWeight: "600" }}>{bd("paymentTotalPaid")}</Text>
                <Text style={{ fontSize: 13, fontWeight: "700", color: Colors.gray[700] }}>
                  {moneyFmt(totalPaid)}
                </Text>
              </View>
            )}
          </View>
        );
      })()}
      {booking.payment_status && (
        <View style={{ marginTop: 8, flexDirection: "row", alignItems: "center" }}>
          <View
            style={{
              height: 8,
              width: 8,
              borderRadius: 4,
              marginEnd: 8,
              backgroundColor:
                Number(booking.outstanding_balance) > 0
                  ? "#F59E0B"
                  : bookingPaymentToneColor(paymentDisplay.tone),
            }}
          />
          <Text style={{ fontSize: 12, color: Colors.gray[500] }}>
            {localizedPaymentChipLabel}
          </Text>
        </View>
      )}
      {Number(booking.outstanding_balance) > 0 && (
        <View style={{ marginTop: 6, flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
          <Text style={{ fontSize: 13, color: Colors.gray[600] }}>{bd("paymentOutstandingBalance")}</Text>
          <Text style={{ fontSize: 14, fontWeight: "600", color: "#B45309" }}>
            {moneyFmt(Number(booking.outstanding_balance))}
          </Text>
        </View>
      )}
      {isCashBooking && Number(booking.outstanding_balance) > 0 && (
        <View style={{ marginTop: 8, backgroundColor: "#FEF3C7", borderRadius: 8, padding: 10 }}>
          <Text style={{ fontSize: 13, color: "#92400E" }}>
            {booking.location_type === "at_home"
              ? bd("paymentCashAtHome")
              : bd("paymentCashAtSalon")}
          </Text>
        </View>
      )}
    </>
    );
  };

  const handlePayAdditionalCharge = async (chargeId: string, chargeAmount: number) => {
    if (!id || !booking) return;
    haptic.light();
    setAdditionalChargePayLoadingId(chargeId);
    const chargeReturnTo = `/(app)/booking-detail?id=${encodeURIComponent(id)}&focus=additional_charge&charge_id=${encodeURIComponent(chargeId)}`;
    try {
      const hasToken = await hasSupabaseAccessToken();
      if (!hasToken) {
        setAdditionalChargePayLoadingId(null);
        pushLoginWithReturnTo(chargeReturnTo);
        return;
      }
      const res = await api.post<{
        authorization_url?: string;
        fully_settled?: boolean;
        reference?: string;
      }>(`/api/me/bookings/${id}/additional-charges/${chargeId}/pay`, {
        callback_url: getCustomerPaystackAuthReturnUrl(
          `/account-settings/bookings/${encodeURIComponent(id)}/payment-callback`,
        ),
        use_wallet: additionalPayUseWallet,
        ...(additionalPayGiftCode.trim()
          ? { gift_card_code: additionalPayGiftCode.trim().toUpperCase() }
          : {}),
      }, { timeout: 120_000 });
      if (res.error) {
        if (await redirectLoginIfAuthRequired(chargeReturnTo, res.error)) {
          setAdditionalChargePayLoadingId(null);
          return;
        }
        Alert.alert(errTitle, getApiErrorMessage(res.error, bd("couldNotStartAdditionalChargePayment")));
        return;
      }
      if (res.data?.fully_settled) {
        haptic.success();
        trackAdditionalChargePaid(id, chargeId, chargeAmount);
        await load();
        return;
      }
      const url = res.data?.authorization_url;
      if (!url) {
        Alert.alert(errTitle, bd("paymentLinkNotReceived"));
        return;
      }
      if (Platform.OS === "web") {
        window.location.assign(url);
        return;
      } else {
        const returnUrl = getNativePaystackReturnUrl(CUSTOMER_NATIVE_PAYSTACK_PATHS.booking);
        let paymentReference = res.data?.reference ?? null;
        if (paymentReference) {
          markReferenceProcessing(paymentReference);
        }
        const checkoutResult = await payRemainingCheckout.waitForCheckout(url, {
          title: bd("payAdditionalChargeTitle"),
          returnUrl,
          matchSuccess: (rawUrl) =>
            (matchesPaystackAuthSessionReturn(rawUrl, returnUrl) ||
              matchesBookingPaymentCallbackReturnUrl(rawUrl, id)) &&
            !isCancelledPaystackUrl(rawUrl),
          matchCancel: (rawUrl) => isCancelledPaystackUrl(rawUrl),
        });
        if (checkoutResult.outcome === "start_failed") {
          Alert.alert(errTitle, bd("couldNotStartPayment"));
          return;
        }
        if (checkoutResult.outcome === "cancel") {
          if (paymentReference) {
            void verifyPaystackWithRetry(paymentReference, {
              redirectStatus: "cancelled",
              maxAttempts: 1,
            });
          }
          Alert.alert(
            bd("paymentPendingTitle"),
            bd("paymentCancelledRetryBody"),
          );
          return;
        }
        let checkoutSessionId: string | null = null;
        let checkoutTransactionId: string | null = null;
        if (checkoutResult.outcome === "success" && checkoutResult.url) {
          const parsed = parseOnlineCheckoutReturnUrl(checkoutResult.url);
          if (parsed.status === "failed" || parsed.status === "cancelled") {
            const failRef = parsed.reference || paymentReference;
            if (failRef) {
              void verifyPaystackWithRetry(failRef, {
                redirectStatus: parsed.status,
                sessionId: parsed.sessionId,
                transactionId: parsed.transactionId,
                maxAttempts: 1,
              });
            }
            Alert.alert(
              bd("paymentPendingTitle"),
              bd("paymentCancelledRetryBody"),
            );
            return;
          }
          if (parsed.reference) paymentReference = parsed.reference;
          checkoutSessionId = parsed.sessionId;
          checkoutTransactionId = parsed.transactionId;
        }
        if (paymentReference) {
          await verifyPaystackWithRetry(paymentReference, {
            sessionId: checkoutSessionId,
            transactionId: checkoutTransactionId,
          });
        }
      }

      const MAX_ATTEMPTS = 10;
      const POLL_INTERVAL_MS = 2000;
      let chargePaid = false;
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        try {
          const check = await api.get<{ additional_charges?: Array<{ id?: string; status?: string }> }>(
            `/api/me/bookings/${encodeURIComponent(id)}`,
          );
          const row = (check.data?.additional_charges ?? []).find((c) => c.id === chargeId);
          if (String(row?.status ?? "").toLowerCase() === "paid") {
            chargePaid = true;
            break;
          }
        } catch {
          /* ignore poll errors */
        }
        if (attempt < MAX_ATTEMPTS - 1) {
          await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
        }
      }

      if (chargePaid) {
        haptic.success();
        trackAdditionalChargePaid(id, chargeId, chargeAmount);
        await load();
      } else {
        Alert.alert(bd("paymentPendingTitle"), bd("paymentPendingBody"));
        await load({ silent: true });
      }
    } catch (e) {
      Alert.alert(errTitle, getApiErrorMessage(e as Error, bd("couldNotPayAdditionalCharge")));
    } finally {
      setAdditionalChargePayLoadingId(null);
    }
  };
  payAdditionalChargeRef.current = handlePayAdditionalCharge;

  const handleApproveRejectCharge = async (chargeId: string, approved: boolean) => {
    if (!id || !booking) return;
    haptic.light();
    setAdditionalChargeApproveLoadingId(chargeId);
    try {
      const res = await api.post<{ message?: string }>(
        `/api/me/bookings/${id}/approve-payment`,
        { charge_id: chargeId, approved }
      );
      if (res.error) {
        Alert.alert(errTitle, getApiErrorMessage(res.error, approved ? bd("couldNotApproveCharge") : bd("couldNotRejectCharge")));
        return;
      }
      haptic.success();
      await load({ silent: true });
    } catch (e) {
      Alert.alert(errTitle, getApiErrorMessage(e as Error, approved ? bd("couldNotApproveCharge") : bd("couldNotRejectCharge")));
    } finally {
      setAdditionalChargeApproveLoadingId(null);
    }
  };

  const handlePayAdditionalChargeWithCardOnFile = async (chargeId: string, savedPaymentMethodId: string, email: string) => {
    if (!id || !booking) return;
    haptic.light();
    setAdditionalChargeCardLoadingId(chargeId);
    const cardChargeReturnTo = `/(app)/booking-detail?id=${encodeURIComponent(id)}&focus=additional_charge&charge_id=${encodeURIComponent(chargeId)}`;
    try {
      const hasToken = await hasSupabaseAccessToken();
      if (!hasToken) {
        setAdditionalChargeCardLoadingId(null);
        pushLoginWithReturnTo(cardChargeReturnTo);
        return;
      }
      const res = await api.post<{ reference?: string; status?: string }>(
        `/api/payments/charge-saved-card`,
        {
          payment_method_id: savedPaymentMethodId,
          email,
          metadata: {
            booking_id: id,
            additional_charge_id: chargeId,
            payment_type: "additional_charge",
          },
        },
        { timeout: 120_000 },
      );
      if (res.error) {
        if (await redirectLoginIfAuthRequired(cardChargeReturnTo, res.error)) {
          setAdditionalChargeCardLoadingId(null);
          return;
        }
        Alert.alert(errTitle, getApiErrorMessage(res.error, bd("couldNotChargeSavedCard")));
        return;
      }
      const txStatus = String(
        (res.data as { status?: string; transaction?: { status?: string } } | null)?.status ??
          (res.data as { transaction?: { status?: string } } | null)?.transaction?.status ??
          "",
      ).toLowerCase();
      if (txStatus && txStatus !== "success") {
        Alert.alert(bd("paymentPendingTitle"), bd("paymentPendingBody"));
        await load({ silent: true });
        return;
      }

      const MAX_ATTEMPTS = 10;
      const POLL_INTERVAL_MS = 2000;
      let chargePaid = false;
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        try {
          const check = await api.get<{ additional_charges?: Array<{ id?: string; status?: string }> }>(
            `/api/me/bookings/${encodeURIComponent(id)}`,
          );
          const row = (check.data?.additional_charges ?? []).find((c) => c.id === chargeId);
          if (String(row?.status ?? "").toLowerCase() === "paid") {
            chargePaid = true;
            break;
          }
        } catch {
          /* ignore poll errors */
        }
        if (attempt < MAX_ATTEMPTS - 1) {
          await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
        }
      }

      if (chargePaid) {
        haptic.success();
        const chargeRow = ((booking.additional_charges ?? []) as Array<{ id?: string; amount?: number }>).find(
          (c) => c.id === chargeId,
        );
        trackAdditionalChargePaid(
          id,
          chargeId,
          Number((chargeRow as { amount?: number } | undefined)?.amount ?? 0),
        );
        Alert.alert(bd("additionalChargePaidTitle"), bd("additionalChargePaidBody"));
      } else {
        Alert.alert(bd("paymentPendingTitle"), bd("paymentPendingBody"));
      }
      await load({ silent: true });
    } catch (e) {
      Alert.alert(errTitle, getApiErrorMessage(e as Error, bd("couldNotChargeSavedCard")));
    } finally {
      setAdditionalChargeCardLoadingId(null);
    }
  };

  const renderSplitTenderOptions = (opts: {
    useWallet: boolean;
    onUseWallet: (v: boolean) => void;
    giftCode: string;
    onGiftCode: (v: string) => void;
  }) => {
    return (
      <View style={{ marginBottom: 12 }}>
        {walletBalance > 0 ? (
          <Pressable
            onPress={() => opts.onUseWallet(!opts.useWallet)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              paddingVertical: 10,
              paddingHorizontal: 12,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: opts.useWallet ? Colors.primary : Colors.gray[200],
              backgroundColor: opts.useWallet ? "rgba(255,0,119,0.06)" : "#fff",
              marginBottom: 8,
            }}
          >
            <Ionicons
              name={opts.useWallet ? "checkbox" : "square-outline"}
              size={20}
              color={opts.useWallet ? Colors.primary : Colors.gray[400]}
              style={{ marginEnd: 8 }}
            />
            <Text style={{ fontSize: 14, color: Colors.gray[800], flex: 1 }}>
{bd("paymentUseWallet", { amount: formatMoney(walletBalance, booking?.currency || "ZAR") })}
            </Text>
          </Pressable>
        ) : null}
        <Text style={{ fontSize: 12, color: Colors.gray[500], marginBottom: 4 }}>{bd("paymentGiftCardOptional")}</Text>
        <TextInput
          value={opts.giftCode}
          onChangeText={opts.onGiftCode}
          placeholder={bd("paymentGiftCardPlaceholder")}
          autoCapitalize="characters"
          style={{
            borderWidth: 1,
            borderColor: Colors.gray[200],
            borderRadius: 10,
            paddingHorizontal: 12,
            paddingVertical: 10,
            fontSize: 14,
            backgroundColor: "#fff",
          }}
        />
        {user && !opts.giftCode.trim() ? (
          <OwnedGiftCardPicker
            cards={ownedGiftCards}
            formatCurrency={(amount, cur) => formatMoney(amount, cur || giftPickerCurrency)}
            onSelect={(code) => opts.onGiftCode(code)}
          />
        ) : null}
      </View>
    );
  };

  const renderAdditionalChargesSection = () => {
    const charges = booking?.additional_charges ?? [];
    if (charges.length === 0) return null;
    const hasUnpaid = charges.some(
      (c: { status?: string }) => c.status === "pending" || c.status === "approved",
    );
    return (
      <View style={{ marginBottom: 16, borderRadius: 12, borderWidth: 1, borderColor: Colors.gray[200], backgroundColor: Colors.gray[50], padding: 12 }}>
        <Text style={{ fontSize: 14, fontWeight: "600", color: Colors.gray[900], marginBottom: 8 }}>{bd("additionalChargesTitle")}</Text>
        {hasUnpaid
          ? renderSplitTenderOptions({
              useWallet: additionalPayUseWallet,
              onUseWallet: setAdditionalPayUseWallet,
              giftCode: additionalPayGiftCode,
              onGiftCode: setAdditionalPayGiftCode,
            })
          : null}
        {charges.map((c: any, idx: number) => {
          const isPending = c.status === "pending";
          const isApproved = c.status === "approved";
          const unpaid = isPending || isApproved;
          const cur = (c.currency as string | undefined) || booking.currency;
          const statusRaw = typeof c.status === "string" ? c.status : "";
          const statusLabel =
            statusRaw === "partially_refunded"
              ? bd("paymentStatusPartiallyRefunded")
              : statusRaw === "refunded"
                ? bd("paymentStatusRefunded")
                : statusRaw === "paid"
                  ? bd("additionalChargePaid")
                  : statusRaw === "pending"
                    ? bd("additionalChargePending")
                    : statusRaw === "approved"
                      ? bd("additionalChargeAwaitingPayment")
                      : statusRaw === "rejected"
                        ? bd("additionalChargeDeclined")
                        : bd("additionalChargeDefault");
          const chargeLoadingThis = additionalChargePayLoadingId === String(c.id);
          const approveLoadingThis = additionalChargeApproveLoadingId === String(c.id);
          const cardLoadingThis = additionalChargeCardLoadingId === String(c.id);
          const anyLoading = chargeLoadingThis || approveLoadingThis || cardLoadingThis;
          return (
            <View
              key={String(c.id ?? idx)}
              style={{
                paddingVertical: 8,
                borderBottomWidth: idx < charges.length - 1 ? 1 : 0,
                borderBottomColor: Colors.gray[100],
                ...(highlightedChargeId === String(c.id)
                  ? { backgroundColor: "#FFF7ED", borderRadius: 8, paddingHorizontal: 6, marginHorizontal: -6 }
                  : {}),
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between" }}>
                <View style={{ flex: 1, marginEnd: 8 }}>
                  <Text style={{ fontSize: 14, color: Colors.gray[800] }}>{c.description || bd("additionalChargeDefault")}</Text>
                  <Text style={{ fontSize: 13, color: Colors.gray[500] }}>
                    {formatMoney(Number(c.amount || 0), cur)}
                  </Text>
                  {c.paid_at ? (
                    <Text style={{ fontSize: 12, color: Colors.gray[400], marginTop: 2 }}>{bd("additionalChargePaidOn", { date: new Date(c.paid_at).toLocaleDateString() })}</Text>
                  ) : null}
                </View>
                {!unpaid && (
                  <View
                    style={{
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      borderRadius: 8,
                      backgroundColor:
                        c.status === "paid"
                          ? "#DCFCE7"
                          : c.status === "rejected"
                            ? "#FEE2E2"
                            : c.status === "refunded" || c.status === "partially_refunded"
                              ? "#FEF3C7"
                              : Colors.gray[100],
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: "600",
                        textTransform: "capitalize",
                        color: c.status === "paid" ? "#15803d" : c.status === "rejected" ? "#B91C1C" : Colors.gray[700],
                      }}
                    >
                      {statusLabel || "—"}
                    </Text>
                  </View>
                )}
              </View>
              {unpaid && (
                <View style={{ marginTop: 8, gap: 6 }}>
                  {isPending && (
                    <View style={{ flexDirection: "row", gap: 8 }}>
                      <TouchableOpacity
                        onPress={() => void handleApproveRejectCharge(String(c.id), true)}
                        disabled={anyLoading}
                        style={{ flex: 1, borderWidth: 1, borderColor: Colors.primary, borderRadius: 8, paddingVertical: 8, alignItems: "center" }}
                        accessibilityRole="button"
                        accessibilityLabel={bd("approveAdditionalChargeA11y")}
                      >
                        {approveLoadingThis ? (
                          <ActivityIndicator size="small" color={Colors.primary} />
                        ) : (
                          <Text style={{ fontSize: 13, fontWeight: "600", color: Colors.primary }}>{bd("approve")}</Text>
                        )}
                      </TouchableOpacity>
                      <TouchableOpacity
                        onPress={() => void handleApproveRejectCharge(String(c.id), false)}
                        disabled={anyLoading}
                        style={{ flex: 1, borderWidth: 1, borderColor: Colors.gray[300], borderRadius: 8, paddingVertical: 8, alignItems: "center", opacity: anyLoading ? 0.4 : 1 }}
                        accessibilityRole="button"
                        accessibilityLabel={bd("rejectAdditionalChargeA11y")}
                      >
                        <Text style={{ fontSize: 13, fontWeight: "600", color: Colors.gray[600] }}>{bd("reject")}</Text>
                      </TouchableOpacity>
                    </View>
                  )}
                  <TouchableOpacity
                    onPress={() => void handlePayAdditionalCharge(String(c.id), Number(c.amount || 0))}
                    disabled={anyLoading}
                    style={{ backgroundColor: Colors.primary, paddingVertical: 10, borderRadius: 8, alignItems: "center" }}
                    accessibilityRole="button"
                    accessibilityLabel={bd("payAdditionalChargeA11y")}
                  >
                    {chargeLoadingThis ? (
                      <ActivityIndicator size="small" color="#fff" />
                    ) : (
                      <Text style={{ fontSize: 14, fontWeight: "600", color: Colors.white }}>
{isPending ? bd("payNowSkipsApproval") : bd("paymentPayNow")}
                      </Text>
                    )}
                  </TouchableOpacity>
                  {isApproved && defaultSavedCard && user?.email && (
                    <TouchableOpacity
                      onPress={() => void handlePayAdditionalChargeWithCardOnFile(String(c.id), defaultSavedCard.id, user.email!)}
                      disabled={anyLoading}
                      style={{ borderWidth: 1, borderColor: Colors.gray[300], borderRadius: 8, paddingVertical: 10, alignItems: "center" }}
                      accessibilityRole="button"
                      accessibilityLabel={bd("payWithSavedCardA11y")}
                    >
                      {cardLoadingThis ? (
                        <ActivityIndicator size="small" color={Colors.primary} />
                      ) : (
                        <Text style={{ fontSize: 13, fontWeight: "600", color: Colors.gray[700] }}>
{bd("payWithSavedCard", { last4: defaultSavedCard.last4 ?? "" })}
                        </Text>
                      )}
                    </TouchableOpacity>
                  )}
                </View>
              )}
            </View>
          );
        })}
      </View>
    );
  };

  return (
    <>
      <Stack.Screen
        options={{
          title: bookingNumberFull ? bd("stackTitleWithNumber", { number: bookingNumberFull }) : bd("stackTitle"),
          headerBackTitle: bd("backHeader"),
        }}
      />
      <ScrollView ref={scrollViewRef} style={{ flex: 1, backgroundColor: Colors.white }} contentContainerStyle={{ padding: contentPadding, paddingBottom: 48, ...constraint }} accessibilityLabel={bd("bookingDetailsA11y")} accessibilityRole="none">
        <BookingReferencePanel
          bookingId={String(booking.id)}
          bookingNumber={bookingNumberFull || null}
          status={_effectiveStatus}
          paymentStatus={booking.payment_status}
          outstandingBalance={typeof _bookingOutstanding === "number" ? _bookingOutstanding : outstandingForPay}
          onContactSupport={(category) => {
            router.push({
              pathname: "/(app)/(tabs)/support-tickets/new",
              params: {
                booking_id: String(booking.id),
                ...(bookingNumberFull ? { booking_number: bookingNumberFull } : {}),
                category,
              },
            });
          }}
          onReport={() =>
            router.push({
              pathname: "/(app)/safety/report-user",
              params: { bookingId: String(booking.id) },
            })
          }
        />
        {(Array.isArray(booking.pending_cash_refunds) ? booking.pending_cash_refunds : []).map(
          (ref: { id: string; amount?: number }) => (
            <View
              key={ref.id}
              style={{
                marginBottom: 16,
                padding: 14,
                borderRadius: 12,
                backgroundColor: "#FFFBEB",
                borderWidth: 1,
                borderColor: "#FDE68A",
              }}
            >
              <Text style={{ fontSize: 15, fontWeight: "600", color: Colors.gray[900], marginBottom: 6 }}>
                {bd("cashRefundTitle")}
              </Text>
              <Text style={{ fontSize: 14, color: Colors.gray[700], marginBottom: 12 }}>
                {bd("cashRefundPrompt", {
                  amount: formatMoney(Number(ref.amount ?? 0), booking.currency ?? getTenantDefaultCurrency()),
                })}
              </Text>
              <View style={{ flexDirection: "row", gap: 10 }}>
                <TouchableOpacity
                  onPress={() => void respondCashRefund(ref.id, "confirm")}
                  disabled={cashRefundActionLoading}
                  style={{
                    flex: 1,
                    paddingVertical: 10,
                    borderRadius: 8,
                    backgroundColor: Colors.primary,
                    alignItems: "center",
                  }}
                >
                  <Text style={{ color: Colors.white, fontWeight: "600" }}>{bd("cashRefundConfirm")}</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={() => void respondCashRefund(ref.id, "dispute")}
                  disabled={cashRefundActionLoading}
                  style={{
                    flex: 1,
                    paddingVertical: 10,
                    borderRadius: 8,
                    borderWidth: 1,
                    borderColor: Colors.gray[300],
                    alignItems: "center",
                  }}
                >
                  <Text style={{ color: Colors.gray[800], fontWeight: "600" }}>{bd("cashRefundDispute")}</Text>
                </TouchableOpacity>
              </View>
            </View>
          ),
        )}
        {(() => {
          const runningLateBanner =
            lifecycleBanner ??
            (canReportRunningLate || customerRunningLateAt
              ? {
                  title: bd("runningLateBannerTitle"),
                  body: bd("runningLateBannerBody"),
                  backgroundColor: "#FFFBEB",
                  borderColor: "#FDE68A",
                  icon: "walk-outline" as const,
                  iconColor: "#D97706",
                }
              : null);
          const showBanner =
            Boolean(runningLateBanner) &&
            (canReportRunningLate ||
              Boolean(customerRunningLateAt) ||
              lifecycleHint === "late_window" ||
              lifecycleHint === "awaiting_close_out" ||
              (lifecycleHint === "past" && !isActive));
          if (!showBanner || !runningLateBanner) return null;
          return (
          <View
            style={{
              marginBottom: 16,
              borderRadius: 16,
              backgroundColor: runningLateBanner.backgroundColor,
              borderWidth: 1,
              borderColor: runningLateBanner.borderColor,
              padding: 16,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "flex-start" }}>
              <Ionicons
                name={runningLateBanner.icon}
                size={22}
                color={runningLateBanner.iconColor}
                style={{ marginEnd: 10, marginTop: 2 }}
              />
              <View style={{ flex: 1 }}>
                <Text style={{ fontWeight: "600", color: Colors.gray[900] }}>{runningLateBanner.title}</Text>
                <Text style={{ fontSize: 14, color: Colors.gray[600], marginTop: 4 }}>{runningLateBanner.body}</Text>
                {customerRunningLateAt ? (
                  <Text style={{ fontSize: 13, color: Colors.gray[700], marginTop: 8 }}>
                    {bd("reportedLateSummary", {
                      latePart:
                        typeof customerRunningLateMinutes === "number" && customerRunningLateMinutes > 0
                          ? bd("reportedAboutMinLate", { minutes: customerRunningLateMinutes })
                          : bd("reportedRunningLate"),
                      ackPart: providerLateAckAt
                        ? bd("providerAcknowledged")
                        : bd("waitingForProviderReply"),
                    })}
                  </Text>
                ) : null}
              </View>
            </View>
            {canReportRunningLate ? (
              <TouchableOpacity
                onPress={() => {
                  haptic.light();
                  setRunningLateOpen(true);
                }}
                style={{
                  marginTop: 12,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  paddingVertical: 12,
                  borderRadius: 12,
                  backgroundColor: Colors.primary,
                }}
                accessibilityRole="button"
                accessibilityLabel={bd("reportRunningLateA11y")}
              >
                <Ionicons name="walk-outline" size={18} color={Colors.white} style={{ marginEnd: 8 }} />
                <Text style={{ color: Colors.white, fontWeight: "600" }}>{bd("runningLateCta")}</Text>
              </TouchableOpacity>
            ) : null}
          </View>
          );
        })()}
        {/* Acceptance / confirmation strip (for confirmed/pending/started) */}
        {isActive && (
          <View
            style={{
              marginBottom: 16,
              borderRadius: 16,
              backgroundColor: lifecycleDisplay.isAwaitingProviderConfirmation ? "#FFFBEB" : "#F0FDF4",
              borderWidth: 1,
              borderColor: lifecycleDisplay.isAwaitingProviderConfirmation ? "#FDE68A" : "#BBF7D0",
              padding: 16,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center" }}>
              <View
                style={{
                  width: 40,
                  height: 40,
                  borderRadius: 20,
                  backgroundColor: lifecycleDisplay.isAwaitingProviderConfirmation ? "#FEF3C7" : "#DCFCE7",
                  alignItems: "center",
                  justifyContent: "center",
                  marginEnd: 12,
                }}
              >
                <Ionicons
                  name={lifecycleDisplay.isAwaitingProviderConfirmation ? "time-outline" : "checkmark-circle"}
                  size={24}
                  color={lifecycleDisplay.isAwaitingProviderConfirmation ? "#D97706" : "#16a34a"}
                />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={{ fontWeight: "600", color: Colors.gray[900] }}>
                  {localizedLifecycleTitle} {formatTime(booking.selected_datetime, booking.display_time_zone)}
                </Text>
                <Text style={{ fontSize: 14, color: Colors.gray[600], marginTop: 2 }}>
                  {booking.status === "waiting"
                    ? bd("providerWillBeWithYouShortly")
                    : booking.status === "checked_in"
                      ? bd("checkedInArrived")
                      : `${localizedLifecycleDescription}${paymentDisplay.isPaymentSettled || paymentDisplay.isDepositPaid ? ` ${localizedPaymentChipLabel}.` : ""}`}
                </Text>
                {pendingSlaCopy ? (
                  <Text style={{ fontSize: 13, color: Colors.gray[600], marginTop: 6 }}>
                    {pendingSlaCopy.body}
                  </Text>
                ) : null}
              </View>
            </View>
            {helpUrl ? (
              <TouchableOpacity
                onPress={() => Linking.openURL(helpUrl)}
                style={{ marginTop: 12, flexDirection: "row", alignItems: "center" }}
                accessibilityRole="link"
                accessibilityLabel={bd("helpA11y")}
              >
                <Ionicons name="help-circle-outline" size={18} color="#16a34a" />
                <Text style={{ marginStart: 8, fontSize: 14, fontWeight: "500", color: "#15803d" }}>{bd("help")}</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        )}

        {/* ───── Additional Charge Action Banner ─────
            Shown on EVERY tab so the customer can never miss a payment request.
            Reuses existing approve/reject/pay handlers; "More options" switches
            to the Receipt tab where wallet, gift card and saved-card paths live. */}
        {(() => {
          const allCharges: any[] = booking?.additional_charges ?? [];
          const unpaid = allCharges.filter(
            (c) => c.status === "pending" || c.status === "approved",
          );
          if (unpaid.length === 0) return null;
          const single = unpaid.length === 1 ? unpaid[0] : null;
          const currency: string = single?.currency || booking?.currency || "ZAR";
          const total = unpaid.reduce((s: number, c: any) => addMoney(s, Number(c.amount || 0)), 0);
          const singlePayLoading = single && additionalChargePayLoadingId === String(single.id);
          const singleApproveLoading =
            single && additionalChargeApproveLoadingId === String(single.id);
          const singleAnyLoading = !!(singlePayLoading || singleApproveLoading);

          const goToReceiptCharges = () => {
            haptic.light();
            setActiveTab("receipt");
            setShouldScrollToCharges(true);
          };

          return (
            <View
              style={{
                marginBottom: 12,
                borderRadius: 16,
                backgroundColor: "#FFF7ED",
                borderWidth: 1.5,
                borderColor: "#FB923C",
                padding: 14,
              }}
              accessible={false}
            >
              {/* Header row */}
              <View style={{ flexDirection: "row", alignItems: "center", marginBottom: 10 }}>
                <View
                  style={{
                    width: 36,
                    height: 36,
                    borderRadius: 18,
                    backgroundColor: "#FED7AA",
                    alignItems: "center",
                    justifyContent: "center",
                    marginEnd: 10,
                  }}
                >
                  <Ionicons name="card-outline" size={20} color="#EA580C" />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={{ fontWeight: "700", fontSize: 14, color: "#9A3412" }}>
{bd("paymentRequired")}
                  </Text>
                  {single ? (
                    <>
                      <Text
                        style={{ fontSize: 13, color: "#C2410C", marginTop: 1 }}
                        numberOfLines={1}
                      >
{single.description || bd("additionalChargeDefault")} —{" "}
                        {formatMoney(Number(single.amount || 0), currency)}
                      </Text>
                      {single.status === "pending" && (
                        <Text style={{ fontSize: 11, color: "#92400E", marginTop: 1 }}>
{bd("awaitingApprovalToPay")}
                        </Text>
                      )}
                    </>
                  ) : (
                    <Text style={{ fontSize: 13, color: "#C2410C", marginTop: 1 }}>
                      {bd("outstandingChargesSummary", { count: String(unpaid.length), total: formatMoney(total, currency) })}
                    </Text>
                  )}
                </View>
              </View>

              {/* CTAs */}
              {single ? (
                <View style={{ gap: 8 }}>
                  {/* Approve / Reject row for pending charges */}
                  {single.status === "pending" && (
                    <View style={{ flexDirection: "row", gap: 8 }}>
                      <TouchableOpacity
                        onPress={() => void handleApproveRejectCharge(String(single.id), true)}
                        disabled={singleAnyLoading}
                        style={{
                          flex: 1,
                          borderWidth: 1.5,
                          borderColor: "#EA580C",
                          borderRadius: 10,
                          paddingVertical: 9,
                          alignItems: "center",
                          opacity: singleAnyLoading ? 0.4 : 1,
                        }}
                        accessibilityRole="button"
                        accessibilityLabel={bd("approveAdditionalChargeA11y")}
                      >
                        {singleApproveLoading ? (
                          <ActivityIndicator size="small" color="#EA580C" />
                        ) : (
                          <Text style={{ fontSize: 13, fontWeight: "600", color: "#EA580C" }}>
{bd("approve")}
                          </Text>
                        )}
                      </TouchableOpacity>
                      <TouchableOpacity
                        onPress={() => void handleApproveRejectCharge(String(single.id), false)}
                        disabled={singleAnyLoading}
                        style={{
                          flex: 1,
                          borderWidth: 1,
                          borderColor: Colors.gray[300],
                          borderRadius: 10,
                          paddingVertical: 9,
                          alignItems: "center",
                          opacity: singleAnyLoading ? 0.4 : 1,
                        }}
                        accessibilityRole="button"
                        accessibilityLabel={bd("rejectAdditionalChargeA11y")}
                      >
                        <Text style={{ fontSize: 13, fontWeight: "600", color: Colors.gray[600] }}>
{bd("reject")}
                        </Text>
                      </TouchableOpacity>
                    </View>
                  )}

                  {/* Primary Pay Now button */}
                  <TouchableOpacity
                    onPress={() =>
                      void handlePayAdditionalCharge(
                        String(single.id),
                        Number(single.amount || 0),
                      )
                    }
                    disabled={singleAnyLoading}
                    style={{
                      backgroundColor: singleAnyLoading ? "#FB923C" : "#EA580C",
                      paddingVertical: 13,
                      borderRadius: 10,
                      alignItems: "center",
                      opacity: singleAnyLoading ? 0.6 : 1,
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={
                      single.status === "pending"
                        ? bd("payNowA11ySkipsApproval")
                        : bd("paymentPayNowA11y")
                    }
                  >
                    {singlePayLoading ? (
                      <ActivityIndicator size="small" color="#fff" />
                    ) : (
                      <Text style={{ fontSize: 14, fontWeight: "700", color: "#fff" }}>
                        {single.status === "pending" ? bd("payNowSkipsApprovalBanner") : bd("paymentPayNow")}
                        {"  "}{formatMoney(Number(single.amount || 0), currency)}
                      </Text>
                    )}
                  </TouchableOpacity>

                  {/* More options link */}
                  <TouchableOpacity
                    onPress={goToReceiptCharges}
                    accessibilityRole="button"
                    accessibilityLabel={bd("morePaymentOptionsA11y")}
                    hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        color: "#EA580C",
                        textAlign: "center",
                        textDecorationLine: "underline",
                      }}
                    >
{bd("morePaymentOptions")}
                    </Text>
                  </TouchableOpacity>
                </View>
              ) : (
                /* Multiple unpaid charges — jump to receipt tab for individual management */
                <TouchableOpacity
                  onPress={goToReceiptCharges}
                  style={{
                    backgroundColor: "#EA580C",
                    paddingVertical: 13,
                    borderRadius: 10,
                    alignItems: "center",
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={bd("viewAndPayChargesA11y", { count: String(unpaid.length) })}
                >
                  <Text style={{ fontSize: 14, fontWeight: "700", color: "#fff" }}>
{bd("viewAndPayCharges", { count: String(unpaid.length), total: formatMoney(total, currency) })}
                  </Text>
                </TouchableOpacity>
              )}
            </View>
          );
        })()}

        {/* Tabs: Tracking | Receipt | Details */}
        <View style={{ flexDirection: "row", borderBottomWidth: 1, borderBottomColor: Colors.gray[200], marginBottom: 16 }}>
          {(["tracking", "receipt", "details"] as const).map((tab) => (
            <TouchableOpacity
              key={tab}
              onPress={() => { haptic.light(); setActiveTab(tab); }}
              style={{ flex: 1, paddingVertical: 12, alignItems: "center", borderBottomWidth: 2, borderBottomColor: activeTab === tab ? Colors.primary : "transparent" }}
              accessibilityRole="tab"
              accessibilityState={{ selected: activeTab === tab }}
              accessibilityLabel={tab === "tracking" ? bd("tabTracking") : tab === "receipt" ? bd("tabReceipt") : bd("tabDetails")}
            >
              <Text style={{ fontSize: 14, fontWeight: "500", color: activeTab === tab ? Colors.primary : Colors.gray[500] }}>
                {tab === "tracking" ? bd("tabTracking") : tab === "receipt" ? bd("tabReceipt") : bd("tabDetails")}
              </Text>
            </TouchableOpacity>
          ))}
        </View>

        {activeTab === "tracking" && (
          <>
            {/* Status block */}
            <View style={{ marginBottom: 16, borderRadius: 16, backgroundColor: "#F8FAFC", borderWidth: 1, borderColor: "#E2E8F0", padding: 20 }}>
              <Text style={{ fontSize: 18, fontWeight: "600", color: Colors.gray[900] }}>
                {trackingStatusHeadline}
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", marginTop: 12 }}>
                <View style={{ width: 40, height: 40, borderRadius: 20, backgroundColor: Colors.primaryLight, alignItems: "center", justifyContent: "center", marginEnd: 12, marginBottom: 12 }}>
                  <Ionicons name="cut-outline" size={20} color={Colors.primary} />
                </View>
                <View style={{ width: 40, height: 40, borderRadius: 20, backgroundColor: Colors.primaryLight, alignItems: "center", justifyContent: "center", marginEnd: 12, marginBottom: 12 }}>
                  <Ionicons name="brush-outline" size={20} color={Colors.primary} />
                </View>
                <View style={{ width: 40, height: 40, borderRadius: 20, backgroundColor: Colors.primaryLight, alignItems: "center", justifyContent: "center", marginBottom: 12 }}>
                  <Ionicons name="sparkles-outline" size={20} color={Colors.primary} />
                </View>
              </View>
            </View>
            <BookingLiveSyncIndicator lastUpdatedAt={lastLiveUpdateAt} />
            {(isProviderEnRoute || isProviderArrived) && formatBookingLiveStageLabel(booking.current_stage) ? (
              <View style={{ marginBottom: 12, borderRadius: 12, backgroundColor: "#ecfdf5", borderWidth: 1, borderColor: "#a7f3d0", padding: 12 }}>
                <Text style={{ fontSize: 14, fontWeight: "600", color: "#065f46" }}>
                  {formatBookingLiveStageLabel(booking.current_stage)}
                </Text>
              </View>
            ) : null}
            {/* ETA (at-home, when provider en route and backend provides it) */}
            {isAtHome && isProviderEnRoute && (() => {
              const eta = getCustomerEtaUiParts((booking as { estimated_arrival?: string }).estimated_arrival);
              return (
                <View style={{
                  marginBottom: 16,
                  borderRadius: 16,
                  backgroundColor: eta.isLate ? "#FFFBEB" : "#EFF6FF",
                  borderWidth: 1,
                  borderColor: eta.isLate ? "#FCD34D" : "#BFDBFE",
                  padding: 16,
                }}>
                  <Text style={{ fontSize: 14, fontWeight: "500", color: eta.isLate ? "#92400E" : "#1E3A8A" }}>
{eta.isLate ? bd("runningLateEta") : eta.show ? bd("estimatedArrival") : bd("providerEnRouteLabel")}
                  </Text>
                  {eta.show ? (
                    <Text style={{ fontSize: 16, color: eta.isLate ? "#B45309" : "#1E40AF", marginTop: 2 }}>
                      {eta.timeLabel}
                      {" · "}
                      {eta.minutesLabel}
                    </Text>
                  ) : (
                    <Text style={{ fontSize: 16, color: "#1E40AF", marginTop: 2 }}>
{bd("etaWillAppear")}
                    </Text>
                  )}
                  <Text style={{ fontSize: 12, color: eta.isLate ? "#D97706" : "#3B82F6", marginTop: 6 }}>
                    {eta.isLate
                      ? bd("etaRefreshHintLate")
                      : bd("etaRefreshHint")}
                  </Text>
                </View>
              );
            })()}
            {isAtHome && isProviderEnRoute && !isProviderArrived && (() => {
              const pl = (booking as { provider_location?: { latitude?: unknown; longitude?: unknown } }).provider_location;
              const pLat = pl && typeof pl === "object" ? Number(pl.latitude) : NaN;
              const pLng = pl && typeof pl === "object" ? Number(pl.longitude) : NaN;
              const b = booking as Record<string, unknown>;
              const nested = b.address as Record<string, unknown> | undefined;
              const cLat = Number(nested?.latitude ?? b.address_latitude);
              const cLng = Number(nested?.longitude ?? b.address_longitude);
              const hasProviderPin = Number.isFinite(pLat) && Number.isFinite(pLng);
              const hasCustomerPin = Number.isFinite(cLat) && Number.isFinite(cLng);
              if (!hasProviderPin) {
                return (
                  <View style={{ marginBottom: 16, paddingVertical: 8 }}>
                    <Text style={{ fontSize: 13, color: Colors.gray[600] }}>
{bd("liveMapUnavailable")}
                    </Text>
                  </View>
                );
              }
              return (
                <View style={{ marginBottom: 16 }}>
                  <Text style={{ fontSize: 14, fontWeight: "600", color: Colors.gray[900], marginBottom: 4 }}>{bd("liveTracking")}</Text>
                  {hasCustomerPin ? (
                    <Text style={{ fontSize: 12, color: Colors.gray[500], marginBottom: 8 }}>{bd("liveMapLegend")}</Text>
                  ) : null}
                  <View style={{ overflow: "hidden", borderRadius: 12 }}>
                    <StaticMapImage
                      latitude={pLat}
                      longitude={pLng}
                      {...(hasCustomerPin ? { secondaryLatitude: cLat, secondaryLongitude: cLng } : {})}
                      fallbackQuery={
                        hasCustomerPin
                          ? `${cLat.toFixed(5)},${cLng.toFixed(5)}`
                          : ""
                      }
                      width={400}
                      height={180}
                      zoom={12}
                      style={{ borderRadius: 12 }}
                    />
                  </View>
                </View>
              );
            })()}
            {/* Customer-holds-PIN: show code for provider to enter */}
            {needsPinDisplay && (
              <View style={{ marginBottom: 16, borderRadius: 16, backgroundColor: "#EFF6FF", borderWidth: 1, borderColor: "#BFDBFE", padding: 20 }} accessibilityLabel={ARRIVAL_PIN_CUSTOMER_HEADING}>
                <Text style={{ fontSize: 16, fontWeight: "600", color: "#1E3A8A", marginBottom: 4 }}>{ARRIVAL_PIN_CUSTOMER_HEADING}</Text>
                <Text style={{ fontSize: 14, color: "#1E40AF", marginBottom: 12 }}>
                  {bothArrivalMethodsVisible ? ARRIVAL_PIN_CUSTOMER_SUBTITLE_WITH_QR : ARRIVAL_PIN_CUSTOMER_SUBTITLE}
                </Text>
                <View style={{ alignItems: "center", marginVertical: 12 }}>
                  <Text style={{ fontSize: 32, fontWeight: "700", letterSpacing: 6, color: "#1E3A8A" }}>
                    {(booking.arrival_otp?.length === 4
                      ? `${(booking.arrival_otp as string).slice(0, 2)} ${(booking.arrival_otp as string).slice(2)}`
                      : booking.arrival_otp?.length === 6
                        ? `${(booking.arrival_otp as string).slice(0, 3)} ${(booking.arrival_otp as string).slice(3)}`
                        : booking.arrival_otp) ?? "—"}
                  </Text>
                </View>
                {pinSecondsLeft != null && (
                  <Text style={{ fontSize: 13, color: "#1E40AF", marginBottom: 12 }}>
{pinSecondsLeft > 0 ? bd("codeExpiresIn", { time: `${Math.floor(pinSecondsLeft / 60)}:${String(pinSecondsLeft % 60).padStart(2, "0")}` }) : bd("codeExpiredRefresh")}
                  </Text>
                )}
                <TouchableOpacity
                  onPress={handleRefreshArrivalVerification}
                  disabled={isResending || (resendCooldownUntil != null && Date.now() < resendCooldownUntil)}
                  style={{
                    backgroundColor:
                      isResending || (resendCooldownUntil != null && Date.now() < resendCooldownUntil)
                        ? Colors.gray[300]
                        : Colors.primary,
                    paddingVertical: 10,
                    paddingHorizontal: 16,
                    borderRadius: 12,
                    alignSelf: "flex-start",
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={pinSecondsLeft === 0 ? bd("getNewVerificationCodeA11y") : bd("resendVerificationCodeA11y")}
                >
                  <Text style={{ color: "#fff", fontWeight: "600", fontSize: 14 }}>
                    {isResending
                      ? bd("sending")
                      : resendCooldownUntil != null && Date.now() < resendCooldownUntil
                        ? bd("resendWait")
                        : pinSecondsLeft === 0
                          ? bd("getNewCodeQr")
                          : bd("resendCode")}
                  </Text>
                </TouchableOpacity>
                {!showFallbackInput ? (
                  <TouchableOpacity onPress={() => setShowFallbackInput(true)} style={{ marginTop: 12 }}>
                    <Text style={{ fontSize: 13, color: "#1E40AF", textDecorationLine: "underline" }}>{bd("havingTroubleEnterCode")}</Text>
                  </TouchableOpacity>
                ) : (
                  <View style={{ marginTop: 16, paddingTop: 16, borderTopWidth: 1, borderTopColor: "#BFDBFE" }}>
                    <Text style={{ fontSize: 13, color: "#1E3A8A", marginBottom: 8 }}>{ARRIVAL_PIN_FALLBACK_LABEL}</Text>
                    <Text style={{ fontSize: 12, color: Colors.gray[500], marginBottom: 6 }}>{ARRIVAL_PIN_LENGTH_HINT}</Text>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 8 }}>
                      <TextInput
                        value={fallbackOtp}
                        onChangeText={(t) => setFallbackOtp(t.replace(/\D/g, "").slice(0, 6))}
                        placeholder={ARRIVAL_PIN_PLACEHOLDER}
                        keyboardType="number-pad"
                        maxLength={6}
                        style={{ flex: 1, borderWidth: 1, borderColor: Colors.gray[300], borderRadius: 12, paddingVertical: 12, paddingHorizontal: 16, fontSize: 18 }}
                        accessibilityLabel={bd("verificationCodeA11y")}
                      />
                      <TouchableOpacity
                        onPress={handleVerifyFallback}
                        disabled={
                          isVerifying ||
                          ![4, 6].includes(fallbackOtp.replace(/\D/g, "").length)
                        }
                        style={{ backgroundColor: Colors.primary, paddingVertical: 12, paddingHorizontal: 20, borderRadius: 12 }}
                      >
{isVerifying ? <ActivityIndicator size="small" color="#fff" /> : <Text style={{ color: "#fff", fontWeight: "600" }}>{bd("verify")}</Text>}
                      </TouchableOpacity>
                    </View>
                    <Pressable onPress={() => { setShowFallbackInput(false); setFallbackOtp(""); }}>
                      <Text style={{ fontSize: 13, color: "#1E40AF" }}>{bd("cancel")}</Text>
                    </Pressable>
                  </View>
                )}
              </View>
            )}
            {/* Customer-holds-QR: provider scans to verify arrival */}
            {needsQrDisplay && qrPayloadForDisplay && (
              <View
                style={{ marginBottom: 16, borderRadius: 16, backgroundColor: "#FAF5FF", borderWidth: 1, borderColor: "#E9D5FF", padding: 20 }}
                accessibilityLabel={bd("qrCodeA11y")}
              >
                <Text style={{ fontSize: 16, fontWeight: "600", color: "#581C87", marginBottom: 4 }}>{bd("showQrToProvider")}</Text>
                <Text style={{ fontSize: 14, color: "#6B21A8", marginBottom: 16 }}>
                  {bothArrivalMethodsVisible
                    ? ARRIVAL_QR_CUSTOMER_SUBTITLE_WITH_PIN
                    : bd("qrScanSubtitle")}
                </Text>
                {qrSecondsLeft != null && qrSecondsLeft <= 0 ? (
                  <View style={{ alignItems: "center", paddingVertical: 12 }}>
                    <Text style={{ fontSize: 14, color: "#6B21A8", textAlign: "center", marginBottom: 12 }}>
                      {bd("qrInvalidRefresh")}
                    </Text>
                  </View>
                ) : (
                  <View style={{ alignItems: "center", backgroundColor: "#fff", borderRadius: 16, padding: 16, alignSelf: "center" }}>
                    <QRCode value={qrPayloadForDisplay} size={200} backgroundColor="#FFFFFF" color="#000000" />
                  </View>
                )}
                {qrSecondsLeft != null && (
                  <Text style={{ fontSize: 13, color: "#6B21A8", marginTop: 12, textAlign: "center" }}>
                    {qrSecondsLeft > 0
                      ? bd("qrExpiresIn", { time: `${Math.floor(qrSecondsLeft / 60)}:${String(qrSecondsLeft % 60).padStart(2, "0")}` })
                      : bd("qrExpired")}
                  </Text>
                )}
                {qrSecondsLeft != null && qrSecondsLeft <= 0 && !needsPinDisplay ? (
                  <TouchableOpacity
                    onPress={handleRefreshArrivalVerification}
                    disabled={isResending || (resendCooldownUntil != null && Date.now() < resendCooldownUntil)}
                    style={{
                      marginTop: 8,
                      alignSelf: "center",
                      backgroundColor:
                        isResending || (resendCooldownUntil != null && Date.now() < resendCooldownUntil)
                          ? Colors.gray[300]
                          : Colors.primary,
                      paddingVertical: 10,
                      paddingHorizontal: 16,
                      borderRadius: 12,
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={bd("refreshVerificationQrA11y")}
                  >
                    <Text style={{ color: "#fff", fontWeight: "600", fontSize: 14 }}>
                      {isResending
                        ? bd("refreshing")
                        : resendCooldownUntil != null && Date.now() < resendCooldownUntil
                          ? bd("refreshWait")
                          : bd("refreshQrCode")}
                    </Text>
                  </TouchableOpacity>
                ) : null}
                {qrSecondsLeft != null && qrSecondsLeft <= 0 && needsPinDisplay ? (
                  <Text style={{ fontSize: 13, color: "#6B21A8", marginTop: 10, textAlign: "center" }}>
{bd("tapGetNewCodeAbove")}
                  </Text>
                ) : null}
                {qrVerificationCode && (qrSecondsLeft == null || qrSecondsLeft > 0) ? (
                  <TouchableOpacity
                    onPress={async () => {
                      haptic.light();
                      await Clipboard.setStringAsync(qrVerificationCode);
                      Alert.alert(bd("copyCodeTitle"), bd("copyCodeBody"));
                    }}
                    style={{
                      marginTop: 14,
                      alignSelf: "center",
                      paddingVertical: 10,
                      paddingHorizontal: 16,
                      borderRadius: 12,
                      backgroundColor: "#EDE9FE",
                      borderWidth: 1,
                      borderColor: "#DDD6FE",
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={bd("copyVerificationCodeA11y")}
                  >
                    <Text style={{ fontSize: 14, fontWeight: "600", color: "#5B21B6" }}>
                      {bd("copyCodeLabel", { code: qrVerificationCode })}
                    </Text>
                  </TouchableOpacity>
                ) : null}
              </View>
            )}
            {/* Milestones (at-home: en route / arrived; at-salon: preparing / in progress) */}
            <View style={{ marginBottom: 16 }}>
              {customerTrackingSteps.map((step) => {
                const done = step.state === "done" || step.isTerminal;
                const current = step.state === "current";
                const terminal = Boolean(step.isTerminal);
                const terminalBg =
                  step.terminalKind === "cancelled"
                    ? "#FEE2E2"
                    : step.terminalKind === "no_show"
                      ? "#FFFBEB"
                      : "#DCFCE7";
                const terminalIcon =
                  step.terminalKind === "cancelled"
                    ? "#B91C1C"
                    : step.terminalKind === "no_show"
                      ? "#B45309"
                      : "#16a34a";
                return (
                <View key={step.key} style={{ flexDirection: "row", alignItems: "center", paddingVertical: 8 }}>
                  <View
                    style={{
                      width: 24,
                      height: 24,
                      borderRadius: 12,
                      alignItems: "center",
                      justifyContent: "center",
                      marginEnd: 12,
                      backgroundColor: done ? (terminal ? terminalBg : "#DCFCE7") : current ? "#DBEAFE" : Colors.gray[100],
                    }}
                  >
                    {done ? (
                      <Ionicons name="checkmark" size={14} color={terminal ? terminalIcon : "#16a34a"} />
                    ) : current ? (
                      <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: Colors.primary }} />
                    ) : (
                      <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: Colors.gray[300] }} />
                    )}
                  </View>
                  <Text
                    style={{
                      color: done || current ? Colors.gray[900] : Colors.gray[400],
                      fontWeight: done || current ? "500" : "400",
                    }}
                  >
                    {trackingMilestoneLabel(step.key)}
                  </Text>
                </View>
                );
              })}
            </View>
            {/* Scheduled time */}
            <View style={{ borderRadius: 16, backgroundColor: Colors.gray[50], padding: 16, marginBottom: 16 }}>
              <Text style={{ fontSize: 12, color: Colors.gray[500], marginBottom: 4 }}>{bd("scheduledFor")}</Text>
              <Text style={{ fontSize: 16, fontWeight: "600", color: Colors.gray[900] }}>{formatDate(booking.selected_datetime, booking.display_time_zone)}</Text>
              <Text style={{ fontSize: 14, color: Colors.gray[600], marginTop: 2 }}>{formatTime(booking.selected_datetime, booking.display_time_zone)}</Text>
              {provider?.business_name ? (
                <>
                  <Text style={{ fontSize: 14, color: Colors.gray[500], marginTop: 8 }}>at {provider.business_name}</Text>
                  {typeof provider.rating_average === "number" && provider.rating_average > 0 ? (
                    <Text style={{ fontSize: 13, color: "#b45309", marginTop: 4 }}>
                      {`${provider.rating_average.toFixed(1)}★${provider.review_count ? ` · ${provider.review_count} reviews` : ""}`}
                    </Text>
                  ) : null}
                </>
              ) : null}
            </View>
          </>
        )}

        {activeTab === "receipt" && (
          <>
            <View style={{ marginBottom: 16, borderRadius: 16, backgroundColor: Colors.gray[50], padding: 16 }}>
              <Text style={{ fontSize: 14, fontWeight: "600", color: Colors.gray[900], marginBottom: 8 }}>{bd("paymentSectionTitle")}</Text>
              {renderPaymentBreakdownCore()}
            </View>
            {payError && (
              <View style={{ backgroundColor: "#FEF2F2", borderRadius: 12, padding: 12, marginBottom: 16 }}>
                <Text style={{ color: "#B91C1C" }}>{payError}</Text>
              </View>
            )}
            {false && needsPayment && (
              <Pressable onPress={handlePay} disabled={payLoading} style={{ backgroundColor: Colors.primary, paddingVertical: 16, borderRadius: 12, alignItems: "center", marginBottom: 12 }} accessibilityRole="button" accessibilityLabel={bd("paymentPayNowA11y")}>
{payLoading ? <ActivityIndicator size="small" color="#fff" /> : <Text style={{ color: Colors.white, fontWeight: "600", fontSize: 16 }}>{bd("paymentPayNow")}</Text>}
              </Pressable>
            )}
            {showPayRemaining && (
              <>
                {renderSplitTenderOptions({
                  useWallet: payRemainingUseWallet,
                  onUseWallet: setPayRemainingUseWallet,
                  giftCode: payRemainingGiftCode,
                  onGiftCode: setPayRemainingGiftCode,
                })}
                {payRemainingTipPreview?.tips_enabled && payRemainingTipPreview.service_tip_base > 0 && !showDepositPayChoice ? (
                  <View style={{ marginBottom: 12 }}>
                    <Text style={{ fontSize: 14, fontWeight: "600", color: Colors.gray[900], marginBottom: 8 }}>
                      {bd("payRemainingTipTitle")}
                    </Text>
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                      {([0, ...payRemainingTipPresets, "custom"] as const).map((choice) => {
                        const selected = payRemainingTipChoice === choice;
                        const base = payRemainingTipPreview.service_tip_base;
                        const isPercent = typeof choice === "number" && choice > 0;
                        const computed = isPercent
                          ? percentOf(base, choice, payRemainingTipCurrency)
                          : 0;
                        const label =
                          choice === 0
                            ? bd("payRemainingNoTip")
                            : choice === "custom"
                              ? bd("payRemainingCustomTip")
                              : `${choice}%`;
                        return (
                          <Pressable
                            key={String(choice)}
                            onPress={() => setPayRemainingTipChoice(choice)}
                            accessibilityRole="button"
                            accessibilityState={{ selected }}
                            accessibilityLabel={
                              isPercent
                                ? bd("payRemainingTipPercentButtonA11y", {
                                    percent: choice,
                                    amount: formatMoney(computed, payRemainingTipCurrency),
                                  })
                                : label
                            }
                            style={{
                              paddingVertical: 8,
                              paddingHorizontal: 14,
                              borderRadius: 999,
                              borderWidth: 1,
                              borderColor: selected ? Colors.primary : Colors.gray[300],
                              backgroundColor: selected ? Colors.primary : Colors.white,
                              alignItems: "center",
                            }}
                          >
                            <Text style={{ color: selected ? Colors.white : Colors.gray[800], fontWeight: "600" }}>
                              {label}
                            </Text>
                            {isPercent ? (
                              <Text
                                style={{
                                  color: selected ? Colors.white : Colors.gray[600],
                                  fontSize: 11,
                                  fontWeight: "600",
                                  marginTop: 2,
                                }}
                              >
                                {formatMoney(computed, payRemainingTipCurrency)}
                              </Text>
                            ) : null}
                          </Pressable>
                        );
                      })}
                    </View>
                    {payRemainingTipChoice === "custom" ? (
                      <TextInput
                        value={payRemainingCustomTip}
                        onChangeText={setPayRemainingCustomTip}
                        keyboardType="decimal-pad"
                        placeholder={bd("payRemainingCustomTipPlaceholder")}
                        style={{
                          marginTop: 8,
                          borderWidth: 1,
                          borderColor: Colors.gray[300],
                          borderRadius: 10,
                          paddingHorizontal: 12,
                          paddingVertical: 10,
                          fontSize: 15,
                        }}
                      />
                    ) : null}
                    {payRemainingTipAmount > 0 ? (
                      <Text style={{ marginTop: 8, fontSize: 13, color: Colors.gray[600] }}>
                        {bd("payRemainingTipLine", {
                          amount: formatMoney(payRemainingTipAmount, booking?.currency || getTenantDefaultCurrency()),
                        })}
                      </Text>
                    ) : null}
                  </View>
                ) : null}
                {showDepositPayChoice ? (
                  <View style={{ gap: 8, marginBottom: 12 }}>
                    <Pressable
                      onPress={() => {
                        setPayAmountType("deposit");
                        void handlePayRemaining("deposit");
                      }}
                      disabled={payRemainingLoading}
                      style={{ backgroundColor: Colors.primary, paddingVertical: 16, borderRadius: 12, alignItems: "center" }}
                      accessibilityRole="button"
                      accessibilityLabel={bd("payDepositCta")}
                    >
                      {payRemainingLoading && payAmountType === "deposit" ? (
                        <ActivityIndicator size="small" color="#fff" />
                      ) : (
                        <Text style={{ color: Colors.white, fontWeight: "600", fontSize: 16 }}>
                          {bd("payDepositCta")}
                        </Text>
                      )}
                    </Pressable>
                    <Pressable
                      onPress={() => {
                        setPayAmountType("full");
                        void handlePayRemaining("full");
                      }}
                      disabled={payRemainingLoading}
                      style={{
                        borderWidth: 1,
                        borderColor: Colors.primary,
                        paddingVertical: 16,
                        borderRadius: 12,
                        alignItems: "center",
                      }}
                      accessibilityRole="button"
                      accessibilityLabel={bd("payInFullCta")}
                    >
                      {payRemainingLoading && payAmountType === "full" ? (
                        <ActivityIndicator size="small" color={Colors.primary} />
                      ) : (
                        <Text style={{ color: Colors.primary, fontWeight: "600", fontSize: 16 }}>
                          {bd("payInFullCta")}
                        </Text>
                      )}
                    </Pressable>
                  </View>
                ) : (
                <Pressable
                  onPress={() => void handlePayRemaining("full")}
                  disabled={payRemainingLoading}
                  style={{ backgroundColor: Colors.primary, paddingVertical: 16, borderRadius: 12, alignItems: "center", marginBottom: 12 }}
                  accessibilityRole="button"
                  accessibilityLabel={isFullyUnpaid ? bd("paymentPayNowA11y") : bd("paymentPayRemainingA11y")}
                >
                  {payRemainingLoading ? (
                    <ActivityIndicator size="small" color="#fff" />
                  ) : (
                    <Text style={{ color: Colors.white, fontWeight: "600", fontSize: 16 }}>
                      {isFullyUnpaid ? bd("paymentPayNow") : bd("paymentPayRemainingBalance")}
                    </Text>
                  )}
                </Pressable>
                )}
              </>
            )}
            {(focusParam === "additional_charge" || chargeIdParam !== "") &&
            chargeFocusFetchStatus === "loading" ? (
              <View style={{ marginBottom: 16, padding: 16, alignItems: "center" }}>
                <ActivityIndicator size="small" color={Colors.primary} />
                <Text style={{ marginTop: 8, fontSize: 13, color: Colors.gray[600] }}>
{bd("loadingPaymentRequest")}
                </Text>
              </View>
            ) : null}
            {focusParam === "refund" ? (
              <View
                style={{
                  marginBottom: 16,
                  borderRadius: 12,
                  borderWidth: 1,
                  borderColor: "#FDE68A",
                  backgroundColor: "#FFFBEB",
                  padding: 16,
                }}
              >
                <Text style={{ fontSize: 14, fontWeight: "600", color: "#92400E", marginBottom: 6 }}>
                  {bd("refundHighlightTitle")}
                </Text>
                <Text style={{ fontSize: 13, color: "#B45309" }}>{bd("refundHighlightBody")}</Text>
              </View>
            ) : null}
            {chargeIdParam !== "" &&
            chargeFocusFetchStatus === "done" &&
            (booking?.additional_charges ?? []).some((c: { id?: string; status?: string }) => {
              if (String(c.id) !== chargeIdParam) return false;
              const s = String(c.status ?? "").toLowerCase();
              return s === "paid" || s === "refunded" || s === "partially_refunded";
            }) ? (
              <View
                style={{
                  marginBottom: 16,
                  borderRadius: 12,
                  borderWidth: 1,
                  borderColor: "#BBF7D0",
                  backgroundColor: "#F0FDF4",
                  padding: 16,
                }}
              >
                {(() => {
                  const row = (booking?.additional_charges ?? []).find(
                    (c: { id?: string }) => String(c.id) === chargeIdParam,
                  ) as { status?: string; paid_at?: string | null } | undefined;
                  const refunded = row?.status === "refunded" || row?.status === "partially_refunded";
                  const date = row?.paid_at ? new Date(row.paid_at).toLocaleDateString() : "";
                  return (
                    <>
                      <Text style={{ fontSize: 14, fontWeight: "600", color: "#166534", marginBottom: 6 }}>
                        {refunded ? bd("chargeAlreadyRefundedTitle") : bd("chargeAlreadyPaidTitle")}
                      </Text>
                      <Text style={{ fontSize: 13, color: "#15803D" }}>
                        {refunded
                          ? bd("chargeAlreadyRefundedBody", { date: date || "—" })
                          : bd("chargeAlreadyPaidBody", { date: date || "—" })}
                      </Text>
                    </>
                  );
                })()}
              </View>
            ) : null}
            {chargeIdParam !== "" &&
            chargeFocusFetchStatus === "done" &&
            !(booking?.additional_charges ?? []).some((c: { id?: string; status?: string }) =>
              String(c.id) === chargeIdParam ? isChargeOutstanding(c.status) : false,
            ) &&
            !(booking?.additional_charges ?? []).some((c: { id?: string }) => String(c.id) === chargeIdParam) ? (
              <View
                style={{
                  marginBottom: 16,
                  borderRadius: 12,
                  borderWidth: 1,
                  borderColor: "#FED7AA",
                  backgroundColor: "#FFF7ED",
                  padding: 16,
                }}
              >
                <Text style={{ fontSize: 14, fontWeight: "600", color: "#9A3412", marginBottom: 6 }}>
{bd("paymentRequestUnavailableTitle")}
                </Text>
                <Text style={{ fontSize: 13, color: "#C2410C", marginBottom: 12 }}>
{bd("paymentRequestUnavailableBody")}
                </Text>
                <TouchableOpacity
                  onPress={() => {
                    haptic.light();
                    focusAppliedRef.current = false;
                    chargeFetchAttemptedRef.current = false;
                    setChargeFocusFetchStatus("idle");
                    router.setParams({ focus: "", charge_id: "" });
                    void load();
                  }}
                  style={{
                    alignSelf: "flex-start",
                    backgroundColor: Colors.primary,
                    paddingHorizontal: 16,
                    paddingVertical: 10,
                    borderRadius: 8,
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={bd("refreshBookingA11y")}
                >
                  <Text style={{ color: Colors.white, fontWeight: "600", fontSize: 14 }}>{bd("refresh")}</Text>
                </TouchableOpacity>
              </View>
            ) : null}
            <View
              onLayout={(e) => { chargesSectionYRef.current = e.nativeEvent.layout.y; }}
              collapsable={false}
            >
              {renderAdditionalChargesSection()}
            </View>
            <View style={{ flexDirection: "row" }}>
              <TouchableOpacity
                style={{ flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", paddingVertical: 14, borderRadius: 12, borderWidth: 1, borderColor: Colors.gray[200], marginEnd: 12 }}
                onPress={() => {
                  haptic.light();
                  void shareCustomerBookingReceipt(
                    String(booking.id),
                    booking.booking_number ?? null,
                  ).catch((e) =>
                    Alert.alert(bd("shareErrorTitle"), e instanceof Error ? e.message : bd("couldNotShareBooking")),
                  );
                }}
                accessibilityRole="button"
                accessibilityLabel={bd("shareA11y")}
              >
                <Ionicons name="share-outline" size={16} color={Colors.gray[700]} />
                <Text style={{ marginStart: 8, fontWeight: "500", color: Colors.gray[700] }}>{bd("share")}</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={downloadReceiptNative}
                style={{ flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", paddingVertical: 14, borderRadius: 12, borderWidth: 1, borderColor: Colors.gray[200] }}
                accessibilityRole="button"
                accessibilityLabel={bd("downloadA11y")}
              >
                <Ionicons name="download-outline" size={16} color={Colors.gray[700]} />
                <Text style={{ marginStart: 8, fontWeight: "500", color: Colors.gray[700] }}>{bd("download")}</Text>
              </TouchableOpacity>
            </View>
          </>
        )}

        {activeTab === "details" && (
          <>
        {/* Provider & Status */}
        <View style={{ marginBottom: 16, borderRadius: 16, backgroundColor: Colors.gray[50], padding: 16 }}>
          <View
            style={{
              marginBottom: 12,
              paddingBottom: 12,
              borderBottomWidth: 1,
              borderBottomColor: Colors.gray[200],
            }}
          >
            <Text style={{ fontSize: 12, color: Colors.gray[500], marginBottom: 4 }}>{bd("visitTypeLabel")}</Text>
            {isAtHome ? (
              <>
                <Text style={{ fontSize: 16, fontWeight: "600", color: Colors.gray[900] }}>{bd("houseCallTitle")}</Text>
                <Text style={{ fontSize: 13, color: Colors.gray[600], marginTop: 4 }}>
                  {bd("houseCallBody")}
                </Text>
                {Number((booking as any).travel_fee || 0) > 0 ? (
                  <Text style={{ fontSize: 12, color: Colors.gray[500], marginTop: 6 }}>
                    {bd("houseCallTravelFeeHint")}
                  </Text>
                ) : null}
              </>
            ) : (
              <>
                <Text style={{ fontSize: 16, fontWeight: "600", color: Colors.gray[900] }}>{bd("inSalonTitle")}</Text>
                <Text style={{ fontSize: 13, color: Colors.gray[600], marginTop: 4 }}>
                  {bd("inSalonBody")}
                </Text>
              </>
            )}
          </View>
          {booking.is_group_booking && booking.group_booking_ref && (
            <View style={{ marginBottom: 8, paddingBottom: 8, borderBottomWidth: 1, borderBottomColor: Colors.gray[200] }}>
              <Text style={{ fontSize: 12, color: Colors.gray[500] }}>{bd("groupBookingLabel")}</Text>
              <Text style={{ fontSize: 14, fontWeight: "500", color: Colors.gray[700] }}>{booking.group_booking_ref}</Text>
              {groupPaymentSummary && groupPaymentSummary.amount_paid > 0 ? (
                <Text style={{ fontSize: 13, color: Colors.gray[600], marginTop: 6 }}>
                  {bd("groupPaidSummary", {
                    amount: formatMoney(groupPaymentSummary.amount_paid, groupPaymentSummary.currency),
                  })}
                </Text>
              ) : null}
              {booking.group_booking_id ? (
                <TouchableOpacity
                  onPress={() => router.push({ pathname: "/(app)/group-booking-detail", params: { id: booking.group_booking_id } })}
                  style={{ marginTop: 8, alignSelf: "flex-start", borderRadius: 10, borderWidth: 1, borderColor: Colors.gray[300], paddingHorizontal: 12, paddingVertical: 8 }}
                  accessibilityRole="button"
                  accessibilityLabel={bd("viewGroupDetailsA11y")}
                >
                  <Text style={{ fontSize: 13, fontWeight: "600", color: Colors.gray[900] }}>{bd("viewGroupDetails")}</Text>
                </TouchableOpacity>
              ) : null}
            </View>
          )}
          <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start" }}>
            <View style={{ flex: 1 }}>
              <Text style={{ fontSize: 18, fontWeight: "600", color: Colors.gray[900] }}>{provider?.business_name || bd("providerFallback")}</Text>
              <Text style={{ color: Colors.gray[600], marginTop: 4 }}>{formatDate(booking.selected_datetime, booking.display_time_zone)}</Text>
              <Text style={{ color: Colors.gray[500], fontSize: 14 }}>{formatTime(booking.selected_datetime, booking.display_time_zone)}</Text>
            </View>
            <View
              style={{
                paddingHorizontal: 12,
                paddingVertical: 4,
                borderRadius: 9999,
                backgroundColor: booking.status === "confirmed" ? "#DCFCE7" : booking.status === "cancelled" || booking.status === "no_show" ? "#FEE2E2" : booking.status === "completed" ? "#DBEAFE" : booking.status === "in_progress" || booking.status === "started" ? "#EDE9FE" : booking.status === "waiting" || booking.status === "checked_in" ? "#E0F2FE" : "#FEF3C7",
              }}
            >
              <Text
                style={{
                  fontSize: 12,
                  fontWeight: "600",
                  color: booking.status === "confirmed" ? "#15803d" : booking.status === "cancelled" || booking.status === "no_show" ? "#B91C1C" : booking.status === "completed" ? "#1D4ED8" : booking.status === "in_progress" || booking.status === "started" ? "#7C3AED" : booking.status === "waiting" || booking.status === "checked_in" ? "#0369A1" : "#B45309",
                }}
              >
                {customerStatusPillLabel(
                  String(booking.status),
                  _effectiveStatus,
                  bd,
                  showDepositPayChoice
                    ? (booking as { deposit_due_at?: string | null }).deposit_due_at
                    : null,
                )}
              </Text>
            </View>
          </View>
        </View>

        {/* Services */}
        {services.length > 0 && (
          <View style={{ marginBottom: 16 }}>
            <Text style={{ fontSize: 14, fontWeight: "600", color: Colors.gray[900], marginBottom: 8 }}>{bd("servicesSection")}</Text>
            {services.map((svc: Record<string, unknown>, i: number) => {
              const svcName = String(svc.offering_name ?? svc.service_name ?? svc.title ?? svc.name ?? bd("serviceLineFallback", { index: i + 1 }));
              const duration = svc.duration_minutes ? Number(svc.duration_minutes) : null;
              const staffName = svc.staff_name ? String(svc.staff_name) : null;
              const guestName = svc.guest_name ? String(svc.guest_name) : null;
              const price = Number(svc.price ?? 0);
              return (
                <View key={i} style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: Colors.gray[100] }}>
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontSize: 14, color: Colors.gray[800] }}>{svcName}{guestName ? ` (${guestName})` : ""}</Text>
                    {duration != null && (
                      <Text style={{ fontSize: 12, color: Colors.gray[500] }}>{bd("durationMinShort", { minutes: duration })}</Text>
                    )}
                    {staffName && (
                      <Text style={{ fontSize: 12, color: Colors.gray[400] }}>{bd("withStaff", { name: staffName })}</Text>
                    )}
                  </View>
                  <Text style={{ fontSize: 14, fontWeight: "500", color: Colors.gray[900] }}>
                    {formatMoney(price, booking.currency || getTenantDefaultCurrency())}
                  </Text>
                </View>
              );
            })}
            {booking.custom_offer && (
              <View style={{ marginTop: 8, padding: 12, backgroundColor: "#F8FAFC", borderRadius: 8, borderWidth: 1, borderColor: "#E2E8F0" }}>
                <Text style={{ fontSize: 12, fontWeight: "600", color: "#334155", marginBottom: 4, textTransform: "uppercase", letterSpacing: 0.5 }}>{bd("customOfferDetails")}</Text>
                {booking.custom_offer.request?.description && (
                  <Text style={{ fontSize: 13, color: "#475569", marginBottom: booking.custom_offer.notes ? 8 : 0 }}>
                    <Text style={{ fontWeight: "600" }}>{bd("yourRequest")}</Text> {booking.custom_offer.request.description}
                  </Text>
                )}
                {booking.custom_offer.notes && (
                  <Text style={{ fontSize: 13, color: "#475569" }}>
                    <Text style={{ fontWeight: "600" }}>{bd("providerNotes")}</Text> {booking.custom_offer.notes}
                  </Text>
                )}
              </View>
            )}
          </View>
        )}

        {/* Add-ons */}
        {detailAddonRows.length > 0 && (
          <View style={{ marginBottom: 16 }}>
            <Text style={{ fontSize: 14, fontWeight: "600", color: Colors.gray[900], marginBottom: 8 }}>{bd("addonsSection")}</Text>
            {detailAddonRows.map((addon, i) => {
              const addonName = String(addon.offering_name ?? addon.addon_name ?? bd("addonFallback"));
              const qty = Number(addon.quantity ?? 1);
              const price = Number(addon.price ?? 0);
              return (
                <View key={i} style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: Colors.gray[100] }}>
                  <Text style={{ fontSize: 14, color: Colors.gray[800], flex: 1 }}>{addonName}{qty > 1 ? ` x${qty}` : ""}</Text>
                  <Text style={{ fontSize: 14, fontWeight: "500", color: Colors.gray[900] }}>
                    {formatMoney(multiplyMoney(price, qty), booking.currency || getTenantDefaultCurrency())}
                  </Text>
                </View>
              );
            })}
          </View>
        )}

        {/* Products */}
        {collectBookingProductLines(booking).length > 0 && (
          <View style={{ marginBottom: 16 }}>
            <Text style={{ fontSize: 14, fontWeight: "600", color: Colors.gray[900], marginBottom: 8 }}>{bd("productsSection")}</Text>
            {collectBookingProductLines(booking).map((line) => (
                <View key={line.id} style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: Colors.gray[100] }}>
                  <Text style={{ fontSize: 14, color: Colors.gray[800], flex: 1 }}>{line.name === "Product" ? bd("productFallback") : bookingProductLineLabel(line)}</Text>
                  <Text style={{ fontSize: 14, fontWeight: "500", color: Colors.gray[900] }}>
                    {formatMoney(line.totalPrice, booking.currency || getTenantDefaultCurrency())}
                  </Text>
                </View>
              ))}
          </View>
        )}

        {/* Price & payment — same breakdown as Receipt for parity */}
        <View style={{ marginBottom: 16, borderRadius: 16, backgroundColor: Colors.gray[50], padding: 16 }}>
          <Text style={{ fontSize: 14, fontWeight: "600", color: Colors.gray[900], marginBottom: 8 }}>{bd("pricePaymentSection")}</Text>
          {renderPaymentBreakdownCore()}
        </View>
        {renderAdditionalChargesSection()}

        {/* Location & Map */}
        {location && (
          <View style={{ marginBottom: 16 }}>
            <Text style={{ fontSize: 14, fontWeight: "600", color: Colors.gray[900], marginBottom: 8 }}>
              {isAtHome ? bd("providerLocation") : bd("salonLocation")}
            </Text>
            {(() => {
              const formattedSalonAddr =
                (location as { address?: string }).address ||
                [location.name, (location as { address_line1?: string }).address_line1, (location as { city?: string }).city]
                  .filter(Boolean)
                  .join(", ") ||
                "";
              return (
                <>
                  <View style={{ flexDirection: "row", alignItems: "flex-start" }}>
                    <Ionicons name="location-outline" size={16} color={Colors.gray[600]} style={{ marginTop: 2 }} />
                    <Text style={{ marginStart: 8, fontSize: 14, color: Colors.gray[600], flex: 1 }}>
                      {formattedSalonAddr || "—"}
                    </Text>
                  </View>
                  {(location as { latitude?: number; longitude?: number }).latitude != null &&
                  (location as { longitude?: number }).longitude != null ? (
                    <View style={{ marginTop: 8, overflow: "hidden", borderRadius: 12 }}>
                      <StaticMapImage
                        latitude={Number((location as { latitude?: number }).latitude)}
                        longitude={Number((location as { longitude?: number }).longitude)}
                        fallbackQuery={formattedSalonAddr}
                        width={400}
                        height={150}
                        zoom={15}
                        style={{ borderRadius: 12 }}
                      />
                    </View>
                  ) : formattedSalonAddr.trim() ? (
                    <TouchableOpacity
                      style={{ marginTop: 10, alignSelf: "flex-start" }}
                      onPress={() => openInMaps({ query: formattedSalonAddr }).catch(() => {})}
                      accessibilityRole="button"
                      accessibilityLabel={bd("openInMapsA11y")}
                    >
                      <Text style={{ fontSize: 14, fontWeight: "600", color: Colors.primary }}>{bd("openInMaps")}</Text>
                    </TouchableOpacity>
                  ) : null}
                </>
              );
            })()}
          </View>
        )}

        {!isAtHome && !location ? (
          <View style={{ marginBottom: 16, borderRadius: 16, borderWidth: 1, borderColor: Colors.gray[200], backgroundColor: Colors.gray[50], padding: 16 }}>
            <Text style={{ fontSize: 14, fontWeight: "600", color: Colors.gray[900], marginBottom: 4 }}>{bd("salonLocation")}</Text>
            <Text style={{ fontSize: 13, color: Colors.gray[600] }}>
              {bd("salonLocationMissingBody")}
            </Text>
          </View>
        ) : null}

        {isAtHome && !location && (() => {
          const b = booking as Record<string, unknown>;
          const nested = b.address as Record<string, unknown> | undefined;
          const line1 = nested?.line1 ?? b.address_line1;
          return Boolean(line1);
        })() ? (
          <View style={{ marginBottom: 16 }}>
            <Text style={{ fontSize: 14, fontWeight: "600", color: Colors.gray[900], marginBottom: 8 }}>{bd("serviceAddress")}</Text>
            {(() => {
              const b = booking as Record<string, unknown>;
              const nested = b.address as Record<string, unknown> | undefined;
              const a: Record<string, unknown> = nested?.line1
                ? nested
                : {
                    line1: b.address_line1,
                    line2: b.address_line2,
                    city: b.address_city,
                    country: b.address_country,
                    postal_code: b.address_postal_code,
                    latitude: b.address_latitude,
                    longitude: b.address_longitude,
                    apartment_unit: b.apartment_unit,
                    building_name: b.building_name,
                    floor_number: b.floor_number,
                    access_codes: b.access_codes,
                    parking_instructions: b.parking_instructions,
                    location_landmarks: b.location_landmarks,
                  };
              const line1 = String(a.line1 ?? "");
              const line2 = a.line2 ? String(a.line2) : "";
              const city = a.city ? String(a.city) : "";
              const country = a.country ? String(a.country) : "";
              const postal = a.postal_code ? String(a.postal_code) : "";
              const ac = a.access_codes as { gate?: string; buzzer?: string; door?: string } | null | undefined;
              const hasAc = ac && (Boolean(ac.gate?.trim()) || Boolean(ac.buzzer?.trim()) || Boolean(ac.door?.trim()));
              const lines = [line1, line2, [city, postal].filter(Boolean).join(" "), country].filter(Boolean);
              const addressSingleLine = lines.join(", ");
              return (
                <>
                  <Text style={{ fontSize: 14, color: Colors.gray[700], lineHeight: 22 }}>{lines.join("\n")}</Text>
                  {a.apartment_unit ? (
                    <Text style={{ fontSize: 13, color: Colors.gray[600], marginTop: 6 }}>{bd("unitLabel", { value: String(a.apartment_unit) })}</Text>
                  ) : null}
                  {a.building_name ? (
                    <Text style={{ fontSize: 13, color: Colors.gray[600] }}>{bd("buildingLabel", { value: String(a.building_name) })}</Text>
                  ) : null}
                  {a.floor_number ? (
                    <Text style={{ fontSize: 13, color: Colors.gray[600] }}>{bd("floorLabel", { value: String(a.floor_number) })}</Text>
                  ) : null}
                  {hasAc && ac ? (
                    <View style={{ marginTop: 8, paddingTop: 8, borderTopWidth: 1, borderTopColor: Colors.gray[200] }}>
                      <Text style={{ fontSize: 12, fontWeight: "600", color: Colors.gray[700], marginBottom: 4 }}>{bd("accessLabel")}</Text>
                      {ac.gate?.trim() ? <Text style={{ fontSize: 13, color: Colors.gray[600] }}>{bd("gateLabel", { value: ac.gate })}</Text> : null}
                      {ac.buzzer?.trim() ? <Text style={{ fontSize: 13, color: Colors.gray[600] }}>{bd("buzzerLabel", { value: ac.buzzer })}</Text> : null}
                      {ac.door?.trim() ? <Text style={{ fontSize: 13, color: Colors.gray[600] }}>{bd("doorLabel", { value: ac.door })}</Text> : null}
                    </View>
                  ) : null}
                  {a.parking_instructions ? (
                    <View style={{ marginTop: 8 }}>
                      <Text style={{ fontSize: 12, fontWeight: "600", color: Colors.gray[700] }}>{bd("parkingLabel")}</Text>
                      <Text style={{ fontSize: 13, color: Colors.gray[600], marginTop: 2 }}>{String(a.parking_instructions)}</Text>
                    </View>
                  ) : null}
                  {a.location_landmarks ? (
                    <View style={{ marginTop: 8 }}>
                      <Text style={{ fontSize: 12, fontWeight: "600", color: Colors.gray[700] }}>{bd("landmarksLabel")}</Text>
                      <Text style={{ fontSize: 13, color: Colors.gray[600], marginTop: 2 }}>{String(a.location_landmarks)}</Text>
                    </View>
                  ) : null}
                  {(booking as { house_call_instructions?: string | null }).house_call_instructions?.trim() ? (
                    <View style={{ marginTop: 8 }}>
                      <Text style={{ fontSize: 12, fontWeight: "600", color: Colors.gray[700] }}>{bd("visitInstructionsLabel")}</Text>
                      <Text style={{ fontSize: 13, color: Colors.gray[600], marginTop: 2 }}>
                        {(booking as { house_call_instructions?: string | null }).house_call_instructions}
                      </Text>
                    </View>
                  ) : null}
                  {typeof a.latitude === "number" && typeof a.longitude === "number" ? (
                    <View style={{ marginTop: 8, overflow: "hidden", borderRadius: 12 }}>
                      <StaticMapImage
                        latitude={Number(a.latitude)}
                        longitude={Number(a.longitude)}
                        fallbackQuery={addressSingleLine}
                        width={400}
                        height={150}
                        zoom={15}
                        style={{ borderRadius: 12 }}
                      />
                    </View>
                  ) : addressSingleLine.trim().length > 0 ? (
                    <TouchableOpacity
                      style={{ marginTop: 10, alignSelf: "flex-start" }}
                      onPress={() => openInMaps({ query: addressSingleLine }).catch(() => {})}
                      accessibilityRole="button"
                      accessibilityLabel={bd("openInMapsA11y")}
                    >
                      <Text style={{ fontSize: 14, fontWeight: "600", color: Colors.primary }}>{bd("openInMaps")}</Text>
                    </TouchableOpacity>
                  ) : null}
                </>
              );
            })()}
          </View>
        ) : null}

        {isAtHome &&
        !location &&
        !((): boolean => {
          const b = booking as Record<string, unknown>;
          const nested = b.address as Record<string, unknown> | undefined;
          const line1 = nested?.line1 ?? b.address_line1;
          return Boolean(line1);
        })() ? (
          <View style={{ marginBottom: 16, borderRadius: 16, borderWidth: 1, borderColor: Colors.gray[200], backgroundColor: "#FFFBEB", padding: 16 }}>
            <Text style={{ fontSize: 14, fontWeight: "600", color: Colors.gray[900], marginBottom: 4 }}>{bd("serviceAddress")}</Text>
            <Text style={{ fontSize: 13, color: Colors.gray[600] }}>
              {bd("serviceAddressPendingBody")}
            </Text>
          </View>
        ) : null}

        {(booking as { special_requests?: string | null }).special_requests?.trim() ? (
          <View style={{ marginBottom: 16, borderRadius: 16, borderWidth: 1, borderColor: Colors.gray[200], padding: 16 }}>
            <Text style={{ fontSize: 14, fontWeight: "600", color: Colors.gray[900], marginBottom: 6 }}>{bd("notesForProvider")}</Text>
            <Text style={{ fontSize: 14, color: Colors.gray[700], lineHeight: 22 }}>
              {(booking as { special_requests?: string }).special_requests}
            </Text>
          </View>
        ) : null}

        {booking.status !== "cancelled" && (() => {
          const totalMinutes = (services || []).reduce((sum: number, s: any) => sum + (s.duration_minutes ?? s.offering?.duration_minutes ?? 0), 0);
          const calStart = parseValidDate(booking.selected_datetime);
          const calEnd = calStart ? bookingCalendarEndFromStart(calStart, totalMinutes) : null;
          const calTz = resolveBookingTimezone((booking as { display_time_zone?: string | null })?.display_time_zone);
          const addressObj = (booking as any).address;
          const calLocation = location
            ? ((location as { address?: string }).address || [location.name, (location as { address_line1?: string }).address_line1, (location as { city?: string }).city].filter(Boolean).join(", ") || "—")
            : addressObj?.line1
              ? [addressObj.line1, addressObj.city, addressObj.country].filter(Boolean).join(", ")
              : (booking as any).address_line1
                ? [(booking as any).address_line1, (booking as any).address_city, (booking as any).address_country].filter(Boolean).join(", ")
                : bd("addressTbd");
          const calTitle = bd("calTitle", { name: provider?.business_name ?? bd("brandFallback") });
          const visitLine = isAtHome ? bd("calHouseCall") : bd("calInSalon");
          const calDesc = [
            bd("calBookingLine", { number: booking.booking_number ?? "" }),
            visitLine,
            ...(services || []).map((s: any) =>
              bd("calServiceLine", {
                name: s.offering_name ?? s.service_name ?? bd("serviceFallback"),
                minutes: s.duration_minutes ?? 0,
              }),
            ),
          ].join("\n");
          if (!calStart || !calEnd) return null;
          const calPayload = { title: calTitle, description: calDesc, location: calLocation, start: calStart, end: calEnd };
          const chipRow: ViewStyle = {
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            paddingVertical: 12,
            paddingHorizontal: 14,
            borderRadius: 12,
            borderWidth: 1,
            borderColor: Colors.gray[200],
          };
          const chipPrimary: ViewStyle =
            Platform.OS !== "web"
              ? { borderColor: Colors.primary, backgroundColor: Colors.primaryLight }
              : { borderColor: Colors.gray[200], backgroundColor: "transparent" };
          return (
            <View style={{ marginBottom: 16 }}>
              <Text style={{ fontSize: 14, fontWeight: "600", color: Colors.gray[900], marginBottom: 6 }}>
                {bd("calendarSectionTitle")}
              </Text>
              <Text style={{ fontSize: 13, color: Colors.gray[600], marginBottom: 12, lineHeight: 18 }}>
                {Platform.OS === "web" ? bd("calendarSectionSubtitleWeb") : bd("calendarSectionSubtitleNative")}
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                {Platform.OS !== "web" ? (
                  <TouchableOpacity
                    onPress={() => void handleSaveToDeviceCalendar(calPayload)}
                    disabled={nativeCalLoading}
                    style={[chipRow, chipPrimary]}
                    accessibilityRole="button"
                    accessibilityLabel={bd("calendarPhoneAppA11y")}
                  >
                    {nativeCalLoading ? (
                      <ActivityIndicator size="small" color={Colors.primary} style={{ marginEnd: 6 }} />
                    ) : (
                      <Ionicons name="phone-portrait-outline" size={16} color={Colors.primary} style={{ marginEnd: 6 }} />
                    )}
                    <Text style={{ fontWeight: "600", color: Colors.primary }}>
                      {storedCalendarEvent && booking.status !== "cancelled" ? bd("calendarUpdateCta") : bd("calendarPhoneAppCta")}
                    </Text>
                  </TouchableOpacity>
                ) : null}
                {Platform.OS !== "web" && booking.status === "cancelled" && storedCalendarEvent ? (
                  <TouchableOpacity
                    onPress={() => {
                      haptic.light();
                      void removeBookingFromDeviceCalendar(id)
                        .then((removed) => {
                          if (removed) {
                            setStoredCalendarEvent(false);
                            Alert.alert(bd("calendarRemovedTitle"), bd("calendarRemovedBody"));
                          }
                        })
                        .catch((err) => {
                          captureError(err, { scope: "device_calendar_remove", bookingId: id });
                          Alert.alert(bd("couldNotSaveCalendarTitle"), bd("couldNotSaveCalendarBody"));
                        });
                    }}
                    style={chipRow}
                    accessibilityRole="button"
                    accessibilityLabel={bd("calendarRemoveCta")}
                  >
                    <Text style={{ fontWeight: "600", color: Colors.gray[700] }}>{bd("calendarRemoveCta")}</Text>
                  </TouchableOpacity>
                ) : null}
                <TouchableOpacity
                  onPress={() => {
                    haptic.light();
                    Linking.openURL(
                      googleCalendarUrl({ ...calPayload, timeZone: calTz }),
                    );
                  }}
                  style={chipRow}
                  accessibilityRole="button"
                  accessibilityLabel={bd("calendarGoogleA11y")}
                >
                  <Ionicons name="logo-google" size={16} color={Colors.gray[700]} style={{ marginEnd: 6 }} />
                  <Text style={{ fontWeight: "500", color: Colors.gray[700] }}>{bd("calendarGoogleCta")}</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={() => {
                    haptic.light();
                    Linking.openURL(outlookCalendarUrl(calPayload));
                  }}
                  style={chipRow}
                  accessibilityRole="button"
                  accessibilityLabel={bd("calendarOutlookA11y")}
                >
                  <Ionicons name="mail-outline" size={16} color={Colors.gray[700]} style={{ marginEnd: 6 }} />
                  <Text style={{ fontWeight: "500", color: Colors.gray[700] }}>{bd("calendarOutlookCta")}</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={handleAddToCalendarIcs}
                  disabled={icsLoading}
                  style={chipRow}
                  accessibilityRole="button"
                  accessibilityLabel={bd("calendarIcsA11y")}
                >
                  {icsLoading ? (
                    <ActivityIndicator size="small" color={Colors.gray[700]} style={{ marginEnd: 6 }} />
                  ) : (
                    <Ionicons name="share-outline" size={16} color={Colors.gray[700]} style={{ marginEnd: 6 }} />
                  )}
                  <Text style={{ fontWeight: "500", color: Colors.gray[700] }}>{bd("calendarIcsCta")}</Text>
                </TouchableOpacity>
              </View>
            </View>
          );
        })()}

        <SafetyPanicButton bookingId={id ?? null} />

        {(canShowReschedule || rescheduleCutoffNote || canCancel) && (
          <View style={{ flexDirection: "row", marginBottom: 12 }}>
            {canShowReschedule ? (
              <TouchableOpacity
                onPress={handleReschedule}
                style={{ flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", paddingVertical: 14, borderRadius: 12, borderWidth: 1, borderColor: Colors.gray[200], marginEnd: canCancel ? 12 : 0 }}
                accessibilityRole="button"
                accessibilityLabel={bd("rescheduleA11y")}
              >
                <Ionicons name="calendar-outline" size={16} color={Colors.gray[700]} />
                <Text style={{ marginStart: 8, fontWeight: "500", color: Colors.gray[700] }}>{bd("rescheduleCta")}</Text>
              </TouchableOpacity>
            ) : rescheduleCutoffNote ? (
              <View style={{ flex: 1, marginEnd: canCancel ? 12 : 0, paddingVertical: 12, paddingHorizontal: 12, borderRadius: 12, borderWidth: 1, borderColor: "#FDE68A", backgroundColor: "#FFFBEB" }}>
                <Text style={{ fontSize: 13, color: Colors.gray[700], lineHeight: 18 }}>
                  {bd("reschedulePolicyNote", { hours: customerReschedule?.hours_before ?? 24 })}
                </Text>
              </View>
            ) : null}
            {canCancel ? (
              <TouchableOpacity
                onPress={handleCancel}
                disabled={cancelling}
                style={{ flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", paddingVertical: 14, borderRadius: 12, borderWidth: 1, borderColor: "#FECACA" }}
                accessibilityRole="button"
                accessibilityLabel={bd("cancelBookingA11y")}
                accessibilityHint={bd("cancelBookingHint")}
              >
                {cancelling ? (
                  <ActivityIndicator size="small" color="#ef4444" />
                ) : (
                  <>
                    <Ionicons name="close-circle-outline" size={16} color="#ef4444" style={{ marginEnd: 8 }} />
                    <Text style={{ fontWeight: "500", color: "#B91C1C" }}>{bd("cancel")}</Text>
                  </>
                )}
              </TouchableOpacity>
            ) : null}
          </View>
        )}

        {booking.status === "completed" && (
          <View style={{ marginBottom: 12 }}>
            {myReview ? (
              <View style={{ borderWidth: 1, borderColor: Colors.gray[200], borderRadius: 12, padding: 12, marginBottom: 10 }}>
                <Text style={{ fontSize: 13, color: Colors.gray[500], marginBottom: 4 }}>{bd("yourReview")}</Text>
                {Number.isFinite(Number(myReview.rating)) ? (
                  <Text style={{ fontSize: 14, fontWeight: "600", color: Colors.gray[900], marginBottom: 4 }}>
                    {`${Number(myReview.rating).toFixed(1)}★`}
                  </Text>
                ) : null}
                {typeof myReview.comment === "string" && myReview.comment.trim().length > 0 ? (
                  <Text style={{ fontSize: 14, color: Colors.gray[700] }}>{myReview.comment.trim()}</Text>
                ) : (
                  <Text style={{ fontSize: 13, color: Colors.gray[500] }}>{bd("noWrittenComment")}</Text>
                )}
              </View>
            ) : null}
            <TouchableOpacity
              onPress={() => {
                haptic.light();
                router.push({ pathname: "/(app)/review-write", params: { bookingId: booking.id } });
              }}
              style={{ paddingVertical: 16, borderWidth: 1, borderColor: Colors.primary, borderRadius: 12, alignItems: "center" }}
              accessibilityRole="button"
              accessibilityLabel={myReview ? bd("editReviewA11y") : bd("writeReviewA11y")}
            >
              <Text style={{ color: Colors.primary, fontWeight: "600" }}>
                {myReview ? bd("editReview") : bd("writeReview")}
              </Text>
            </TouchableOpacity>
          </View>
        )}

        {booking.status === "cancelled" &&
        !(booking as { cancellation_settled_at?: string | null }).cancellation_settled_at &&
        (booking as { cancellation_settlement_error?: string | null }).cancellation_settlement_error ? (
          <View
            style={{
              borderRadius: 16,
              borderWidth: 1,
              borderColor: "#FDE68A",
              backgroundColor: "#FFFBEB",
              padding: 16,
              marginBottom: 12,
            }}
          >
            <Text style={{ fontWeight: "600", color: "#92400E" }}>{bd("refundProcessingTitle")}</Text>
            <Text style={{ fontSize: 14, color: "#92400E", marginTop: 4 }}>{bd("refundProcessingBody")}</Text>
          </View>
        ) : null}

        {isExpiredPending && provider?.slug ? (
          <View style={{ marginBottom: 12 }}>
            <View
              style={{
                borderRadius: 16,
                borderWidth: 1,
                borderColor: "#E5E7EB",
                backgroundColor: "#F9FAFB",
                padding: 16,
                marginBottom: 10,
              }}
            >
              <Text style={{ fontWeight: "600", color: Colors.gray[900] }}>{bd("requestExpiredTitle")}</Text>
              <Text style={{ fontSize: 14, color: Colors.gray[600], marginTop: 4 }}>
                {typeof booking.cancellation_reason === "string" && booking.cancellation_reason.trim()
                  ? booking.cancellation_reason
                  : bd("requestExpiredDefaultBody")}
              </Text>
            </View>
            <TouchableOpacity
              onPress={() => {
                handleRebook();
              }}
              style={{
                paddingVertical: 16,
                backgroundColor: Colors.primary,
                borderRadius: 12,
                alignItems: "center",
              }}
              accessibilityRole="button"
              accessibilityLabel={bd("bookAgainA11y")}
            >
              <Text style={{ fontWeight: "600", color: Colors.white }}>{bd("bookAgain")}</Text>
            </TouchableOpacity>
          </View>
        ) : null}

        {booking.status === "completed" && provider?.slug && (
          <TouchableOpacity
            onPress={() => {
              handleRebook();
            }}
            style={{ paddingVertical: 16, backgroundColor: Colors.gray[50], borderRadius: 12, alignItems: "center", marginBottom: 12 }}
            accessibilityRole="button"
            accessibilityLabel={bd("bookAgainA11y")}
          >
            <Text style={{ fontWeight: "500", color: Colors.gray[700] }}>{bd("bookAgainCompleted")}</Text>
          </TouchableOpacity>
        )}

        {/*
          §Customer-launch (audit 2026-04): previously the only way to
          contact a provider from a booking was to back out to the
          partner profile or open the web site. Add a native CTA so
          customers can ask about confirmation, arrival, follow-up, etc.
          directly from the booking context (mirrors the "Message
          Provider" button we added on the web confirmation page).
        */}
        {provider?.id && booking.status !== "cancelled" && (
          <TouchableOpacity
            onPress={() => {
              haptic.light();
              router.push({
                pathname: "/(app)/chat",
                params: {
                  provider_id: provider.id,
                  provider_name: provider.business_name || bd("providerFallback"),
                  booking_id: booking.id,
                },
              });
            }}
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              paddingVertical: 14,
              borderRadius: 12,
              borderWidth: 1,
              borderColor: Colors.primary,
              backgroundColor: `${Colors.primary}0D`,
              marginBottom: 12,
            }}
            accessibilityRole="button"
            accessibilityLabel={bd("messageProviderA11y", { name: provider.business_name || bd("providerFallback") })}
            accessibilityHint={bd("messageProviderHint")}
          >
            <Ionicons
              name="chatbubble-ellipses-outline"
              size={18}
              color={Colors.primary}
              style={{ marginEnd: 8 }}
            />
            <Text style={{ fontWeight: "600", color: Colors.primary }}>
              {bd("messageProvider")}
            </Text>
          </TouchableOpacity>
        )}

        {/* Share / Download actions */}
        <View style={{ flexDirection: "row", marginBottom: 12 }}>
          <TouchableOpacity
            onPress={() => {
              haptic.light();
              void shareCustomerBookingReceipt(
                String(booking.id),
                booking.booking_number ?? null,
              ).catch((e) =>
                Alert.alert(bd("shareErrorTitle"), e instanceof Error ? e.message : bd("couldNotShareBooking")),
              );
            }}
            style={{ flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", paddingVertical: 14, borderRadius: 12, borderWidth: 1, borderColor: Colors.gray[200], marginEnd: 12 }}
            accessibilityRole="button"
            accessibilityLabel={bd("shareBookingA11y")}
          >
            <Ionicons name="share-outline" size={16} color={Colors.gray[700]} style={{ marginEnd: 8 }} />
            <Text style={{ fontWeight: "500", color: Colors.gray[700] }}>{bd("share")}</Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={downloadReceiptNative}
            style={{ flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", paddingVertical: 14, borderRadius: 12, borderWidth: 1, borderColor: Colors.gray[200] }}
            accessibilityRole="button"
            accessibilityLabel={bd("downloadReceiptA11y")}
          >
            <Ionicons name="download-outline" size={16} color={Colors.gray[700]} style={{ marginEnd: 8 }} />
            <Text style={{ fontWeight: "500", color: Colors.gray[700] }}>{bd("download")}</Text>
          </TouchableOpacity>
        </View>

        {helpUrl ? (
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", paddingVertical: 12 }}>
            <TouchableOpacity
              onPress={() => Linking.openURL(helpUrl)}
              accessibilityRole="link"
              accessibilityLabel={bd("helpA11y")}
            >
              <Text style={{ fontSize: 14, color: Colors.primary, fontWeight: "500" }}>{bd("help")}</Text>
            </TouchableOpacity>
          </View>
        ) : null}
          </>
        )}
      </ScrollView>

      <Modal
        visible={runningLateOpen}
        animationType="slide"
        transparent
        onRequestClose={() => setRunningLateOpen(false)}
      >
        <Pressable
          style={{ flex: 1, backgroundColor: "rgba(0,0,0,0.45)", justifyContent: "flex-end" }}
          onPress={() => setRunningLateOpen(false)}
        >
          <Pressable
            style={{ backgroundColor: "#fff", borderTopLeftRadius: 24, borderTopRightRadius: 24, padding: 20 }}
            onPress={(e) => e.stopPropagation()}
          >
            <Text style={{ fontSize: 18, fontWeight: "700", color: Colors.gray[900], marginBottom: 4 }}>
              {bd("runningLateTitle")}
            </Text>
            <Text style={{ fontSize: 14, color: Colors.gray[600], marginBottom: 16 }}>
              {bd("runningLateBody")}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              {RUNNING_LATE_MINUTES.map((mins) => (
                <TouchableOpacity
                  key={mins}
                  disabled={runningLateSubmitting}
                  onPress={() => void handleReportRunningLate(mins)}
                  style={{
                    minWidth: "30%",
                    flexGrow: 1,
                    paddingVertical: 12,
                    borderRadius: 12,
                    borderWidth: 1,
                    borderColor: Colors.gray[200],
                    alignItems: "center",
                    opacity: runningLateSubmitting ? 0.5 : 1,
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={bd("reportMinLateA11y", { minutes: mins })}
                >
                  {runningLateSubmitting ? (
                    <ActivityIndicator size="small" color={Colors.primary} />
                  ) : (
                    <Text style={{ fontWeight: "600", color: Colors.gray[800] }}>{bd("minShort", { minutes: mins })}</Text>
                  )}
                </TouchableOpacity>
              ))}
            </View>
            <TouchableOpacity
              onPress={() => setRunningLateOpen(false)}
              style={{ marginTop: 12, paddingVertical: 12, alignItems: "center" }}
              accessibilityRole="button"
              accessibilityLabel={bd("cancelRunningLateA11y")}
            >
              <Text style={{ color: Colors.gray[600], fontWeight: "500" }}>{bd("cancel")}</Text>
            </TouchableOpacity>
          </Pressable>
        </Pressable>
      </Modal>

      {/* Post-completion modal: once per booking when opening a completed booking */}
      <Modal
        visible={showCompletionModal}
        animationType="fade"
        transparent
        onRequestClose={() => dismissCompletionModal(true)}
      >
        <Pressable
          style={{ flex: 1, backgroundColor: "rgba(0,0,0,0.5)", justifyContent: "center", alignItems: "center", padding: 24 }}
          onPress={() => dismissCompletionModal(true)}
        >
          <Pressable
            style={{ backgroundColor: "#fff", borderRadius: 20, padding: 24, width: "100%", maxWidth: 360 }}
            onPress={(e) => e.stopPropagation()}
          >
            <View style={{ alignItems: "center", marginBottom: 16 }}>
              <View style={{ width: 64, height: 64, borderRadius: 32, backgroundColor: Colors.primaryLight, alignItems: "center", justifyContent: "center" }}>
                <Ionicons name="trophy" size={32} color={Colors.primary} />
              </View>
            </View>
            <Text style={{ fontSize: 20, fontWeight: "700", color: Colors.gray[900], textAlign: "center", marginBottom: 8 }}>{bd("completionTitle")}</Text>
            <Text style={{ fontSize: 15, color: Colors.gray[600], textAlign: "center", marginBottom: (booking?.loyalty_points_earned ?? 0) > 0 ? 12 : 20 }}>
              {bd("completionBody")}
            </Text>
            {(booking?.loyalty_points_earned ?? 0) > 0 && (
              <Text style={{ fontSize: 15, fontWeight: "600", color: Colors.primary, textAlign: "center", marginBottom: 20 }}>
                {bd("loyaltyEarned", { points: booking.loyalty_points_earned })}
              </Text>
            )}
            <TouchableOpacity
              onPress={handleCompletionWriteReview}
              style={{ backgroundColor: Colors.primary, paddingVertical: 14, borderRadius: 12, alignItems: "center", marginBottom: 10 }}
              activeOpacity={0.8}
            >
              <Text style={{ color: "#fff", fontWeight: "600", fontSize: 16 }}>{bd("writeReviewCta")}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => dismissCompletionModal(true)}
              style={{ paddingVertical: 14, alignItems: "center" }}
              activeOpacity={0.8}
            >
              <Text style={{ color: Colors.gray[600], fontWeight: "500", fontSize: 15 }}>{bd("maybeLater")}</Text>
            </TouchableOpacity>
          </Pressable>
        </Pressable>
      </Modal>

      <BottomSheet
        visible={cancelPreviewOpen}
        onClose={() => setCancelPreviewOpen(false)}
        title={bd("cancelPreviewSheetTitle")}
      >
        {cancelPreviewLoading ? (
          <ActivityIndicator color={Colors.primary} style={{ marginVertical: 16 }} />
        ) : cancelPreview ? (
          <View style={{ gap: 12, paddingBottom: 8 }}>
            {(() => {
              const cur =
                cancelPreview.currency ||
                booking?.currency ||
                getTenantDefaultCurrency();
              const fee = Number(cancelPreview.expected_cancellation_fee ?? 0);
              const refund = Number(cancelPreview.expected_wallet_refund ?? 0);
              const inPerson = Number(cancelPreview.in_person_refund_due ?? 0);
              const windowLine = cancelPreview.is_late_cancellation
                ? bd("cancelPreviewLate")
                : bd("cancelPreviewNormal");
              const waived = penaltyWaivedLine(cancelPreview.penalty_waived_reason);
              return (
                <>
                  <Text style={{ fontSize: 14, color: "#374151", lineHeight: 20 }}>
                    {bd("cancelPreviewMessage", {
                      currency: cur,
                      fee: formatMoney(fee, cur),
                      refund: formatMoney(refund, cur),
                      capBlock:
                        cancelPreview.refund_capped_by_paid_amount === true
                          ? `\n\n${bd("cancelPreviewCapNote")}`
                          : "",
                      windowLine,
                    })}
                  </Text>
                  {inPerson > 0 ? (
                    <Text style={{ fontSize: 14, color: "#374151" }}>
                      {bd("cancelPreviewInPersonRefund", {
                        currency: cur,
                        amount: formatMoney(inPerson, cur),
                      })}
                    </Text>
                  ) : null}
                  {waived ? (
                    <Text style={{ fontSize: 14, color: "#059669" }}>{waived}</Text>
                  ) : null}
                  {cancelPreview.group ? (
                    <View
                      style={{
                        borderRadius: 10,
                        borderWidth: 1,
                        borderColor: "#FDE68A",
                        backgroundColor: "#FFFBEB",
                        padding: 12,
                        gap: 4,
                      }}
                    >
                      <Text style={{ fontSize: 14, fontWeight: "600", color: "#92400E" }}>
                        {bd("cancelGroupPreviewTitle", {
                          ref: cancelPreview.group.ref_number ?? "",
                          count: cancelPreview.group.guest_count,
                        })}
                      </Text>
                      {cancelPreview.group.other_bookings_wallet_refund > 0.009 ||
                      cancelPreview.group.other_bookings_cancellation_fee > 0.009 ? (
                        <Text style={{ fontSize: 13, color: "#92400E" }}>
                          {bd("cancelGroupPreviewOtherBookings", {
                            currency: cur,
                            refund: formatMoney(cancelPreview.group.other_bookings_wallet_refund, cur),
                            fee: formatMoney(cancelPreview.group.other_bookings_cancellation_fee, cur),
                          })}
                        </Text>
                      ) : null}
                      {cancelPreview.group.other_bookings_in_person_refund_due > 0.009 ? (
                        <Text style={{ fontSize: 13, color: "#92400E" }}>
                          {bd("cancelPreviewInPersonRefund", {
                            currency: cur,
                            amount: formatMoney(cancelPreview.group.other_bookings_in_person_refund_due, cur),
                          })}
                        </Text>
                      ) : null}
                      {Number(cancelPreview.guest_shares_refunded ?? 0) > 0.009 ? (
                        <Text style={{ fontSize: 13, color: "#92400E" }}>
                          {bd("cancelGroupPreviewGuestShares", {
                            currency: cur,
                            amount: formatMoney(Number(cancelPreview.guest_shares_refunded), cur),
                          })}
                        </Text>
                      ) : null}
                    </View>
                  ) : null}
                </>
              );
            })()}
            <View style={{ flexDirection: "row", gap: 10, marginTop: 8 }}>
              <TouchableOpacity
                onPress={() => setCancelPreviewOpen(false)}
                style={{
                  flex: 1,
                  paddingVertical: 12,
                  borderRadius: 12,
                  borderWidth: 1,
                  borderColor: "#D1D5DB",
                  alignItems: "center",
                }}
              >
                <Text style={{ fontWeight: "600", color: "#374151" }}>{bd("keepBookingCta")}</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={() => {
                  setCancelPreviewOpen(false);
                  setCancelReasonText("");
                  setCancelReasonModalOpen(true);
                }}
                style={{
                  flex: 1,
                  paddingVertical: 12,
                  borderRadius: 12,
                  backgroundColor: "#DC2626",
                  alignItems: "center",
                }}
              >
                <Text style={{ fontWeight: "600", color: "#fff" }}>{bd("cancelBookingCta")}</Text>
              </TouchableOpacity>
            </View>
          </View>
        ) : null}
      </BottomSheet>

      {/* Cancel reason modal — KeyboardAwareScrollView keeps reason field + CTAs above keyboard (iOS/Android). */}
      <Modal visible={cancelReasonModalOpen} transparent animationType="fade" onRequestClose={() => setCancelReasonModalOpen(false)}>
        <KeyboardAwareScrollView
          style={{ flex: 1, backgroundColor: "rgba(0,0,0,0.45)" }}
          contentContainerStyle={{ flexGrow: 1 }}
          keyboardShouldPersistTaps="handled"
          bottomOffset={24}
        >
          <Pressable
            onPress={() => setCancelReasonModalOpen(false)}
            style={{ flexGrow: 1, justifyContent: "center", padding: 24 }}
          >
          <Pressable onPress={(e) => e.stopPropagation()} style={{ backgroundColor: "#fff", borderRadius: 16, padding: 20, width: 320, alignSelf: "center" }}>
            <Text style={{ fontSize: 16, fontWeight: "700", color: "#111827", marginBottom: 12 }}>
              {t("customer.mobile.screens.bookingDetail.cancelReasonTitle")}
            </Text>
            {[
              t("customer.mobile.screens.bookingDetail.cancelReasonChangeOfPlans"),
              t("customer.mobile.screens.bookingDetail.cancelReasonFoundAnother"),
              t("customer.mobile.screens.bookingDetail.cancelReasonSchedulingConflict"),
              t("customer.mobile.screens.bookingDetail.cancelReasonOther"),
            ].map((reason) => (
              <TouchableOpacity
                key={reason}
                onPress={() => {
                  if (reason === t("customer.mobile.screens.bookingDetail.cancelReasonOther")) {
                    setCancelReasonText("");
                  } else {
                    setCancelReasonText(reason);
                  }
                }}
                style={{
                  paddingVertical: 12, paddingHorizontal: 14, borderRadius: 10, marginBottom: 6,
                  backgroundColor: cancelReasonText === reason ? Colors.primaryLight : "#F3F4F6",
                }}
              >
                <Text style={{ fontSize: 14, color: cancelReasonText === reason ? Colors.primary : "#374151" }}>{reason}</Text>
              </TouchableOpacity>
            ))}
            {![
              t("customer.mobile.screens.bookingDetail.cancelReasonChangeOfPlans"),
              t("customer.mobile.screens.bookingDetail.cancelReasonFoundAnother"),
              t("customer.mobile.screens.bookingDetail.cancelReasonSchedulingConflict"),
            ].includes(cancelReasonText) && (
              <TextInput
                value={cancelReasonText}
                onChangeText={setCancelReasonText}
                placeholder={t("customer.mobile.screens.bookingDetail.cancelReasonOtherPlaceholder")}
                multiline
                scrollEnabled={false}
                style={{ borderWidth: 1, borderColor: "#D1D5DB", borderRadius: 10, padding: 12, fontSize: 14, minHeight: 64, textAlignVertical: "top", marginTop: 6, marginBottom: 16 }}
              />
            )}
            {[
              t("customer.mobile.screens.bookingDetail.cancelReasonChangeOfPlans"),
              t("customer.mobile.screens.bookingDetail.cancelReasonFoundAnother"),
              t("customer.mobile.screens.bookingDetail.cancelReasonSchedulingConflict"),
            ].includes(cancelReasonText) && (
              <View style={{ marginBottom: 16 }} />
            )}
            <View style={{ flexDirection: "row", gap: 10 }}>
              <TouchableOpacity onPress={() => setCancelReasonModalOpen(false)} style={{ flex: 1, paddingVertical: 12, borderRadius: 10, borderWidth: 1, borderColor: "#D1D5DB", alignItems: "center" }}>
                <Text style={{ fontWeight: "600", color: "#374151" }}>{t("customer.mobile.screens.bookingDetail.cancelReasonBack")}</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={() => submitCancellation(cancelReasonText)}
                style={{ flex: 1, paddingVertical: 12, borderRadius: 10, backgroundColor: "#DC2626", alignItems: "center" }}
              >
                <Text style={{ fontWeight: "600", color: "#fff" }}>{t("customer.mobile.screens.bookingDetail.cancelBookingCta")}</Text>
              </TouchableOpacity>
            </View>
          </Pressable>
          </Pressable>
        </KeyboardAwareScrollView>
      </Modal>
      {paystackModal}
      {payRemainingCheckout.modal}
    </>
  );
}
