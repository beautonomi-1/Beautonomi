import { useState, useCallback, useEffect, useRef, useMemo } from "react";
import {
  View,
  Text,
  RefreshControl,
  TouchableOpacity,
  ScrollView,
} from "react-native";
import { FlashList } from "@shopify/flash-list";
import { SafeAreaView } from "react-native-safe-area-context";
import { router } from "expo-router";
import { pushCustomerLogin } from "@/lib/guest-browse-policy";
import { Ionicons } from "@expo/vector-icons";
import { useAuth } from "@/providers/AuthProvider";
import { useScreenTracking } from "@/hooks/useScreenTracking";
import { useResponsive } from "@/hooks/useResponsive";
import { useBookings, type MeBookingsSortBy, type MeBookingsSortDir } from "@/features/bookings/useBookings";
import { haptic } from "@/lib/haptics";
import { AnimatedPressable } from "@/components/AnimatedPressable";
import type { Booking } from "@/types/api";
import { useTabContentPaddingBottom } from "@/hooks/useTabContentPaddingBottom";
import { Colors, Shadows } from "@/constants/colors";
import { BookingCardSkeleton } from "@/components/Skeleton";
import { supabase } from "@/lib/supabase/client";
import { nextRealtimeTopic } from "@/lib/supabase/realtime-topic";
import { getTenantLocaleTag } from "@/lib/locale";
import { formatMoney, getBookingPaymentDisplay } from "@beautonomi/utils";
import { customerPaymentDisplayLabel, customerStatusPillLabel } from "@/lib/customer-booking-display-labels";
import { StatusPill } from "@/components/booking/StatusPill";
import { useTranslation } from "@beautonomi/i18n";
import { DirectionalIcon } from "@/components/ui/DirectionalIcon";

type BookingsTabType = "upcoming" | "past" | "cancelled";

function parseValidDate(value: unknown): Date | null {
  if (typeof value !== "string" || !value) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : null;
}

/**
 * §UX-audit 2026-04: previously locked to "en-US" which produced
 * American weekday / AM-PM formatting for every tenant regardless of
 * market (ZA defaults to 24h, en-GB/en-ZA formats differ, etc.). Use
 * the tenant-aware locale helper so the list matches receipts/payment
 * screens and never spells Saturday as "Saturday" in a French tenant.
 */
function formatDate(s: string) {
  const parsed = parseValidDate(s);
  if (!parsed) return "—";
  return parsed.toLocaleDateString(getTenantLocaleTag(), {
    weekday: "long",
    year: "numeric",
    month: "long",
    day: "numeric",
  });
}

function formatTime(s: string) {
  const parsed = parseValidDate(s);
  if (!parsed) return "—";
  return parsed.toLocaleTimeString(getTenantLocaleTag(), {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function useStatusStyles(): Record<string, { bg: string; text: string; label?: string }> {
  const { t } = useTranslation();
  const bk = (key: string) => t(`customer.mobile.tabs.bookings.${key}`) as string;
  return {
    confirmed: { bg: "#DCFCE7", text: "#15803D", label: bk("statusConfirmed") },
    pending: { bg: "#FEF9C3", text: "#A16207", label: bk("statusAwaitingProvider") },
    pending_payment: { bg: "#FEF3C7", text: "#92400E", label: bk("statusPendingPayment") },
    cancelled: { bg: "#FEE2E2", text: "#B91C1C", label: bk("statusCancelled") },
    completed: { bg: "#DBEAFE", text: "#1E40AF", label: bk("statusCompleted") },
    started: { bg: "#E0E7FF", text: "#3730A3", label: bk("statusInProgress") },
    in_progress: { bg: "#E0E7FF", text: "#3730A3", label: bk("statusInProgress") },
    no_show: { bg: "#F3F4F6", text: "#6B7280", label: bk("statusNoShow") },
  };
}

/** Empty list per tab — matches web account-settings bookings behavior; search = provider discovery (parity with web `/search`). */
function EmptyBookingsTab({ tab }: { tab: BookingsTabType }) {
  const { t } = useTranslation();
  const bk = (key: string) => t(`customer.mobile.tabs.bookings.${key}`) as string;
  const goSearch = () => router.push("/(app)/(tabs)/search");
  const primary =
    tab === "upcoming"
      ? {
          title: bk("emptyUpcomingTitle"),
          body: bk("emptyUpcomingBody"),
          cta: bk("emptyUpcomingCta"),
        }
      : tab === "past"
        ? {
            title: bk("emptyPastTitle"),
            body: bk("emptyPastBody"),
            cta: bk("emptyPastCta"),
          }
        : {
            title: bk("emptyCancelledTitle"),
            body: bk("emptyCancelledBody"),
            cta: bk("emptyCancelledCta"),
          };

  return (
    <View style={{ paddingVertical: 48, alignItems: "center", paddingHorizontal: 16 }}>
      <Text style={{ fontSize: 20, fontWeight: "600", color: Colors.gray[900], marginBottom: 8, textAlign: "center" }}>
        {primary.title}
      </Text>
      <Text style={{ color: Colors.gray[600], textAlign: "center", marginBottom: 24 }}>
        {primary.body}
      </Text>
      <TouchableOpacity
        onPress={goSearch}
        style={{ backgroundColor: Colors.primary, paddingHorizontal: 32, paddingVertical: 16, borderRadius: 12 }}
        accessibilityRole="button"
        accessibilityLabel={tab === "upcoming" ? bk("startSearchingA11y") : bk("findProvidersA11y")}
        accessibilityHint={bk("findProvidersHint")}
      >
        <Text style={{ color: Colors.white, fontWeight: "600" }}>{primary.cta}</Text>
      </TouchableOpacity>
    </View>
  );
}

function BookingCard({ booking, onPress }: { booking: Booking; onPress: () => void }) {
  const { t } = useTranslation();
  const bk = (key: string, options?: Record<string, string>) =>
    (options != null ? t(`customer.mobile.tabs.bookings.${key}`, options as never) : t(`customer.mobile.tabs.bookings.${key}`)) as string;
  const statusStyles = useStatusStyles();
  const name =
    (booking as unknown as Record<string, unknown>).provider_name as string | undefined ||
    booking.services?.[0]?.offering_name ||
    bk("beautyServiceFallback");
  // Resolve a coherent lifecycle status: when payment has cleared but the row
  // is still `pending_payment`, treat as `pending` (awaiting provider) to
  // avoid the contradictory "Pending Payment" pill on a paid booking.
  const _bookingPaymentStatus = (booking as unknown as { payment_status?: string }).payment_status;
  const _bookingOutstanding = (booking as unknown as { outstanding_balance?: number }).outstanding_balance;
  const _resolvedStatus =
    booking.status === "pending_payment" &&
    ((_bookingPaymentStatus === "paid" || _bookingPaymentStatus === "partially_paid") ||
      (typeof _bookingOutstanding === "number" && _bookingOutstanding <= 0.005))
      ? "pending"
      : booking.status;
  const statusEntry = statusStyles[_resolvedStatus] ?? { bg: Colors.gray[100], text: Colors.gray[700] };
  const statusStyle = statusEntry;
  const lifecycleHint = (booking as { lifecycle_hint?: "upcoming" | "late_window" | "awaiting_close_out" | "past" | null })
    .lifecycle_hint;
  const paymentDisplay = getBookingPaymentDisplay({
    paymentStatus: _bookingPaymentStatus,
    paymentProvider: (booking as unknown as { payment_provider?: string }).payment_provider,
    outstandingBalance: _bookingOutstanding,
    paymentOption: (booking as unknown as { payment_option?: string }).payment_option,
    depositRequired: (booking as unknown as { deposit_required?: boolean }).deposit_required,
  });
  const paymentChipLabel = customerPaymentDisplayLabel(
    {
      paymentStatus: _bookingPaymentStatus,
      paymentProvider: (booking as unknown as { payment_provider?: string }).payment_provider,
      outstandingBalance: _bookingOutstanding,
      paymentOption: (booking as unknown as { payment_option?: string }).payment_option,
      depositRequired: (booking as unknown as { deposit_required?: boolean }).deposit_required,
    },
    (key, opts) =>
      String(t(`customer.mobile.screens.bookingDetail.${key}`, opts as never)),
  );
  const td = (key: string, opts?: Record<string, string | number>) =>
    String(t(`customer.mobile.screens.bookingDetail.${key}`, opts as never));
  const statusLabel =
    lifecycleHint === "awaiting_close_out"
      ? bk("statusAwaitingCloseOut")
      : statusEntry.label ??
        customerStatusPillLabel(
          _resolvedStatus,
          _resolvedStatus,
          td,
          (booking as unknown as { deposit_due_at?: string | null }).deposit_due_at,
        );

  return (
    <AnimatedPressable
      scaleValue={0.98}
      onPress={onPress}
      style={[
        { backgroundColor: Colors.white, borderWidth: 1, borderColor: Colors.gray[200], borderRadius: 16, padding: 20, marginBottom: 16 },
        Shadows.cardSmall,
      ]}
      accessibilityRole="button"
      accessibilityLabel={bk("bookingWithA11y", { name, status: statusLabel, date: formatDate(booking.scheduled_at) })}
      accessibilityHint={bk("viewBookingDetailsHint")}
    >
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", marginBottom: 12 }}>
        <Text style={{ fontWeight: "600", fontSize: 18, color: Colors.gray[900], flex: 1, marginEnd: 8 }} numberOfLines={1}>
          {name}
        </Text>
        <View style={{ paddingHorizontal: 12, paddingVertical: 4, borderRadius: 9999, backgroundColor: statusStyle.bg }}>
          <Text style={{ fontSize: 12, fontWeight: "600", color: statusStyle.text }}>{statusLabel}</Text>
        </View>
      </View>

      <Text style={{ color: Colors.gray[700], fontWeight: "500" }}>{formatDate(booking.scheduled_at)}</Text>
      <Text style={{ color: Colors.gray[600], fontSize: 14, marginTop: 4 }}>{formatTime(booking.scheduled_at)}</Text>
      {booking.location_type === "at_salon" && (
        <Text style={{ color: Colors.gray[500], fontSize: 14, marginTop: 4 }}>{bk("atSalon")}</Text>
      )}
      {booking.location_type === "at_home" && (
        <Text style={{ color: Colors.gray[500], fontSize: 14, marginTop: 4 }}>{bk("atYourLocation")}</Text>
      )}

      <View style={{ marginTop: 16, paddingTop: 16, borderTopWidth: 1, borderTopColor: Colors.gray[100] }}>
        <Text style={{ fontSize: 20, fontWeight: "600", color: Colors.gray[900] }}>
          {formatMoney(Number(booking.total_amount ?? 0), booking.currency || "ZAR")}
        </Text>
        {booking.is_group_booking && (
          <Text style={{ fontSize: 12, color: Colors.gray[500], marginTop: 2 }}>
            {bk("groupPortion")}
          </Text>
        )}
        <Text style={{ fontSize: 12, color: Colors.gray[500], marginTop: 2 }}>#{booking.booking_number}</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
          {booking.is_group_booking && (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4, backgroundColor: "#fdf2f8", borderRadius: 999, paddingHorizontal: 8, paddingVertical: 4 }}>
              <Ionicons name="people-outline" size={12} color="#db2777" />
              <Text style={{ fontSize: 11, fontWeight: "600", color: "#db2777" }}>
                {booking.group_booking_ref ? bk("groupWithRef", { ref: booking.group_booking_ref }) : bk("groupBooking")}
              </Text>
            </View>
          )}
          {(paymentDisplay.isPaymentSettled ||
            paymentDisplay.isDepositPaid ||
            paymentDisplay.isPartiallyRefunded ||
            paymentDisplay.isRefunded) && (
            <StatusPill tone={paymentDisplay.tone} label={paymentChipLabel} />
          )}
          {!booking.is_group_booking && booking.booking_source === "walk_in" && (
            <View style={{ backgroundColor: "#f0fdf4", borderRadius: 999, paddingHorizontal: 8, paddingVertical: 4 }}>
              <Text style={{ fontSize: 11, fontWeight: "600", color: "#166534" }}>{bk("walkIn")}</Text>
            </View>
          )}
          {!booking.is_group_booking && booking.booking_source === "online" && booking.special_requests?.startsWith("Custom order:") && (
            <View style={{ backgroundColor: "#eff6ff", borderRadius: 999, paddingHorizontal: 8, paddingVertical: 4 }}>
              <Text style={{ fontSize: 11, fontWeight: "600", color: "#1d4ed8" }}>{bk("customOffer")}</Text>
            </View>
          )}
        </View>
      </View>

      <TouchableOpacity
        onPress={onPress}
        style={{ marginTop: 16, paddingVertical: 10, borderWidth: 1, borderColor: Colors.gray[300], borderRadius: 12, alignItems: "center" }}
        accessibilityRole="button"
        accessibilityLabel={bk("viewDetailsA11y", { name })}
      >
        <Text style={{ fontWeight: "500", color: Colors.gray[900] }}>{bk("viewDetails")}</Text>
      </TouchableOpacity>
    </AnimatedPressable>
  );
}

type SortPreset = "appt_desc" | "appt_asc" | "booked_desc" | "booked_asc";

function presetToApi(p: SortPreset): { sortBy: MeBookingsSortBy; sortDir: MeBookingsSortDir } {
  switch (p) {
    case "appt_asc":
      return { sortBy: "scheduled_at", sortDir: "asc" };
    case "appt_desc":
      return { sortBy: "scheduled_at", sortDir: "desc" };
    case "booked_desc":
      return { sortBy: "created_at", sortDir: "desc" };
    case "booked_asc":
      return { sortBy: "created_at", sortDir: "asc" };
  }
}

export default function BookingsScreen() {
  useScreenTracking("Bookings");
  const { t } = useTranslation();
  const bk = useCallback(
    (key: string, options?: Record<string, string>) =>
      (options != null ? t(`customer.mobile.tabs.bookings.${key}`, options as never) : t(`customer.mobile.tabs.bookings.${key}`)) as string,
    [t],
  );
  const tabScrollPaddingBottom = useTabContentPaddingBottom();
  const { user } = useAuth();
  const { contentPadding, contentMaxWidth, isTablet } = useResponsive();
  const [tab, setTab] = useState<BookingsTabType>("upcoming");
  const [sortPreset, setSortPreset] = useState<SortPreset>("appt_desc");
  const { sortBy, sortDir } = presetToApi(sortPreset);
  const { data: bookings, loading, refreshing, error, refetch } = useBookings(tab, {
    sortBy,
    sortDir,
  });

  // Real-time: refresh list when any of the customer's bookings change (status updates, confirmations, etc.)
  const refetchRef = useRef(refetch);
  refetchRef.current = refetch;
  useEffect(() => {
    if (!user?.id) return;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        refetchRef.current();
      }, 600);
    };
    const channel = supabase
      .channel(nextRealtimeTopic(`bookings-list:customer:${user.id}`))
      .on(
        "postgres_changes" as never,
        {
          event: "*",
          schema: "public",
          table: "bookings",
          filter: `customer_id=eq.${user.id}`,
        },
        scheduleRefresh,
      )
      .subscribe();
    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      supabase.removeChannel(channel);
    };
  }, [user?.id]);

  const tabs: { key: BookingsTabType; label: string }[] = useMemo(
    () => [
      { key: "upcoming", label: bk("tabUpcoming") },
      { key: "past", label: bk("tabPast") },
      { key: "cancelled", label: bk("tabCancelled") },
    ],
    [bk],
  );

  const sortChips: { key: SortPreset; label: string }[] = useMemo(
    () => [
      { key: "appt_desc", label: bk("sortApptNewest") },
      { key: "appt_asc", label: bk("sortApptSoonest") },
      { key: "booked_desc", label: bk("sortBookedNewest") },
      { key: "booked_asc", label: bk("sortBookedOldest") },
    ],
    [bk],
  );

  const onBookingPress = useCallback(
    (b: Booking) => {
      if (b.is_group_booking && b.group_booking_id) {
        router.push({ pathname: "/(app)/group-booking-detail", params: { id: b.group_booking_id } });
        return;
      }
      router.push({ pathname: "/(app)/booking-detail", params: { id: b.id } });
    },
    []
  );

  const renderItem = useCallback(
    ({ item }: { item: Booking }) => (
      <BookingCard booking={item} onPress={() => onBookingPress(item)} />
    ),
    [onBookingPress]
  );

  const keyExtractor = useCallback((item: Booking) => item.id, []);

  if (!user) {
    return (
      <View style={{ flex: 1, backgroundColor: Colors.white }}>
        <SafeAreaView edges={["top"]} style={{ backgroundColor: Colors.white }} />
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 32 }}>
          <Text style={{ fontSize: 20, fontWeight: "600", color: Colors.gray[900], marginBottom: 8, textAlign: "center" }}>
            {bk("guestTitle")}
          </Text>
          <Text style={{ color: Colors.gray[600], textAlign: "center", marginBottom: 24 }}>
            {bk("guestBody")}
          </Text>
          <TouchableOpacity
            onPress={() => pushCustomerLogin("/(app)/(tabs)/bookings")}
            style={{ backgroundColor: Colors.primary, paddingHorizontal: 32, paddingVertical: 16, borderRadius: 12 }}
            accessibilityRole="button"
            accessibilityLabel={bk("logInA11y")}
            accessibilityHint={bk("logInHint")}
          >
            <Text style={{ color: Colors.white, fontWeight: "600" }}>{bk("logIn")}</Text>
          </TouchableOpacity>
        </View>
      </View>
    );
  }

  const contentContainerStyle = isTablet
    ? { maxWidth: contentMaxWidth, alignSelf: "center" as const, width: "100%" as const }
    : {};
  const contentWrapperStyle = { ...contentContainerStyle, flex: 1 };

  return (
    <View style={{ flex: 1, backgroundColor: Colors.gray[50] }}>
      <SafeAreaView edges={["top"]} style={{ backgroundColor: Colors.gray[50] }} />
      <View style={[contentContainerStyle, { backgroundColor: Colors.white, paddingTop: contentPadding, paddingBottom: 8 }]}>
        <View style={{ paddingHorizontal: contentPadding }}>
          <Text style={{ fontSize: 24, fontWeight: "700", color: Colors.gray[900], marginBottom: 12 }}>{bk("screenTitle")}</Text>
          <TouchableOpacity
            onPress={() => {
              haptic.selection();
              router.push("/(app)/account-settings/custom-requests" as never);
            }}
            style={{
              flexDirection: "row",
              alignItems: "center",
              marginBottom: 16,
              paddingVertical: 12,
              paddingHorizontal: 14,
              backgroundColor: Colors.gray[50],
              borderRadius: 12,
              borderWidth: 1,
              borderColor: Colors.gray[200],
            }}
            accessibilityRole="button"
            accessibilityLabel={bk("customRequestsA11y")}
            accessibilityHint={bk("customRequestsHint")}
          >
            <Ionicons name="briefcase-outline" size={22} color={Colors.primary} />
            <View style={{ flex: 1, marginStart: 12 }}>
              <Text style={{ fontSize: 15, fontWeight: "600", color: Colors.gray[900] }}>{bk("customRequestsTitle")}</Text>
              <Text style={{ fontSize: 12, color: Colors.gray[500], marginTop: 2 }}>
                {bk("customRequestsSubtitle")}
              </Text>
            </View>
            <DirectionalIcon name="chevron-forward" size={20} color={Colors.gray[400]} />
          </TouchableOpacity>
          <View style={{ flexDirection: "row" }}>
            {tabs.map((t) => (
              <TouchableOpacity
                key={t.key}
                onPress={() => { haptic.selection(); setTab(t.key); }}
                style={{
                  paddingHorizontal: 16,
                  paddingVertical: 8,
                  borderRadius: 9999,
                  backgroundColor: tab === t.key ? Colors.primary : Colors.gray[100],
                  marginEnd: 8,
                }}
                accessibilityRole="button"
                accessibilityLabel={bk("tabA11y", { label: t.label })}
                accessibilityState={{ selected: tab === t.key }}
                accessibilityHint={bk("tabHint", { label: t.label.toLowerCase() })}
              >
                <Text style={{ fontWeight: "500", color: tab === t.key ? Colors.white : Colors.gray[700] }}>
                  {t.label}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
          <Text style={{ fontSize: 12, fontWeight: "600", color: Colors.gray[500], marginTop: 14, marginBottom: 8 }}>
            {bk("sortLabel")}
          </Text>
          <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingEnd: 8 }}>
            {sortChips.map((c) => {
              const active = sortPreset === c.key;
              return (
                <TouchableOpacity
                  key={c.key}
                  onPress={() => {
                    haptic.selection();
                    setSortPreset(c.key);
                  }}
                  style={{
                    paddingHorizontal: 12,
                    paddingVertical: 7,
                    borderRadius: 9999,
                    backgroundColor: active ? Colors.gray[900] : Colors.gray[100],
                    marginEnd: 8,
                  }}
                  accessibilityRole="button"
                  accessibilityLabel={bk("sortA11y", { label: c.label })}
                  accessibilityState={{ selected: active }}
                >
                  <Text style={{ fontSize: 12, fontWeight: "600", color: active ? Colors.white : Colors.gray[700] }}>
                    {c.label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </ScrollView>
        </View>
      </View>

      {loading && !bookings.length ? (
        <View style={[contentWrapperStyle, { padding: contentPadding }]}>
          <BookingCardSkeleton />
          <BookingCardSkeleton />
          <BookingCardSkeleton />
        </View>
      ) : (
        <FlashList
          data={bookings}
          extraData={`${tab}:${sortPreset}`}
          keyExtractor={keyExtractor}
          renderItem={renderItem}
          contentContainerStyle={{
            paddingHorizontal: contentPadding,
            paddingTop: contentPadding,
            paddingBottom: tabScrollPaddingBottom,
          }}
          refreshControl={
            // §UI-audit 2026-04: added Android `colors` so the spinner
            // adopts the brand pink (iOS `tintColor` alone is ignored).
            <RefreshControl
              refreshing={refreshing}
              onRefresh={refetch}
              tintColor={Colors.primary}
              colors={[Colors.primary]}
            />
          }
          accessibilityRole="list"
          accessibilityLabel={bk("listA11y", { tab })}
          ListHeaderComponent={
            error ? (
              <View style={{ backgroundColor: "#FEF2F2", borderWidth: 1, borderColor: "#FECACA", borderRadius: 12, padding: 16, marginBottom: 16 }}>
                <Text style={{ color: "#B91C1C", marginBottom: 12 }}>{error}</Text>
                <TouchableOpacity
                  onPress={() => refetch()}
                  style={{ backgroundColor: Colors.primary, paddingVertical: 10, borderRadius: 12, alignItems: "center" }}
                  accessibilityRole="button"
                  accessibilityLabel={bk("retryLoadingA11y")}
                  accessibilityHint={bk("retryLoadingHint")}
                >
                  <Text style={{ color: Colors.white, fontWeight: "600" }}>{bk("retry")}</Text>
                </TouchableOpacity>
              </View>
            ) : null
          }
          ListEmptyComponent={
            error ? null : <EmptyBookingsTab tab={tab} />
          }
        />
      )}
    </View>
  );
}
