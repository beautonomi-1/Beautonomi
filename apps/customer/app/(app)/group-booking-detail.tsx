import { useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Alert, RefreshControl, ScrollView, Text, TextInput, TouchableOpacity, View } from "react-native";
import { Stack, router, useLocalSearchParams } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import { SafeAreaView } from "react-native-safe-area-context";
import { api } from "@/lib/api-client";
import { Colors, Shadows } from "@/constants/colors";
import { useResponsive } from "@/hooks/useResponsive";
import { useScreenTracking } from "@/hooks/useScreenTracking";
import { haptic } from "@/lib/haptics";
import { getApiErrorMessage, getApiErrorCode } from "@/lib/api-error";
import { getTenantDefaultCurrency } from "@/lib/config-bundle";
import { subtractMoney, formatMoney, collectBookingProductLines } from "@beautonomi/utils";
import { useTranslation } from "@beautonomi/i18n";
import { DirectionalIcon } from "@/components/ui/DirectionalIcon";
import { getTenantLocaleTag } from "@/lib/locale";
import {
  groupPaymentBadge,
  groupPayerSummaryLine,
  participantPaymentBadge,
} from "@/lib/group-booking-payment-display";
import { customerStatusPillLabel } from "@/lib/customer-booking-display-labels";
import { resolveEffectiveBookingLifecycleStatus } from "@beautonomi/utils";

type ParticipantAddon = {
  id: string | null;
  name: string | null;
  price: number;
  duration_minutes: number | null;
};

type Participant = {
  id: string;
  booking_id: string | null;
  is_current_user: boolean;
  name: string;
  email: string | null;
  phone: string | null;
  is_primary_contact: boolean;
  service_name: string;
  price: number;
  duration_minutes: number | null;
  addons?: ParticipantAddon[];
  checked_in: boolean;
  checked_out: boolean;
  booking_status: string | null;
  payment_status: string | null;
  booking_number: string | null;
  total_paid?: number;
  total_refunded?: number;
  share_amount_due?: number | null;
  share_amount_paid?: number;
  share_status?: string | null;
};

type GroupProduct = {
  name: string;
  quantity: number;
  unit_price: number;
  total: number;
};

type GroupBookingDetail = {
  id: string;
  ref_number: string;
  title: string;
  status: string;
  scheduled_at: string;
  provider?: { business_name?: string | null; phone?: string | null; email?: string | null } | null;
  location?: { name?: string | null; address_line1?: string | null; city?: string | null; country?: string | null } | null;
  location_type?: string | null;
  address?: { line1?: string | null; city?: string | null; country?: string | null } | null;
  package_name?: string | null;
  participant_count: number;
  max_participants?: number | null;
  participants: Participant[];
  products?: GroupProduct[];
  travel_fee?: number;
  total_price: number;
  currency?: string | null;
  payment_status?: string | null;
  amount_paid?: number;
  balance_due?: number;
  total_refunded?: number;
  is_invoiced?: boolean;
  paid_by?: string | null;
  is_primary_payer?: boolean;
  lead_booking_id?: string | null;
  notes?: string | null;
  customer_reschedule?: { allowed?: boolean; code?: string; hours_before?: number };
};

/** Mirrors resendGroupGuestInvite: any open split share with money still owed. */
function shareIsOpen(p: Participant): boolean {
  if (p.share_amount_due == null) return false;
  const status = String(p.share_status ?? "").toLowerCase();
  if (status === "paid" || status === "cancelled" || status === "waived") return false;
  return subtractMoney(Number(p.share_amount_due), Number(p.share_amount_paid ?? 0)) > 0.005;
}

function formatDate(value: string | null | undefined, translate: (key: string) => string) {
  if (!value) return translate("notScheduled");
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return translate("invalidDate");
  return d.toLocaleDateString(getTenantLocaleTag(), { weekday: "long", month: "long", day: "numeric", year: "numeric" });
}

function formatTime(value?: string | null) {
  if (!value) return "";
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return "";
  return d.toLocaleTimeString(getTenantLocaleTag(), { hour: "2-digit", minute: "2-digit" });
}

/** Date and time inputs use the same phone clock as the session heading and the save. */
function localDateTimeInputs(value: string): { date: string; time: string } | null {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return null;
  const month = String(parsed.getMonth() + 1).padStart(2, "0");
  const day = String(parsed.getDate()).padStart(2, "0");
  const hour = String(parsed.getHours()).padStart(2, "0");
  const minute = String(parsed.getMinutes()).padStart(2, "0");
  return {
    date: `${parsed.getFullYear()}-${month}-${day}`,
    time: `${hour}:${minute}`,
  };
}

function formatGroupMoney(value: number, currency?: string | null) {
  return formatMoney(Number(value || 0), currency?.trim() || getTenantDefaultCurrency());
}

function statusColor(status: string) {
  if (status === "completed") return { bg: "#DBEAFE", fg: "#1D4ED8" };
  if (status === "cancelled" || status === "no_show") return { bg: "#FEE2E2", fg: "#B91C1C" };
  if (status === "started" || status === "in_progress") return { bg: "#EDE9FE", fg: "#7C3AED" };
  if (status === "pending" || status === "pending_payment") return { bg: "#FEF3C7", fg: "#92400E" };
  return { bg: "#DCFCE7", fg: "#15803D" };
}

function humanStatus(status: string, translate: (key: string) => string): string {
  switch (status) {
    case "pending": return translate("statusPending");
    case "confirmed": return translate("statusConfirmed");
    case "booked": return translate("statusBooked");
    case "started": return translate("statusInProgress");
    case "in_progress": return translate("statusInProgress");
    case "completed": return translate("statusCompleted");
    case "cancelled": return translate("statusCancelled");
    default: return status.charAt(0).toUpperCase() + status.slice(1).replace(/_/g, " ");
  }
}

export default function GroupBookingDetailScreen() {
  useScreenTracking("Group Booking Detail");
  const { t } = useTranslation();
  const gbd = useCallback(
    (key: string, options?: Record<string, string | number>) => {
      const fullKey = `customer.mobile.screens.groupBookingDetail.${key}`;
      return (options != null ? t(fullKey, options as never) : t(fullKey)) as string;
    },
    [t],
  );
  const params = useLocalSearchParams<{ id?: string | string[] }>();
  const id = useMemo(() => {
    const raw = params.id;
    return (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? "";
  }, [params.id]);
  const { contentPadding, contentMaxWidth, isTablet } = useResponsive();
  const [data, setData] = useState<GroupBookingDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showReschedule, setShowReschedule] = useState(false);
  const [rescheduleDate, setRescheduleDate] = useState("");
  const [rescheduleTime, setRescheduleTime] = useState("");
  const [savingReschedule, setSavingReschedule] = useState(false);

  const load = useCallback(async (silent = false) => {
    if (!id) {
      setError(gbd("groupBookingNotFound"));
      setLoading(false);
      return;
    }
    if (!silent) setLoading(true);
    setError(null);
    const res = await api.get<GroupBookingDetail>(`/api/me/group-bookings/${id}`);
    if (res.error) {
      setError(getApiErrorMessage(res.error, gbd("loadFailed")));
      setData(null);
    } else {
      setData(res.data ?? null);
    }
    setLoading(false);
  }, [gbd, id]);

  useEffect(() => {
    void load();
  }, [load]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    await load(true);
    setRefreshing(false);
  }, [load]);

  const constrained = isTablet ? { maxWidth: contentMaxWidth, alignSelf: "center" as const, width: "100%" as const } : {};
  const colors = statusColor(data?.status ?? "confirmed");
  const gbp = useCallback(
    (key: string, opts?: Record<string, string | number>) =>
      t(`customer.mobile.components.groupBookingPayment.${key}`, opts) as string,
    [t],
  );
  const groupPayment = groupPaymentBadge(data?.payment_status, gbp);
  const payerLine = data
    ? groupPayerSummaryLine(
        {
          isPrimaryPayer: Boolean(data.is_primary_payer),
          paidBy: data.paid_by ?? null,
        },
        gbp,
      )
    : null;
  const groupBalanceDue = Number(data?.balance_due ?? 0);
  const currentUserParticipant = data?.participants.find((p) => p.is_current_user) ?? null;
  const currentUserBookingStatus = (currentUserParticipant?.booking_status ?? "").toLowerCase();
  const currentUserPaymentStatus = String(currentUserParticipant?.payment_status ?? "").toLowerCase();
  const payBookingId =
    currentUserParticipant?.booking_id &&
    !["paid", "refunded"].includes(currentUserPaymentStatus) &&
    !["cancelled", "no_show"].includes(currentUserBookingStatus) &&
    (groupBalanceDue > 0 || currentUserPaymentStatus === "pending" || currentUserPaymentStatus === "partially_paid")
      ? currentUserParticipant.booking_id
      : null;
  const isPrimaryContact = Boolean(data?.participants.some((p) => p.is_current_user && p.is_primary_contact));
  const groupSessionOpen =
    isPrimaryContact &&
    data != null &&
    !["completed", "cancelled", "started"].includes(data.status) &&
    !["cancelled", "no_show"].includes(currentUserBookingStatus);
  const canRescheduleGroup =
    groupSessionOpen && data?.customer_reschedule?.allowed !== false;
  const bd = useCallback(
    (key: string, opts?: Record<string, string | number>) =>
      String(t(`customer.mobile.screens.bookingDetail.${key}`, opts as never)),
    [t],
  );

  const [guestActionId, setGuestActionId] = useState<string | null>(null);
  const groupOpen = data != null && !["completed", "cancelled", "started", "in_progress"].includes(data.status);

  const resendInvite = useCallback(
    async (participantId: string) => {
      setGuestActionId(participantId);
      const res = await api.post(
        `/api/me/group-bookings/${encodeURIComponent(id)}/participants/${encodeURIComponent(participantId)}/invite`,
        {},
      );
      setGuestActionId(null);
      if (res.error) {
        Alert.alert(gbd("inviteResendFailed"), getApiErrorMessage(res.error));
        return;
      }
      haptic.success();
      Alert.alert(gbd("inviteResent"));
    },
    [gbd, id],
  );

  const cancelGuest = useCallback(
    (participant: Participant) => {
      const self = participant.is_current_user;
      Alert.alert(
        self ? gbd("cancelMySpot") : gbd("removeGuest"),
        self ? gbd("cancelMySpotConfirm") : gbd("removeGuestConfirm", { name: participant.name }),
        [
          { text: t("common.cancel") as string, style: "cancel" },
          {
            text: self ? gbd("cancelMySpot") : gbd("removeGuest"),
            style: "destructive",
            onPress: () => {
              void (async () => {
                setGuestActionId(participant.id);
                const res = await api.post(
                  `/api/me/group-bookings/${encodeURIComponent(id)}/participants/${encodeURIComponent(participant.id)}/cancel`,
                  {},
                );
                setGuestActionId(null);
                if (res.error) {
                  Alert.alert(gbd("guestCancelFailed"), getApiErrorMessage(res.error));
                  return;
                }
                haptic.success();
                Alert.alert(self ? gbd("spotCancelled") : gbd("guestRemoved"));
                await load(true);
              })();
            },
          },
        ],
      );
    },
    [gbd, id, load, t],
  );

  const submitReschedule = useCallback(async (acceptTravelFeeChange = false) => {
    if (!id) return;
    const parsed = Date.parse(`${rescheduleDate}T${rescheduleTime}:00`);
    if (!Number.isFinite(parsed)) {
      Alert.alert(gbd("invalidDateTimeTitle"), gbd("invalidDateTimeBody"));
      return;
    }
    setSavingReschedule(true);
    try {
      const res = await api.post(`/api/me/group-bookings/${id}/reschedule`, {
        new_datetime: new Date(parsed).toISOString(),
        ...(acceptTravelFeeChange ? { accept_travel_fee_change: true } : {}),
      });
      if (res.error) {
        if (getApiErrorCode(res.error) === "TRAVEL_FEE_CHANGED") {
          Alert.alert(gbd("couldNotReschedule"), getApiErrorMessage(res.error), [
            { text: t("common.cancel"), style: "cancel" },
            { text: t("common.confirm"), onPress: () => void submitReschedule(true) },
          ]);
          return;
        }
        Alert.alert(gbd("couldNotReschedule"), getApiErrorMessage(res.error, gbd("rescheduleTryAnotherTime")));
        return;
      }
      haptic.success();
      setShowReschedule(false);
      await load(true);
    } finally {
      setSavingReschedule(false);
    }
  }, [gbd, id, load, rescheduleDate, rescheduleTime, t]);

  return (
    <View style={{ flex: 1, backgroundColor: Colors.gray[50] }}>
      <Stack.Screen options={{ title: gbd("stackTitle") }} />
      <SafeAreaView edges={["top"]} style={{ backgroundColor: Colors.white }} />
      <View style={[constrained, { paddingHorizontal: contentPadding, paddingVertical: 14, backgroundColor: Colors.white, borderBottomWidth: 1, borderBottomColor: Colors.gray[200] }]}>
        <TouchableOpacity onPress={() => router.back()} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <DirectionalIcon name="chevron-back" size={20} color={Colors.gray[700]} />
          <Text style={{ fontWeight: "600", color: Colors.gray[700] }}>{gbd("back")}</Text>
        </TouchableOpacity>
      </View>

      {loading ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 10 }}>
          <ActivityIndicator color={Colors.primary} size="large" />
          <Text style={{ color: Colors.gray[500], fontSize: 14 }}>{gbd("loadingSession")}</Text>
        </View>
      ) : error ? (
        <View style={[constrained, { flex: 1, padding: contentPadding, alignItems: "center", justifyContent: "center" }]}>
          <Ionicons name="calendar-outline" size={48} color={Colors.gray[300]} style={{ marginBottom: 12 }} />
          <Text style={{ fontSize: 18, fontWeight: "700", color: Colors.gray[900], marginBottom: 8 }}>{gbd("groupSessionNotFound")}</Text>
          <Text style={{ color: Colors.gray[600], textAlign: "center", marginBottom: 24 }}>{error}</Text>
          {id ? (
            <TouchableOpacity onPress={() => void load()} style={{ backgroundColor: Colors.primary, paddingHorizontal: 18, paddingVertical: 12, borderRadius: 12 }}>
              <Text style={{ color: Colors.white, fontWeight: "700" }}>{gbd("retry")}</Text>
            </TouchableOpacity>
          ) : (
            <TouchableOpacity onPress={() => router.back()} style={{ paddingHorizontal: 18, paddingVertical: 12 }}>
              <Text style={{ color: Colors.primary, fontWeight: "700" }}>{gbd("goBack")}</Text>
            </TouchableOpacity>
          )}
        </View>
      ) : !data ? (
        <View style={[constrained, { flex: 1, padding: contentPadding, alignItems: "center", justifyContent: "center" }]}>
          <Ionicons name="calendar-outline" size={48} color={Colors.gray[300]} style={{ marginBottom: 12 }} />
          <Text style={{ fontSize: 18, fontWeight: "700", color: Colors.gray[900], marginBottom: 8 }}>{gbd("sessionNotFound")}</Text>
          <Text style={{ color: Colors.gray[600], textAlign: "center", marginBottom: 24 }}>{gbd("sessionGoneBody")}</Text>
          <TouchableOpacity onPress={() => router.back()} style={{ paddingHorizontal: 18, paddingVertical: 12 }}>
            <Text style={{ color: Colors.primary, fontWeight: "700" }}>{gbd("goBack")}</Text>
          </TouchableOpacity>
        </View>
      ) : data ? (
        <ScrollView
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={Colors.primary} />}
          contentContainerStyle={[constrained, { padding: contentPadding, paddingBottom: 48 }]}
        >
          <View style={[{ backgroundColor: Colors.white, borderRadius: 18, padding: 18, marginBottom: 16 }, Shadows.cardSmall]}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
              <View style={{ flex: 1 }}>
                <Text style={{ color: Colors.gray[500], fontSize: 12, fontWeight: "700", textTransform: "uppercase" }}>{data.ref_number}</Text>
                <Text style={{ color: Colors.gray[900], fontSize: 24, fontWeight: "800", marginTop: 4 }}>{data.title}</Text>
                <Text style={{ color: Colors.gray[700], marginTop: 8 }}>{formatDate(data.scheduled_at, gbd)} · {formatTime(data.scheduled_at)}</Text>
                {currentUserBookingStatus === "cancelled" ? (
                  <Text style={{ color: "#B91C1C", fontWeight: "600", fontSize: 13, marginTop: 10 }}>
                    {gbd("yourBookingCancelled")}
                  </Text>
                ) : currentUserBookingStatus === "no_show" ? (
                  <Text style={{ color: Colors.gray[700], fontWeight: "600", fontSize: 13, marginTop: 10 }}>
                    {gbd("yourBookingNoShow")}
                  </Text>
                ) : null}
                {groupOpen && !isPrimaryContact ? (
                  <Text style={{ color: Colors.gray[600], fontSize: 13, marginTop: 10 }}>
                    {gbd("askOrganizerToReschedule")}
                  </Text>
                ) : null}
                {canRescheduleGroup ? (
                  <TouchableOpacity
                    onPress={() => {
                      const inputs = localDateTimeInputs(data.scheduled_at);
                      if (inputs) {
                        setRescheduleDate(inputs.date);
                        setRescheduleTime(inputs.time);
                      }
                      setShowReschedule(true);
                    }}
                    style={{ marginTop: 12, alignSelf: "flex-start", backgroundColor: Colors.primary, borderRadius: 10, paddingHorizontal: 14, paddingVertical: 10 }}
                  >
                    <Text style={{ color: Colors.white, fontWeight: "700", fontSize: 13 }}>{gbd("rescheduleSession")}</Text>
                  </TouchableOpacity>
                ) : null}
                {groupSessionOpen && data.lead_booking_id ? (
                  <>
                    <TouchableOpacity
                      onPress={() =>
                        router.push({ pathname: "/(app)/booking-detail", params: { id: data.lead_booking_id! } })
                      }
                      accessibilityRole="button"
                      style={{ marginTop: 10, alignSelf: "flex-start", borderWidth: 1, borderColor: Colors.gray[300], borderRadius: 10, paddingHorizontal: 14, paddingVertical: 10 }}
                    >
                      <Text style={{ color: Colors.gray[800], fontWeight: "700", fontSize: 13 }}>{gbd("cancelGroupSession")}</Text>
                    </TouchableOpacity>
                    <Text style={{ color: Colors.gray[500], fontSize: 12, marginTop: 6 }}>{gbd("cancelGroupSessionHint")}</Text>
                  </>
                ) : null}
              </View>
              <View style={{ alignItems: "flex-end", gap: 4 }}>
                <Text style={{ color: Colors.gray[500], fontSize: 10, fontWeight: "600" }}>
                  {gbd("sessionStatus", { status: humanStatus(data.status, gbd) })}
                </Text>
                <View style={{ backgroundColor: colors.bg, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 6 }}>
                  <Text style={{ color: colors.fg, fontWeight: "700", fontSize: 12 }}>{humanStatus(data.status, gbd)}</Text>
                </View>
              </View>
            </View>
            <View style={{ marginTop: 16, flexDirection: "row", gap: 10 }}>
              <View style={{ flex: 1, backgroundColor: Colors.gray[50], borderRadius: 12, padding: 12 }}>
                <Text style={{ color: Colors.gray[500], fontSize: 12 }}>{gbd("participants")}</Text>
                <Text style={{ color: Colors.gray[900], fontSize: 18, fontWeight: "800" }}>
                  {data.participant_count}{data.max_participants ? ` / ${data.max_participants}` : ""}
                </Text>
              </View>
              <View style={{ flex: 1, backgroundColor: Colors.gray[50], borderRadius: 12, padding: 12 }}>
                <Text style={{ color: Colors.gray[500], fontSize: 12 }}>{gbd("sessionTotal")}</Text>
                <Text style={{ color: Colors.gray[900], fontSize: 18, fontWeight: "800" }}>
                  {formatGroupMoney(data.total_price, data.currency)}
                </Text>
              </View>
            </View>
          </View>

          {(data.payment_status || data.amount_paid != null) && (
            <View style={[{ backgroundColor: Colors.white, borderRadius: 18, padding: 18, marginBottom: 16 }, Shadows.cardSmall]}>
              <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", gap: 12, marginBottom: 10 }}>
                <Text style={{ fontSize: 18, fontWeight: "800", color: Colors.gray[900] }}>{gbd("payment")}</Text>
                {groupPayment ? (
                  <View style={{ backgroundColor: groupPayment.bg, borderRadius: 999, paddingHorizontal: 10, paddingVertical: 6 }}>
                    <Text style={{ color: groupPayment.fg, fontWeight: "700", fontSize: 12 }}>{groupPayment.label}</Text>
                  </View>
                ) : null}
              </View>
              <Text style={{ color: Colors.gray[700], fontSize: 15, fontWeight: "600" }}>
                {gbd("paidOfTotal", {
                  paid: formatGroupMoney(data.amount_paid ?? 0, data.currency),
                  total: formatGroupMoney(data.total_price, data.currency),
                })}
              </Text>
              {groupBalanceDue > 0 ? (
                <Text style={{ color: "#92400E", fontSize: 14, fontWeight: "600", marginTop: 6 }}>
                  {gbd("balanceDue", { amount: formatGroupMoney(groupBalanceDue, data.currency) })}
                </Text>
              ) : null}
              {payBookingId ? (
                <TouchableOpacity
                  accessibilityRole="button"
                  onPress={() => {
                    haptic.selection();
                    router.push({ pathname: "/(app)/booking-detail", params: { id: payBookingId } });
                  }}
                  style={{ marginTop: 12, alignSelf: "flex-start", backgroundColor: Colors.primary, borderRadius: 10, paddingHorizontal: 14, paddingVertical: 10 }}
                >
                  <Text style={{ color: Colors.white, fontWeight: "700", fontSize: 13 }}>{gbd("payNow")}</Text>
                </TouchableOpacity>
              ) : null}
              {(data.total_refunded ?? 0) > 0 ? (
                <Text style={{ color: Colors.gray[600], fontSize: 13, marginTop: 6 }}>
                  {gbd("refunded", { amount: formatGroupMoney(data.total_refunded ?? 0, data.currency) })}
                </Text>
              ) : null}
              {payerLine ? (
                <Text style={{ color: Colors.gray[600], fontSize: 13, marginTop: 8 }}>{payerLine}</Text>
              ) : null}
              {data.is_invoiced === false ? (
                <Text style={{ color: Colors.gray[500], fontSize: 12, marginTop: 6 }}>
                  {gbd("invoicePendingHint")}
                </Text>
              ) : null}
            </View>
          )}

          <View style={[{ backgroundColor: Colors.white, borderRadius: 18, padding: 18, marginBottom: 16 }, Shadows.cardSmall]}>
            <Text style={{ fontSize: 18, fontWeight: "800", color: Colors.gray[900], marginBottom: 8 }}>{gbd("provider")}</Text>
            <Text style={{ fontWeight: "700", color: Colors.gray[900] }}>{data.provider?.business_name ?? gbd("provider")}</Text>
            <Text style={{ color: Colors.gray[600], marginTop: 6 }}>
              {data.location_type === "at_home"
                ? [data.address?.line1, data.address?.city, data.address?.country].filter(Boolean).join(", ") || gbd("atYourLocation")
                : [data.location?.name, data.location?.address_line1, data.location?.city].filter(Boolean).join(", ") || gbd("atSalon")}
            </Text>
          </View>

          {(data.package_name || data.notes) && (
            <View style={[{ backgroundColor: Colors.white, borderRadius: 18, padding: 18, marginBottom: 16 }, Shadows.cardSmall]}>
              {data.package_name && (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginBottom: data.notes ? 10 : 0 }}>
                  <Ionicons name="pricetag-outline" size={15} color={Colors.gray[500]} />
                  <Text style={{ color: Colors.gray[700], fontSize: 14, fontWeight: "600" }}>{data.package_name}</Text>
                </View>
              )}
              {data.notes && (
                <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
                  <Ionicons name="document-text-outline" size={15} color={Colors.gray[500]} style={{ marginTop: 2 }} />
                  <Text style={{ flex: 1, color: Colors.gray[600], fontSize: 14, lineHeight: 20 }}>{data.notes}</Text>
                </View>
              )}
            </View>
          )}

          <View style={[{ backgroundColor: Colors.white, borderRadius: 18, padding: 18, marginBottom: 16 }, Shadows.cardSmall]}>
            <Text style={{ fontSize: 18, fontWeight: "800", color: Colors.gray[900], marginBottom: 12 }}>{gbd("participants")}</Text>
            {data.participants.length === 0 && (
              <Text style={{ color: Colors.gray[400], fontSize: 14, fontStyle: "italic", textAlign: "center", paddingVertical: 12 }}>
                {gbd("noParticipantsYet")}
              </Text>
            )}
            {data.participants.map((p) => {
              const badge = participantPaymentBadge(p.payment_status, groupBalanceDue, gbp);
              const rawBookingStatus = String(p.booking_status ?? "").toLowerCase();
              const effectiveBookingStatus = rawBookingStatus
                ? resolveEffectiveBookingLifecycleStatus({
                    status: rawBookingStatus,
                    paymentStatus: p.payment_status,
                  })
                : "";
              const bookingStatusLabel =
                rawBookingStatus && effectiveBookingStatus
                  ? customerStatusPillLabel(rawBookingStatus, effectiveBookingStatus, bd)
                  : null;
              const bookingStatusColors = rawBookingStatus ? statusColor(effectiveBookingStatus || rawBookingStatus) : null;
              return (
                <TouchableOpacity
                  key={p.id}
                  disabled={!p.booking_id}
                  onPress={() => {
                    if (!p.booking_id) return;
                    haptic.selection();
                    router.push({ pathname: "/(app)/booking-detail", params: { id: p.booking_id } });
                  }}
                  style={[
                    { borderWidth: 1, borderColor: p.is_current_user ? Colors.primary : Colors.gray[200], borderRadius: 14, padding: 14, marginBottom: 10 },
                    !p.booking_id && { opacity: 0.7 },
                  ]}
                >
                  <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", gap: 10 }}>
                    <View style={{ flex: 1 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <Text style={{ fontWeight: "800", color: Colors.gray[900] }}>{p.name}</Text>
                        {p.is_current_user && (
                          <View style={{ backgroundColor: Colors.primary + "20", borderRadius: 99, paddingHorizontal: 6, paddingVertical: 2 }}>
                            <Text style={{ color: Colors.primary, fontSize: 10, fontWeight: "700" }}>{gbd("youBadge")}</Text>
                          </View>
                        )}
                        {p.is_primary_contact && (
                          <View style={{ backgroundColor: "#FDF2F8", borderRadius: 99, paddingHorizontal: 6, paddingVertical: 2 }}>
                            <Text style={{ color: "#9D174D", fontSize: 10, fontWeight: "700" }}>{gbd("organiserBadge")}</Text>
                          </View>
                        )}
                        {badge ? (
                          <View style={{ backgroundColor: badge.bg, borderRadius: 99, paddingHorizontal: 6, paddingVertical: 2 }}>
                            <Text style={{ color: badge.fg, fontSize: 10, fontWeight: "700" }}>{badge.label}</Text>
                          </View>
                        ) : null}
                        {bookingStatusLabel && bookingStatusColors ? (
                          <View
                            style={{
                              backgroundColor: bookingStatusColors.bg,
                              borderRadius: 99,
                              paddingHorizontal: 6,
                              paddingVertical: 2,
                            }}
                          >
                            <Text style={{ color: bookingStatusColors.fg, fontSize: 10, fontWeight: "700" }}>
                              {bookingStatusLabel}
                            </Text>
                          </View>
                        ) : null}
                      </View>
                      <Text style={{ color: Colors.gray[700], fontWeight: "600", marginTop: 4 }}>{p.service_name}</Text>
                      {Array.isArray(p.addons) && p.addons.length > 0 ? (
                        <Text style={{ color: Colors.gray[500], fontSize: 12, marginTop: 2 }}>
                          + {p.addons.map((ao) => ao.name ?? gbd("addonFallback")).join(", ")}
                        </Text>
                      ) : null}
                      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", marginTop: 4 }}>
                        <Text style={{ color: Colors.gray[600], fontSize: 14, fontWeight: "700" }}>
                          {formatGroupMoney(p.price, data.currency)}
                        </Text>
                        {p.duration_minutes ? (
                          <Text style={{ color: Colors.gray[400], fontSize: 12 }}>{gbd("durationMinutes", { minutes: p.duration_minutes })}</Text>
                        ) : null}
                      </View>
                      <Text style={{ color: Colors.gray[400], fontSize: 11, marginTop: 4 }}>
                        {p.checked_in ? gbd("checkedIn") : gbd("notCheckedIn")}{p.checked_out ? gbd("checkedOutSuffix") : ""}
                      </Text>
                      {!p.booking_id && (
                        <Text style={{ color: Colors.gray[400], fontSize: 11, marginTop: 2, fontStyle: "italic" }}>
                          {gbd("bookingDetailsUnavailable")}
                        </Text>
                      )}
                      {!p.is_primary_contact && p.share_status ? (
                        <Text
                          style={{
                            fontSize: 12,
                            fontWeight: "600",
                            marginTop: 4,
                            color:
                              p.share_status === "paid"
                                ? "#15803D"
                                : p.share_status === "cancelled"
                                  ? Colors.gray[500]
                                  : "#92400E",
                          }}
                        >
                          {p.share_status === "paid"
                            ? gbd("shareStatusPaid")
                            : p.share_status === "cancelled"
                              ? gbd("shareStatusCancelled")
                              : gbd("shareStatusPending", {
                                  amount: formatGroupMoney(
                                    Math.max(0, subtractMoney(Number(p.share_amount_due ?? 0), Number(p.share_amount_paid ?? 0))),
                                    data.currency,
                                  ),
                                })}
                        </Text>
                      ) : null}
                      {groupOpen && !p.is_primary_contact && !p.booking_id && p.share_status !== "cancelled" ? (
                        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 8 }}>
                          {data.is_primary_payer && shareIsOpen(p) ? (
                            <TouchableOpacity
                              accessibilityRole="button"
                              disabled={guestActionId === p.id}
                              onPress={() => void resendInvite(p.id)}
                              style={{ borderWidth: 1, borderColor: Colors.gray[300], borderRadius: 99, paddingHorizontal: 12, paddingVertical: 6 }}
                            >
                              <Text style={{ fontSize: 12, fontWeight: "700", color: Colors.gray[800] }}>{gbd("resendPayLink")}</Text>
                            </TouchableOpacity>
                          ) : null}
                          {data.is_primary_payer || p.is_current_user ? (
                            <TouchableOpacity
                              accessibilityRole="button"
                              disabled={guestActionId === p.id}
                              onPress={() => cancelGuest(p)}
                              style={{ borderWidth: 1, borderColor: "#FCA5A5", borderRadius: 99, paddingHorizontal: 12, paddingVertical: 6 }}
                            >
                              <Text style={{ fontSize: 12, fontWeight: "700", color: "#B91C1C" }}>
                                {p.is_current_user ? gbd("cancelMySpot") : gbd("removeGuest")}
                              </Text>
                            </TouchableOpacity>
                          ) : null}
                        </View>
                      ) : null}
                    </View>
                    {p.booking_id ? <DirectionalIcon name="chevron-forward" size={18} color={Colors.gray[400]} style={{ marginTop: 2 }} /> : null}
                  </View>
                </TouchableOpacity>
              );
            })}
          </View>

          {/* Products */}
          {collectBookingProductLines(data).length > 0 ? (
            <View style={[{ backgroundColor: Colors.white, borderRadius: 18, padding: 18, marginBottom: 16 }, Shadows.cardSmall]}>
              <Text style={{ fontSize: 18, fontWeight: "800", color: Colors.gray[900], marginBottom: 12 }}>{gbd("products")}</Text>
              {collectBookingProductLines(data).map((line) => (
                <View key={line.id} style={{ flexDirection: "row", justifyContent: "space-between", paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: Colors.gray[100] }}>
                  <View style={{ flex: 1 }}>
                    <Text style={{ fontWeight: "600", color: Colors.gray[900] }}>{line.name === "Product" ? gbd("products") : line.variantLabel ? `${line.name} · ${line.variantLabel}` : line.name}</Text>
                    {line.quantity > 1 ? (
                      <Text style={{ color: Colors.gray[500], fontSize: 12, marginTop: 2 }}>
                        {gbd("productQtyLine", {
                          unitPrice: formatGroupMoney(line.unitPrice, data.currency),
                          quantity: line.quantity,
                        })}
                      </Text>
                    ) : null}
                  </View>
                  <Text style={{ fontWeight: "700", color: Colors.gray[900] }}>{formatGroupMoney(line.totalPrice, data.currency)}</Text>
                </View>
              ))}
            </View>
          ) : null}

          {/* Price breakdown */}
          <View style={[{ backgroundColor: Colors.white, borderRadius: 18, padding: 18 }, Shadows.cardSmall]}>
            <Text style={{ fontSize: 18, fontWeight: "800", color: Colors.gray[900], marginBottom: 12 }}>{gbd("priceBreakdown")}</Text>
            {data.participants.map((p) => (
              <View key={p.id} style={{ flexDirection: "row", justifyContent: "space-between", paddingVertical: 4 }}>
                <Text style={{ color: Colors.gray[600], flex: 1 }} numberOfLines={1}>{gbd("participantServiceLine", { name: p.name, service: p.service_name })}</Text>
                <Text style={{ color: Colors.gray[900], fontWeight: "600" }}>{formatGroupMoney(p.price, data.currency)}</Text>
              </View>
            ))}
            {collectBookingProductLines(data).map((line) => (
                <View key={`prod-${line.id}`} style={{ flexDirection: "row", justifyContent: "space-between", paddingVertical: 4 }}>
                  <Text style={{ color: Colors.gray[600], flex: 1 }} numberOfLines={1}>{gbd("productQtyShort", { name: line.variantLabel ? `${line.name} · ${line.variantLabel}` : line.name, quantity: line.quantity })}</Text>
                  <Text style={{ color: Colors.gray[900], fontWeight: "600" }}>{formatGroupMoney(line.totalPrice, data.currency)}</Text>
                </View>
              ))}
            {(data.travel_fee ?? 0) > 0 ? (
              <View style={{ flexDirection: "row", justifyContent: "space-between", paddingVertical: 4 }}>
                <Text style={{ color: Colors.gray[600] }}>{gbd("travelFee")}</Text>
                <Text style={{ color: Colors.gray[900], fontWeight: "600" }}>{formatGroupMoney(data.travel_fee ?? 0, data.currency)}</Text>
              </View>
            ) : null}
            <View style={{ flexDirection: "row", justifyContent: "space-between", paddingTop: 12, marginTop: 4, borderTopWidth: 1, borderTopColor: Colors.gray[200] }}>
              <Text style={{ fontSize: 16, fontWeight: "800", color: Colors.gray[900] }}>{gbd("total")}</Text>
              <Text style={{ fontSize: 16, fontWeight: "800", color: Colors.gray[900] }}>{formatGroupMoney(data.total_price, data.currency)}</Text>
            </View>
          </View>
        </ScrollView>
      ) : null}
      {showReschedule ? (
        <View style={{ position: "absolute", left: 0, right: 0, bottom: 0, top: 0, backgroundColor: "rgba(0,0,0,0.35)", justifyContent: "flex-end" }}>
          <View style={{ backgroundColor: Colors.white, borderTopLeftRadius: 20, borderTopRightRadius: 20, padding: 20 }}>
            <Text style={{ fontSize: 18, fontWeight: "800", color: Colors.gray[900], marginBottom: 8 }}>{gbd("rescheduleModalTitle")}</Text>
            <Text style={{ color: Colors.gray[600], fontSize: 13, marginBottom: 12 }}>
              {gbd("rescheduleModalBody")}
            </Text>
            <Text style={{ color: Colors.gray[600], fontSize: 12, marginBottom: 6 }}>{gbd("dateLabel")}</Text>
            <TextInput
              value={rescheduleDate}
              onChangeText={setRescheduleDate}
              placeholder={gbd("datePlaceholder")}
              autoCapitalize="none"
              style={{ borderWidth: 1, borderColor: Colors.gray[200], borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, marginBottom: 10 }}
            />
            <Text style={{ color: Colors.gray[600], fontSize: 12, marginBottom: 6 }}>{gbd("timeLabel")}</Text>
            <TextInput
              value={rescheduleTime}
              onChangeText={setRescheduleTime}
              placeholder={gbd("timePlaceholder")}
              autoCapitalize="none"
              style={{ borderWidth: 1, borderColor: Colors.gray[200], borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, marginBottom: 10 }}
            />
            <View style={{ flexDirection: "row", gap: 10, marginTop: 12 }}>
              <TouchableOpacity
                onPress={() => setShowReschedule(false)}
                style={{ flex: 1, borderRadius: 12, borderWidth: 1, borderColor: Colors.gray[200], paddingVertical: 14, alignItems: "center" }}
              >
                <Text style={{ fontWeight: "700", color: Colors.gray[700] }}>{gbd("cancel")}</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={() => void submitReschedule()}
                disabled={savingReschedule}
                style={{ flex: 2, borderRadius: 12, backgroundColor: Colors.primary, paddingVertical: 14, alignItems: "center", opacity: savingReschedule ? 0.7 : 1 }}
              >
                <Text style={{ fontWeight: "700", color: Colors.white }}>
                  {savingReschedule ? gbd("saving") : gbd("saveNewTime")}
                </Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      ) : null}
    </View>
  );
}
