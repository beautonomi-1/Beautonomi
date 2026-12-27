import { isChargeOutstanding } from "@beautonomi/utils";
import { useCallback, useEffect } from "react";
import { View, Text, TouchableOpacity, ActivityIndicator } from "react-native";
import { alertAfterSheetsHidden } from "@/lib/after-modal-settled";
import { Ionicons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import AnimatedRe, {
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from "react-native-reanimated";
import { useTranslation } from "@beautonomi/i18n";
import { twStyle } from "@/lib/twStyle";
import { VerifiedBadge } from "@/components/ui/VerifiedBadge";
import { formatCurrency } from "@/lib/format";
import { addMoney, subtractMoney } from "@beautonomi/utils";
import { Colors, Shadows } from "@/constants/colors";
import { buildProviderBookingActionModel, type ProviderBookingAction } from "@/lib/provider-booking-action-policy";
import { DirectionalIcon } from "@/components/ui/DirectionalIcon";
import { useAppDateLocale } from "@/hooks/useAppDateLocale";

export interface BookingScheduleCardCustomer {
  full_name: string | null;
  identity_verified?: boolean | null;
}

export interface BookingScheduleCardService {
  name?: string;
  offering_name?: string;
  duration_minutes?: number;
  staff_name?: string | null;
}

export interface BookingScheduleCardBooking {
  id: string;
  booking_number: string | null;
  status: string;
  db_status?: string | null;
  scheduled_at: string | null;
  total_amount: number | null;
  total_paid?: number | null;
  total_refunded?: number | null;
  wallet_amount?: number | null;
  gift_card_amount?: number | null;
  outstanding_balance?: number | null;
  payment_status?: string | null;
  till_payment_kind?: string | null;
  till_payment_label?: string | null;
  additional_charges?: { amount?: number | string | null; status?: string | null }[] | null;
  location_type?: "at_salon" | "at_home" | null;
  display_time_zone?: string | null;
  provider_timezone?: string | null;
  is_group_booking?: boolean;
  group_booking_id?: string | null;
  group_booking_ref?: string | null;
  is_recurring?: boolean;
  recurring_series_id?: string | null;
  booking_source?: string | null;
  custom_offer?: unknown;
  customers?: BookingScheduleCardCustomer | null;
  services?: BookingScheduleCardService[];
  needs_close_out?: boolean | null;
  suggested_close_out_action?: "complete" | "review" | "provider_cancel" | null;
}

interface BookingScheduleCardProps {
  booking: BookingScheduleCardBooking;
  currency: string;
  pendingIds: Set<string>;
  isNextUpcoming: boolean;
  onOpen: (booking: BookingScheduleCardBooking) => void;
  /**
   * Receives the full action so it can route to the right endpoint
   * (post-action route, custom payload, etc.). Journey actions like
   * `start_journey` share `dbTarget: "confirmed"` with `confirm` and would
   * otherwise be indistinguishable.
   */
  onApplyStatus: (id: string, action: ProviderBookingAction, msg: string) => void;
  canReschedule?: boolean;
  canCancel?: boolean;
  onReschedule?: (booking: BookingScheduleCardBooking) => void;
  onCancel?: (booking: BookingScheduleCardBooking) => void;
  closeOutMode?: boolean;
  onCloseOutComplete?: (booking: BookingScheduleCardBooking) => void;
  onMarkNoShow?: (booking: BookingScheduleCardBooking) => void;
}

const STATUS_STYLE: Record<string, { bg: string; text: string }> = {
  confirmed: { bg: "#dcfce7", text: "#166534" },
  completed: { bg: "#f3f4f6", text: "#374151" },
  cancelled: { bg: "#fee2e2", text: "#991b1b" },
  no_show: { bg: "#fee2e2", text: "#991b1b" },
  pending: { bg: "#fef3c7", text: "#92400e" },
  pending_payment: { bg: "#fde68a", text: "#78350f" },
  waiting: { bg: "#e0f2fe", text: "#075985" },
  checked_in: { bg: Colors.primarySoft, text: Colors.primary },
  in_progress: { bg: "#dbeafe", text: "#1e40af" },
  booked: { bg: Colors.primarySoft, text: Colors.primary },
};

const STATUS_KEY: Record<string, string> = {
  pending: "statusPending",
  pending_payment: "statusAwaitingPayment",
  confirmed: "statusConfirmed",
  booked: "statusBooked",
  waiting: "statusWaiting",
  checked_in: "statusCheckedIn",
  in_progress: "statusInProgress",
  completed: "statusCompleted",
  cancelled: "statusCancelled",
  no_show: "statusNoShow",
};

function normalizeBookingStatus(s: string): string {
  const x = (s || "").trim().toLowerCase();
  if (x === "booked") return "confirmed";
  if (x === "started") return "in_progress";
  return x;
}

function pillColors(tone: "paid" | "partial" | "due") {
  if (tone === "paid") return { bg: "#dcfce7", text: "#166534" };
  if (tone === "partial") return { bg: "#ffedd5", text: "#9a3412" };
  return { bg: "#fef3c7", text: "#92400e" };
}

export function BookingScheduleCard({
  booking,
  currency,
  pendingIds,
  isNextUpcoming,
  onOpen,
  onApplyStatus,
  canReschedule = false,
  canCancel = false,
  onReschedule,
  onCancel,
  closeOutMode = false,
  onCloseOutComplete,
  onMarkNoShow,
}: BookingScheduleCardProps) {
  const { t } = useTranslation();
  const appLocale = useAppDateLocale();
  const sc = useCallback(
    (key: string, opts?: Record<string, unknown>) =>
      t(`provider.mobile.components.bookings.scheduleCard.${key}`, opts) as string,
    [t],
  );

  const formatBookingStatusLabel = useCallback(
    (raw: string | null | undefined): string => {
      const s = (raw || "").trim().toLowerCase();
      const key = STATUS_KEY[s];
      if (key) return sc(key);
      if (!s) return "—";
      return s.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
    },
    [sc],
  );

  const salonTimeZone = booking.display_time_zone?.trim() || booking.provider_timezone?.trim() || undefined;

  const formatScheduledDay = useCallback(
    (value: string | null | undefined): string => {
      if (!value) return sc("unscheduled");
      const parsed = new Date(value);
      if (!Number.isFinite(parsed.getTime())) return sc("unscheduled");
      return parsed.toLocaleDateString(appLocale, {
        weekday: "short",
        month: "short",
        day: "numeric",
        ...(salonTimeZone ? { timeZone: salonTimeZone } : {}),
      });
    },
    [appLocale, salonTimeZone, sc],
  );

  const formatBookingTime = (value: string | null | undefined): string => {
    if (!value) return "—";
    const parsed = new Date(value);
    if (!Number.isFinite(parsed.getTime())) return "—";
    return parsed.toLocaleTimeString(appLocale, {
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
      ...(salonTimeZone ? { timeZone: salonTimeZone } : {}),
    });
  };

  const actionLabel = useCallback(
    (action: ProviderBookingAction): string => sc(`actions.${action.id}`),
    [sc],
  );

  const serviceSummary = useCallback(
    (services: BookingScheduleCardService[] | undefined): string => {
      if (!services || services.length === 0) return sc("bookingFallback");
      const first = services[0]?.name ?? services[0]?.offering_name ?? sc("serviceFallback");
      const extra = Math.max(0, services.length - 1);
      return extra > 0 ? sc("moreServices", { count: extra }) : first;
    },
    [sc],
  );

  const getPaymentLabel = useCallback(
    (b: BookingScheduleCardBooking): { label: string; tone: "paid" | "partial" | "due" } | null => {
      const status = (b.payment_status || "").toLowerCase();
      const total = Number(b.total_amount ?? 0);
      const paidAfterRefunds = Math.max(0, subtractMoney(Number(b.total_paid ?? 0), Number(b.total_refunded ?? 0)));
      const walletGiftCoverage = Math.max(0, addMoney(Number(b.wallet_amount ?? 0), Number(b.gift_card_amount ?? 0)));
      const unpaidAdditionalCharges = Array.isArray(b.additional_charges)
        ? b.additional_charges
            .filter((charge) => isChargeOutstanding(charge?.status))
            .reduce((sum, charge) => addMoney(sum, Number(charge?.amount ?? 0)), 0)
        : 0;
      const outstanding =
        b.outstanding_balance == null
          ? Math.max(0, addMoney(subtractMoney(total, Math.max(paidAfterRefunds, walletGiftCoverage)), unpaidAdditionalCharges))
          : Math.max(0, Number(b.outstanding_balance));
      if (status === "paid" || (total > 0 && outstanding <= 0)) return { label: sc("paid"), tone: "paid" };
      if (paidAfterRefunds > 0 || walletGiftCoverage > 0) return { label: sc("partPaid"), tone: "partial" };
      if (total > 0 || outstanding > 0) return { label: sc("paymentDue"), tone: "due" };
      return null;
    },
    [sc],
  );

  const scale = useSharedValue(1);
  const statusOpacity = useSharedValue(1);
  const animStyle = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
  const statusAnimStyle = useAnimatedStyle(() => ({ opacity: statusOpacity.value }));
  const customerName = booking.customers?.full_name || sc("customerFallback");
  const serviceName = serviceSummary(booking.services);
  const _scheduleRawDb = booking.db_status || booking.status;
  const _schedulePaymentStatus = (booking.payment_status || "").toLowerCase();
  const _scheduleOutstanding = booking.outstanding_balance;
  const displayStatus =
    _scheduleRawDb === "pending_payment" &&
    (_schedulePaymentStatus === "paid" ||
      _schedulePaymentStatus === "partially_paid" ||
      (typeof _scheduleOutstanding === "number" && _scheduleOutstanding <= 0.005))
      ? "pending"
      : _scheduleRawDb;
  const ns = normalizeBookingStatus(displayStatus);
  const st = STATUS_STYLE[ns] ?? { bg: Colors.gray[100], text: Colors.gray[700] };
  const payment = getPaymentLabel(booking);
  const paymentStyle = payment ? pillColors(payment.tone) : null;
  const scheduledDay = formatScheduledDay(booking.scheduled_at);
  const scheduledTime = formatBookingTime(booking.scheduled_at);
  const staffName = booking.services?.find((s) => s.staff_name)?.staff_name ?? null;
  const totalDuration = booking.services?.reduce((n, s) => n + (s.duration_minutes ?? 0), 0) ?? 0;
  const actionModel = buildProviderBookingActionModel(
    { ...booking, display_time_zone: salonTimeZone },
    { listContext: true },
  );
  const cta = closeOutMode ? null : actionModel.primaryListAction;
  const suggestedCloseOut = booking.suggested_close_out_action ?? "review";
  const closeOutCta =
    closeOutMode && suggestedCloseOut === "provider_cancel"
      ? { kind: "review" as const, label: sc("closeOutReview") }
      : closeOutMode
        ? { kind: "complete" as const, label: sc("closeOutComplete") }
        : null;
  const dbForCloseOut = (booking.db_status || booking.status || "").trim().toLowerCase();
  const canMarkNoShowCloseOut = closeOutMode && dbForCloseOut === "confirmed";
  const traits = [
    booking.is_group_booking
      ? {
          label: booking.group_booking_ref ? `GRP ${booking.group_booking_ref}` : sc("groupBooking"),
          icon: "people-outline" as const,
        }
      : null,
    booking.location_type === "at_home" ? { label: sc("houseCall"), icon: "home-outline" as const } : null,
    booking.is_recurring || booking.recurring_series_id
      ? { label: sc("repeats"), icon: "repeat-outline" as const }
      : null,
    !booking.is_group_booking && booking.booking_source === "walk_in"
      ? { label: sc("walkIn"), icon: "walk-outline" as const }
      : null,
    booking.booking_source === "provider" ? { label: sc("providerSource"), icon: "person-outline" as const } : null,
    booking.booking_source === "online" ? { label: sc("online"), icon: "globe-outline" as const } : null,
    booking.custom_offer ? { label: sc("customOffer"), icon: "pricetag-outline" as const } : null,
  ].filter(Boolean) as { label: string; icon: keyof typeof Ionicons.glyphMap }[];
  const visibleTraits = traits.slice(0, 2);
  const overflowCount = Math.max(0, traits.length - visibleTraits.length);
  const isClosedBooking = ["completed", "cancelled", "canceled", "no_show"].includes(ns);

  const openManageMenu = () => {
    const options: string[] = [];
    const handlers: Array<() => void> = [];
    if (canReschedule && onReschedule) {
      options.push(sc("reschedule"));
      handlers.push(() => onReschedule(booking));
    }
    if (closeOutMode && canMarkNoShowCloseOut && onMarkNoShow) {
      options.push(sc("actions.mark_no_show"));
      handlers.push(() => onMarkNoShow(booking));
    }
    if (canCancel && onCancel) {
      options.push(sc("cancelBooking"));
      handlers.push(() => onCancel(booking));
    }
    const hasManageActions = options.length > 0;
    options.push(sc("viewDetails"));
    handlers.push(() => onOpen(booking));

    const message = hasManageActions
      ? customerName
      : isClosedBooking
        ? sc("manageClosedBody")
        : sc("manageNoPermissionBody");

    alertAfterSheetsHidden(sc("manageBookingTitle"), message, [
      ...options.map((label, index) => ({
        text: label,
        onPress: handlers[index],
        style: label === sc("cancelBooking") ? ("destructive" as const) : ("default" as const),
      })),
      { text: sc("close"), style: "cancel" },
    ]);
  };

  useEffect(() => {
    statusOpacity.value = 0.35;
    statusOpacity.value = withTiming(1, { duration: 250 });
  }, [ns, statusOpacity]);

  return (
    <AnimatedRe.View style={animStyle}>
      <TouchableOpacity
        activeOpacity={1}
        onPress={() => {
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
          onOpen(booking);
        }}
        onPressIn={() => {
          scale.value = withSpring(0.975, { damping: 20 });
        }}
        onPressOut={() => {
          scale.value = withSpring(1, { damping: 20 });
        }}
        style={[
          twStyle("mb-3 overflow-hidden bg-white p-4"),
          Shadows.cardSmall,
          {
            borderRadius: 24,
            borderWidth: isNextUpcoming ? 1.5 : booking.is_group_booking ? 1.5 : 1,
            borderColor: isNextUpcoming
              ? Colors.primaryRing
              : booking.is_group_booking
                ? "#c7d2fe"
                : "#f1f5f9",
          },
          isNextUpcoming ? Shadows.card : null,
        ]}
        accessibilityLabel={sc("bookingForA11y", { name: customerName })}
        accessibilityRole="button"
      >
        <View
          style={[
            twStyle("absolute bottom-4 left-0 top-4 w-1 rounded-r-full"),
            {
              backgroundColor: booking.is_group_booking
                ? "#6366f1"
                : isNextUpcoming
                  ? Colors.primary
                  : st.text,
            },
          ]}
        />
        <View style={twStyle("flex-row")}>
          <View style={twStyle("mr-4 w-[58px] items-start pl-2")}>
            <Text style={twStyle("text-base font-extrabold text-gray-950")}>{scheduledTime}</Text>
            <Text style={twStyle("mt-0.5 text-[11px] font-semibold text-gray-400")} numberOfLines={1}>
              {scheduledDay}
            </Text>
            {totalDuration > 0 ? (
              <Text style={twStyle("mt-2 text-[11px] font-semibold text-gray-500")}>
                {sc("minDuration", { count: totalDuration })}
              </Text>
            ) : null}
          </View>

          <View style={twStyle("min-w-0 flex-1")}>
            <View style={twStyle("flex-row items-start justify-between gap-2")}>
              <View style={twStyle("min-w-0 flex-1")}>
                <View style={twStyle("flex-row items-center gap-2")}>
                  <Text
                    style={twStyle("flex-shrink text-base font-extrabold text-gray-950")}
                    numberOfLines={1}
                  >
                    {customerName}
                  </Text>
                  {booking.customers?.identity_verified ? (
                    <VerifiedBadge verified iconOnly />
                  ) : null}
                </View>
                <Text style={twStyle("mt-1 text-sm font-medium text-gray-600")} numberOfLines={1}>
                  {serviceName}
                  {staffName ? sc("withStaff", { name: staffName }) : ""}
                </Text>
                {closeOutMode && booking.scheduled_at ? (
                  <Text style={twStyle("mt-1 text-[11px] font-medium text-amber-800")} numberOfLines={1}>
                    {sc("closeOutOverdueSince", { time: scheduledTime, day: scheduledDay })}
                  </Text>
                ) : null}
              </View>
              <AnimatedRe.View
                style={[
                  twStyle("flex-row items-center rounded-full px-2.5 py-1"),
                  { backgroundColor: st.bg },
                  statusAnimStyle,
                ]}
              >
                <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: st.text, marginEnd: 6 }} />
                <Text style={[twStyle("text-[11px] font-bold"), { color: st.text }]} numberOfLines={1}>
                  {formatBookingStatusLabel(displayStatus)}
                </Text>
              </AnimatedRe.View>
            </View>

            <View style={twStyle("my-3 h-px bg-gray-100")} />

            <View style={twStyle("gap-2")}>
              <View style={twStyle("flex-row flex-wrap items-center gap-2")}>
                {booking.total_amount != null && booking.total_amount > 0 ? (
                  <Text style={twStyle("text-sm font-extrabold text-gray-950")}>
                    {formatCurrency(booking.total_amount, currency)}
                  </Text>
                ) : null}
                {payment && paymentStyle ? (
                  <View style={[twStyle("rounded-full px-2 py-1"), { backgroundColor: paymentStyle.bg }]}>
                    <Text style={[twStyle("text-[11px] font-bold"), { color: paymentStyle.text }]}>{payment.label}</Text>
                  </View>
                ) : null}
                {closeOutMode &&
                typeof booking.outstanding_balance === "number" &&
                booking.outstanding_balance > 0.005 ? (
                  <View style={twStyle("rounded-full bg-amber-100 px-2 py-1")}>
                    <Text style={twStyle("text-[11px] font-bold text-amber-900")}>
                      {sc("closeOutBalanceDue", {
                        amount: formatCurrency(booking.outstanding_balance, currency),
                      })}
                    </Text>
                  </View>
                ) : null}
                {booking.till_payment_kind || booking.till_payment_label ? (
                  <View style={twStyle("rounded-full bg-slate-100 px-2 py-1")}>
                    <Text style={twStyle("text-[11px] font-bold text-slate-600")}>
                      {booking.till_payment_kind
                        ? sc(`tillPayment.${booking.till_payment_kind}`)
                        : booking.till_payment_label}
                    </Text>
                  </View>
                ) : null}
                {visibleTraits.map((trait) => (
                  <View key={trait.label} style={twStyle("flex-row items-center gap-1 rounded-full bg-gray-100 px-2 py-1")}>
                    <Ionicons name={trait.icon} size={11} color="#6b7280" />
                    <Text style={twStyle("text-[11px] font-semibold text-gray-500")}>{trait.label}</Text>
                  </View>
                ))}
                {overflowCount > 0 ? (
                  <View style={twStyle("rounded-full bg-gray-100 px-2 py-1")}>
                    <Text style={twStyle("text-[11px] font-bold text-gray-500")}>+{overflowCount}</Text>
                  </View>
                ) : null}
              </View>

              <View style={twStyle("flex-row items-center justify-end gap-2")}>
                <TouchableOpacity
                  onPress={(e) => {
                    e.stopPropagation?.();
                    void Haptics.selectionAsync();
                    openManageMenu();
                  }}
                  style={twStyle("h-9 w-9 items-center justify-center rounded-full border border-gray-200 bg-white")}
                  accessibilityRole="button"
                  accessibilityLabel={sc("moreActionsA11y")}
                >
                  <Ionicons name="ellipsis-horizontal" size={18} color="#4b5563" />
                </TouchableOpacity>
                {closeOutCta ? (
                  <TouchableOpacity
                    onPress={() => {
                      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
                      if (closeOutCta.kind === "review") {
                        onOpen(booking);
                        return;
                      }
                      onCloseOutComplete?.(booking);
                    }}
                    disabled={pendingIds.has(booking.id)}
                    style={[
                      twStyle("min-h-[36px] flex-row items-center justify-center rounded-full px-3.5"),
                      { backgroundColor: Colors.primary, minWidth: 96, maxWidth: "100%", flexShrink: 1 },
                      pendingIds.has(booking.id) ? { opacity: 0.7 } : null,
                    ]}
                    accessibilityRole="button"
                    accessibilityLabel={closeOutCta.label}
                  >
                    {pendingIds.has(booking.id) ? (
                      <ActivityIndicator size="small" color="#fff" />
                    ) : (
                      <>
                        <Text
                          style={twStyle("text-xs font-extrabold text-white")}
                          numberOfLines={1}
                          adjustsFontSizeToFit
                          minimumFontScale={0.85}
                        >
                          {closeOutCta.label}
                        </Text>
                        <DirectionalIcon name="arrow-forward" size={13} color="#fff" style={{ marginStart: 4 }} />
                      </>
                    )}
                  </TouchableOpacity>
                ) : cta ? (
                  <TouchableOpacity
                    onPress={() => {
                      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
                      const label = actionLabel(cta);
                      void onApplyStatus(booking.id, cta, sc("actionSaved", { action: label }));
                    }}
                    disabled={pendingIds.has(booking.id)}
                    style={[
                      twStyle("min-h-[36px] flex-row items-center justify-center rounded-full px-3.5"),
                      { backgroundColor: Colors.primary, minWidth: 96, maxWidth: "100%", flexShrink: 1 },
                      pendingIds.has(booking.id) ? { opacity: 0.7 } : null,
                    ]}
                    accessibilityRole="button"
                    accessibilityLabel={actionLabel(cta)}
                  >
                    {pendingIds.has(booking.id) ? (
                      <ActivityIndicator size="small" color="#fff" />
                    ) : (
                      <>
                        <Text
                          style={twStyle("text-xs font-extrabold text-white")}
                          numberOfLines={1}
                          adjustsFontSizeToFit
                          minimumFontScale={0.85}
                        >
                          {actionLabel(cta)}
                        </Text>
                        <DirectionalIcon name="arrow-forward" size={13} color="#fff" style={{ marginStart: 4 }} />
                      </>
                    )}
                  </TouchableOpacity>
                ) : booking.booking_number ? (
                  <Text style={twStyle("text-xs font-semibold text-gray-400")}>#{booking.booking_number}</Text>
                ) : null}
              </View>
            </View>
          </View>
        </View>
      </TouchableOpacity>
    </AnimatedRe.View>
  );
}
