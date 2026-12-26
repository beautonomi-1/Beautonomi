import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { View, Text, ScrollView, TouchableOpacity, TextInput, RefreshControl, Switch } from "react-native";
import { AppKeyboardAvoidingView as KeyboardAvoidingView } from "@/components/AppKeyboardAvoidingView";
import { useLocalSearchParams, useRouter, useFocusEffect } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { AppDateTimePicker } from "@/components/ui/AppDateTimePicker";
import { format as formatDateFns } from "date-fns";
import { useApi, useApiMutation } from "@/hooks/useApi";
import { ScreenContainer } from "@/components/ui/ScreenContainer";
import { ScreenHeader } from "@/components/ui/ScreenHeader";
import { ChipCombobox } from "@/components/ui/ChipCombobox";
import { Avatar } from "@/components/ui/Avatar";
import { VerifiedBadge } from "@/components/ui/VerifiedBadge";
import { BottomSheet } from "@/components/ui/BottomSheet";
import { LoadingState } from "@/components/ui/LoadingState";
import { ErrorState } from "@/components/ui/ErrorState";
import { formatCurrency, formatDate, formatTime } from "@/lib/format";
import { twStyle } from "@/lib/twStyle";
import { AddressAutocomplete, type ParsedAddress } from "@/components/ui/AddressAutocomplete";
import { useRestorableScreenOverlay } from "@/hooks/useRestorableScreenOverlay";
import { alertAfterSheetsHidden, navigateAfterSheetHidden } from "@/lib/after-modal-settled";
import { useConfigBundle } from "@/providers/ConfigBundleProvider";
import { shouldShowCancelledMembershipBadge } from "@beautonomi/utils";
import { ActionButton } from "@/components/ui/ActionButton";
import { useTranslation } from "@beautonomi/i18n";
import { DirectionalIcon } from "@/components/ui/DirectionalIcon";

interface ClientDefaultAddress {
  address_line1: string;
  city: string;
  state?: string | null;
  postal_code?: string | null;
  country?: string;
  latitude?: number | null;
  longitude?: number | null;
  /** Customer saved this via their app/profile; provider cannot overwrite. */
  customer_managed_home?: boolean;
}

interface ClientCustomer {
  id: string;
  full_name: string | null;
  email: string | null;
  phone: string | null;
  avatar_url: string | null;
  identity_verified?: boolean | null;
  date_of_birth?: string | null;
  email_notifications_enabled?: boolean | null;
  sms_notifications_enabled?: boolean | null;
  default_address?: ClientDefaultAddress | null;
  /** Platform-wide average from customer reviews */
  rating_average?: number | null;
  review_count?: number | null;
  /** Average rating given to this customer across all provider bookings */
  customer_booking_rating_avg?: number | null;
  customer_booking_rating_count?: number | null;
  /**
   * §Release-audit 2026-04 — true when this customer is a real
   * self-registered Beautonomi user (not a walk-in placeholder). Server
   * refuses name/email/phone/DOB edits for registered customers to keep
   * the customer's own /api/me/profile surface the source of truth.
   */
  is_registered?: boolean | null;
  is_limited_platform_link?: boolean | null;
}

interface HistoryItem {
  id: string;
  type: "appointment" | "sale" | "product_order" | "group" | "custom_offer";
  date: string;
  description: string;
  amount: number;
  total_paid?: number;
  team_member_name?: string | null;
  status?: string;
  payment_status?: string | null;
  booking_number?: string;
  scheduled_at?: string;
  is_group_booking?: boolean;
  group_booking_id?: string | null;
  booking_source?: string | null;
}

interface ClientDetail {
  id: string;
  customer_id: string;
  customer: ClientCustomer;
  notes: string | null;
  tags?: string[] | null;
  is_favorite?: boolean | null;
  total_bookings: number;
  total_spent: number;
  salon_membership?: {
    subscription_id: string;
    plan_id: string;
    plan_name: string | null;
    status: string;
    expires_at: string | null;
    cancelled_at: string | null;
    show_cancelled_badge?: boolean;
  } | null;
  history: HistoryItem[];
}

/** GET /api/provider/ratings — same aggregate as provider web Ratings tab. */
interface ProviderRatingStats {
  total_ratings?: number;
  average_rating?: number;
}

const STATUS_COLORS: Record<string, string> = {
  completed: "text-green-600",
  confirmed: "text-blue-600",
  booked: "text-amber-600",
  pending: "text-amber-600",
  started: "text-pink-600",
  in_progress: "text-pink-600",
  cancelled: "text-red-600",
  no_show: "text-red-600",
};

const STATUS_BG: Record<string, string> = {
  completed: "bg-green-50",
  confirmed: "bg-blue-50",
  booked: "bg-amber-50",
  pending: "bg-amber-50",
  started: "bg-pink-50",
  in_progress: "bg-pink-50",
  cancelled: "bg-red-50",
  no_show: "bg-red-50",
};

const HISTORY_STATUS_KEYS: Record<string, string> = {
  completed: "statusCompleted",
  confirmed: "statusConfirmed",
  booked: "statusBooked",
  pending: "statusPending",
  started: "statusStarted",
  in_progress: "statusInProgress",
  cancelled: "statusCancelled",
  no_show: "statusNoShow",
};

export default function ClientDetailScreen() {
  const { t } = useTranslation();
  const cd = useCallback(
    (key: string, opts?: Record<string, unknown>) =>
      t(`provider.mobile.screens.clientDetail.${key}`, opts) as string,
    [t],
  );
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const clientId = typeof id === "string" ? id : Array.isArray(id) ? id[0] : undefined;
  const { bundle } = useConfigBundle();
  const mapboxCountryIso =
    bundle?.meta?.active_market_country?.trim().length === 2
      ? bundle.meta.active_market_country.trim().toUpperCase()
      : "ZA";
  const defaultCountryName =
    bundle?.meta?.tenant_region?.name?.trim() || cd("defaultCountryName");

  const [notesEditing, setNotesEditing] = useState(false);
  const [notesDraft, setNotesDraft] = useState("");
  const [notesSaving, setNotesSaving] = useState(false);

  const [addressEditing, setAddressEditing] = useState(false);
  const [addressSearchValue, setAddressSearchValue] = useState("");
  const [homeParsed, setHomeParsed] = useState<ParsedAddress | null>(null);
  const [addressSaving, setAddressSaving] = useState(false);

  // §Provider-audit 2026-04 (client editing): matches the provider-web
  // `ClientFormData` dialog — full_name / email / phone / DOB / marketing
  // consent all already exist on the PATCH /api/provider/clients/[id]
  // endpoint, the mobile screen just never exposed them.
  const [detailsSheetOpen, setDetailsSheetOpen] = useState(false);
  const clientDetailOverlayId = `client-detail-overlay:${useId()}`;
  useRestorableScreenOverlay(
    clientDetailOverlayId,
    detailsSheetOpen,
    () => setDetailsSheetOpen(false),
    () => setDetailsSheetOpen(true),
  );
  const [detailsSaving, setDetailsSaving] = useState(false);
  const [formFullName, setFormFullName] = useState("");
  const [formEmail, setFormEmail] = useState("");
  const [formPhone, setFormPhone] = useState("");
  const [formDob, setFormDob] = useState<string>("");
  const [formEmailOptIn, setFormEmailOptIn] = useState(true);
  const [formSmsOptIn, setFormSmsOptIn] = useState(true);
  const [showDobPicker, setShowDobPicker] = useState(false);

  const [favoriteSaving, setFavoriteSaving] = useState(false);

  const {
    data: client,
    loading,
    error,
    refresh,
  } = useApi<ClientDetail>(`/api/provider/clients/${clientId}`, {
    enabled: !!clientId,
  });

  const ratingCustomerId = client?.customer_id ?? client?.customer?.id ?? "";
  const ratingsStatsUrl = ratingCustomerId
    ? `/api/provider/ratings?customer_id=${encodeURIComponent(ratingCustomerId)}`
    : "/api/provider/ratings?_noop=1";
  const {
    data: ratingStats,
    loading: ratingStatsLoading,
    refresh: refreshRatingStats,
  } = useApi<ProviderRatingStats>(ratingsStatsUrl, {
    enabled: Boolean(ratingCustomerId),
    staleTimeMs: 0,
  });
  const clientDetailFocusRef = useRef(true);

  const { execute: patchClient } = useApiMutation("patch");
  const { execute: deleteClient, loading: deletingClient } = useApiMutation("delete");
  const { execute: postWinBack, loading: sendingWinBack } = useApiMutation<{ sent?: boolean }>("post");

  useFocusEffect(
    useCallback(() => {
      if (clientDetailFocusRef.current) {
        clientDetailFocusRef.current = false;
        return;
      }
      if (!clientId) return;
      void refresh();
      if (ratingCustomerId) void refreshRatingStats();
    }, [clientId, ratingCustomerId, refresh, refreshRatingStats]),
  );

  useEffect(() => {
    clientDetailFocusRef.current = true;
  }, [clientId]);

  const resetAddressFormFromClient = useCallback(
    (c: ClientDetail) => {
      const da = c.customer?.default_address;
      if (da?.address_line1 && da.city) {
        setAddressSearchValue([da.address_line1, da.city].filter(Boolean).join(", "));
        setHomeParsed({
          full_address: [da.address_line1, da.city].join(", "),
          address_line1: da.address_line1,
          city: da.city,
          state: da.state || "",
          postal_code: da.postal_code || "",
          country: da.country || defaultCountryName,
          latitude: da.latitude != null ? Number(da.latitude) : 0,
          longitude: da.longitude != null ? Number(da.longitude) : 0,
        });
      } else {
        setAddressSearchValue("");
        setHomeParsed(null);
      }
    },
    [defaultCountryName],
  );

  useEffect(() => {
    if (client) resetAddressFormFromClient(client);
  }, [client, resetAddressFormFromClient]);

  useEffect(() => {
    if (client?.customer?.default_address?.customer_managed_home) {
      setAddressEditing(false);
    }
  }, [client?.customer?.default_address?.customer_managed_home, client?.id]);

  const handleSaveAddress = useCallback(async () => {
    if (!clientId) return;
    const p = homeParsed;
    if (!p?.address_line1?.trim() || !p?.city?.trim()) {
      alertAfterSheetsHidden(
        cd("addressTitle"),
        cd("addressPickRequired"),
      );
      return;
    }
    const iso =
      p.country && /^[A-Za-z]{2}$/.test(p.country.trim())
        ? p.country.trim().toUpperCase()
        : mapboxCountryIso;
    setAddressSaving(true);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const { error: err } = await patchClient(`/api/provider/clients/${clientId}`, {
      address: {
        line1: p.address_line1.trim(),
        line2: "",
        city: p.city.trim(),
        state: p.state?.trim() || undefined,
        postal_code: p.postal_code?.trim() || undefined,
        country: iso,
        latitude: p.latitude,
        longitude: p.longitude,
      },
    });
    setAddressSaving(false);
    if (err) {
      alertAfterSheetsHidden(cd("errorTitle"), err);
      return;
    }
    setAddressEditing(false);
    refresh();
  }, [clientId, homeParsed, mapboxCountryIso, patchClient, refresh, cd]);

  const onRefresh = useCallback(() => {
    void refresh();
    if (ratingCustomerId) void refreshRatingStats();
  }, [refresh, refreshRatingStats, ratingCustomerId]);

  const goBackToClients = useCallback(() => {
    navigateAfterSheetHidden(() => {
      router.replace("/(app)/(tabs)/clients" as never);
    });
  }, [router]);

  const handleTagsChange = useCallback(
    async (tags: string[]) => {
      if (!clientId) return;
      const { error: err } = await patchClient(`/api/provider/clients/${clientId}`, { tags });
      if (err) {
        alertAfterSheetsHidden(cd("errorTitle"), err);
        return;
      }
      refresh();
    },
    [clientId, patchClient, refresh, cd]
  );

  const openNotesEdit = useCallback(() => {
    setNotesDraft(client?.notes ?? "");
    setNotesEditing(true);
  }, [client?.notes]);

  const handleSaveNotes = useCallback(async () => {
    if (!clientId) return;
    setNotesSaving(true);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const { error: err } = await patchClient(`/api/provider/clients/${clientId}`, {
      notes: notesDraft.trim() || null,
    });
    setNotesSaving(false);
    if (err) {
      alertAfterSheetsHidden(cd("errorTitle"), err);
      return;
    }
    setNotesEditing(false);
    refresh();
  }, [clientId, notesDraft, patchClient, refresh, cd]);

  const openDetailsSheet = useCallback(() => {
    if (!client) return;
    setFormFullName(client.customer?.full_name ?? "");
    setFormEmail(client.customer?.email ?? "");
    setFormPhone(client.customer?.phone ?? "");
    setFormDob(client.customer?.date_of_birth ?? "");
    // Fall back to `true` when the flag is null so the toggle shows the
    // platform default (opted-in) instead of an ambiguous off state.
    setFormEmailOptIn(client.customer?.email_notifications_enabled !== false);
    setFormSmsOptIn(client.customer?.sms_notifications_enabled !== false);
    setShowDobPicker(false);
    setDetailsSheetOpen(true);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
  }, [client]);

  const handleSaveDetails = useCallback(async () => {
    if (!clientId) return;
    const trimmedName = formFullName.trim();
    if (!trimmedName) {
      alertAfterSheetsHidden(cd("nameRequiredTitle"), cd("nameRequiredBody"));
      return;
    }
    const trimmedEmail = formEmail.trim();
    if (trimmedEmail && !/^\S+@\S+\.\S+$/.test(trimmedEmail)) {
      alertAfterSheetsHidden(cd("invalidEmailTitle"), cd("invalidEmailBody"));
      return;
    }
    setDetailsSaving(true);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const { error: err } = await patchClient(`/api/provider/clients/${clientId}`, {
      full_name: trimmedName,
      email: trimmedEmail || null,
      phone: formPhone.trim() || null,
      date_of_birth: formDob || null,
      email_opt_in: formEmailOptIn,
      sms_opt_in: formSmsOptIn,
    });
    setDetailsSaving(false);
    if (err) {
      alertAfterSheetsHidden(cd("errorTitle"), err);
      return;
    }
    setDetailsSheetOpen(false);
    refresh();
  }, [
    clientId,
    formFullName,
    formEmail,
    formPhone,
    formDob,
    formEmailOptIn,
    formSmsOptIn,
    patchClient,
    refresh,
    cd,
  ]);

  const handleToggleFavorite = useCallback(async () => {
    if (!clientId || !client) return;
    const nextFavorite = !(client.is_favorite ?? false);
    setFavoriteSaving(true);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    const { error: err } = await patchClient(`/api/provider/clients/${clientId}`, {
      is_favorite: nextFavorite,
    });
    setFavoriteSaving(false);
    if (err) {
      alertAfterSheetsHidden(cd("errorTitle"), err);
      return;
    }
    refresh();
  }, [clientId, client, patchClient, refresh, cd]);

  const membershipSubscriptionId = client?.salon_membership?.subscription_id ?? null;
  const handleDeleteClient = useCallback(() => {
    if (!clientId) return;
    alertAfterSheetsHidden(
      cd("removeClientTitle"),
      cd("removeClientBody"),
      [
        { text: cd("cancel"), style: "cancel" },
        {
          text: cd("remove"),
          style: "destructive",
          onPress: async () => {
            const { error: err } = await deleteClient(`/api/provider/clients/${clientId}`);
            if (err) {
              alertAfterSheetsHidden(cd("couldNotRemoveClient"), err);
              return;
            }
            Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
            goBackToClients();
          },
        },
      ],
    );
  }, [clientId, deleteClient, goBackToClients, cd]);

  const sendMembershipWinBack = useCallback(async () => {
    if (!membershipSubscriptionId) return;
    alertAfterSheetsHidden(
      cd("sendMembershipOfferTitle"),
      cd("sendMembershipOfferBody"),
      [
        { text: cd("cancel"), style: "cancel" },
        {
          text: cd("send"),
          onPress: async () => {
            const { error: err } = await postWinBack(
              `/api/provider/membership-subscriptions/${membershipSubscriptionId}/win-back`,
              {},
            );
            if (err) alertAfterSheetsHidden(cd("couldNotSend"), err);
            else alertAfterSheetsHidden(cd("sentTitle"), cd("membershipReminderSent"));
          },
        },
      ],
    );
  }, [membershipSubscriptionId, postWinBack, cd]);

  const dobLabel = useMemo(() => {
    if (!formDob) return "";
    const d = new Date(formDob);
    if (Number.isNaN(d.getTime())) return formDob;
    return formatDateFns(d, "d MMM yyyy");
  }, [formDob]);

  if (loading && !client) {
    return (
      <ScreenContainer scrollable={false}>
        <ScreenHeader title={cd("title")} showBack onBack={goBackToClients} />
        <View style={twStyle("flex-1 items-center justify-center py-12")}>
          <LoadingState />
        </View>
      </ScreenContainer>
    );
  }

  if (error && !client) {
    return (
      <ScreenContainer scrollable={false}>
        <ScreenHeader title={cd("title")} showBack onBack={goBackToClients} />
        <View style={twStyle("flex-1 justify-center px-4")}>
          <ErrorState message={error} onRetry={refresh} />
        </View>
      </ScreenContainer>
    );
  }

  if (!client) {
    return (
      <ScreenContainer scrollable={false}>
        <ScreenHeader title={cd("title")} showBack onBack={goBackToClients} />
        <View style={twStyle("flex-1 items-center justify-center px-4")}>
          <Text style={twStyle("text-base text-gray-500")}>{cd("notFound")}</Text>
        </View>
      </ScreenContainer>
    );
  }

  const customer = client.customer ?? ({} as ClientCustomer);
  const name = customer.full_name ?? cd("title");
  const history = client.history ?? [];
  const clientTags = client.tags ?? [];
  const providerBookingAvg =
    ratingStats &&
    typeof ratingStats.total_ratings === "number" &&
    ratingStats.total_ratings > 0 &&
    typeof ratingStats.average_rating === "number"
      ? ratingStats.average_rating.toFixed(1)
      : null;
  const homeAddressLocked = Boolean(customer.default_address?.customer_managed_home);
  const isFavorite = Boolean(client.is_favorite);
  const dob = customer.date_of_birth;
  const emailOptIn = customer.email_notifications_enabled !== false;
  const smsOptIn = customer.sms_notifications_enabled !== false;
  // §Release-audit 2026-04: server rejects identity edits for registered
  // customers — hide the Edit button so the provider never sees a 403.
  const identityEditable = customer.is_registered === false;
  const limitedPlatformLink = Boolean(customer.is_limited_platform_link);
  const membership = client.salon_membership ?? null;
  const showCancelledMembershipBadge =
    membership &&
    (membership.status === "cancelled" || membership.cancelled_at) &&
    (membership.show_cancelled_badge ??
      shouldShowCancelledMembershipBadge({
        status: membership.status,
        cancelled_at: membership.cancelled_at,
      }));

  return (
    <ScreenContainer scrollable={false} keyboardAvoiding={false}>
      <ScreenHeader title={cd("title")} showBack onBack={goBackToClients} />

      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior="padding"
        keyboardVerticalOffset={0}
      >
        <ScrollView
          style={twStyle("flex-1")}
          contentContainerStyle={{ paddingBottom: 40 }}
          refreshControl={
            <RefreshControl refreshing={loading} onRefresh={onRefresh} tintColor="#1a1f3c" />
          }
          keyboardShouldPersistTaps="handled"
        >
          {/* ── Client info card ── */}
          <View style={twStyle("mb-4 rounded-2xl border border-gray-100 bg-white p-4")}>
            <View style={twStyle("flex-row items-center")}>
              <Avatar name={name} imageUrl={customer.avatar_url ?? undefined} size="lg" />
              <View style={twStyle("ms-4 flex-1")}>
                <View style={twStyle("flex-row items-center flex-wrap")}>
                  <Text style={twStyle("text-lg font-bold text-gray-900")}>{name}</Text>
                  {customer.identity_verified ? (
                    <VerifiedBadge verified size="md" style={{ marginStart: 8 }} />
                  ) : null}
                </View>
                {customer.phone ? (
                  <Text style={twStyle("text-sm text-gray-500 mt-0.5")}>{customer.phone}</Text>
                ) : null}
                {customer.email ? (
                  <Text style={twStyle("text-sm text-gray-500")}>{customer.email}</Text>
                ) : null}
              </View>
              <View style={twStyle("items-end gap-2")}>
                <TouchableOpacity
                  onPress={handleToggleFavorite}
                  disabled={favoriteSaving}
                  style={twStyle(
                    `h-9 w-9 items-center justify-center rounded-full ${
                      isFavorite ? "bg-amber-50" : "bg-gray-100"
                    }`,
                  )}
                  accessibilityLabel={isFavorite ? cd("removeFromFavoritesA11y") : cd("markAsFavoriteA11y")}
                  accessibilityRole="button"
                >
                  <Ionicons
                    name={isFavorite ? "star" : "star-outline"}
                    size={18}
                    color={isFavorite ? "#f59e0b" : "#6b7280"}
                  />
                </TouchableOpacity>
                {identityEditable ? (
                  <TouchableOpacity
                    onPress={openDetailsSheet}
                    style={twStyle("flex-row items-center rounded-lg bg-gray-900 px-3 py-1.5")}
                    accessibilityLabel={cd("editDetailsA11y")}
                    accessibilityRole="button"
                  >
                    <Ionicons name="pencil-outline" size={13} color="#ffffff" />
                    <Text style={twStyle("ms-1 text-xs font-semibold text-white")}>{cd("edit")}</Text>
                  </TouchableOpacity>
                ) : (
                  <View
                    style={twStyle("flex-row items-center rounded-lg bg-gray-100 px-3 py-1.5")}
                    accessibilityLabel={cd("customerManagedA11y")}
                  >
                    <Ionicons name="lock-closed-outline" size={13} color="#6b7280" />
                    <Text style={twStyle("ms-1 text-xs font-medium text-gray-600")}>
                      {cd("customerManaged")}
                    </Text>
                  </View>
                )}
              </View>
            </View>

            <View style={twStyle("mt-4 border-t border-gray-100 pt-4")}>
              <TouchableOpacity
                onPress={handleDeleteClient}
                disabled={deletingClient}
                style={twStyle("flex-row items-center justify-center rounded-xl border border-red-200 bg-red-50 px-4 py-3")}
                accessibilityRole="button"
                accessibilityLabel={cd("removeFromListA11y")}
              >
                <Ionicons name="trash-outline" size={16} color="#b91c1c" />
                <Text style={twStyle("ms-2 text-sm font-semibold text-red-700")}>
                  {deletingClient ? cd("removing") : cd("removeFromClientList")}
                </Text>
              </TouchableOpacity>
            </View>

            {limitedPlatformLink ? (
              <View style={twStyle("mt-3 rounded-xl border border-blue-200 bg-blue-50 px-3 py-3")}>
                <View style={twStyle("flex-row items-start")}>
                  <Ionicons name="shield-checkmark-outline" size={16} color="#1d4ed8" />
                  <Text style={twStyle("ms-2 flex-1 text-xs leading-5 text-blue-800")}>
                    {cd("limitedPlatformLink")}
                  </Text>
                </View>
              </View>
            ) : null}

            {/* Quick-glance meta (birthday + opt-ins) so providers can see the
                full client record without opening the edit sheet. */}
            {(dob || !emailOptIn || !smsOptIn) ? (
              <View style={twStyle("mt-3 flex-row flex-wrap gap-2")}>
                {dob ? (
                  <View style={twStyle("flex-row items-center rounded-full bg-gray-100 px-2.5 py-1")}>
                    <Ionicons name="gift-outline" size={12} color="#6b7280" />
                    <Text style={twStyle("ms-1 text-xs text-gray-600")}>
                      {(() => {
                        const d = new Date(dob);
                        return Number.isNaN(d.getTime())
                          ? dob
                          : formatDateFns(d, "d MMM yyyy");
                      })()}
                    </Text>
                  </View>
                ) : null}
                {!emailOptIn ? (
                  <View style={twStyle("flex-row items-center rounded-full bg-red-50 px-2.5 py-1")}>
                    <Ionicons name="mail-unread-outline" size={12} color="#dc2626" />
                    <Text style={twStyle("ms-1 text-xs text-red-600")}>{cd("emailOff")}</Text>
                  </View>
                ) : null}
                {!smsOptIn ? (
                  <View style={twStyle("flex-row items-center rounded-full bg-red-50 px-2.5 py-1")}>
                    <Ionicons name="chatbubble-ellipses-outline" size={12} color="#dc2626" />
                    <Text style={twStyle("ms-1 text-xs text-red-600")}>{cd("smsOff")}</Text>
                  </View>
                ) : null}
              </View>
            ) : null}

            {/* Stats row */}
            <View style={twStyle("mt-3 flex-row rounded-xl bg-gray-50 px-3 py-3")}>
              <View style={{ flex: 1 }}>
                <Text style={twStyle("text-xs text-gray-400")}>{cd("visits")}</Text>
                <Text style={twStyle("text-base font-bold text-gray-900")}>
                  {client.total_bookings}
                </Text>
              </View>
              <View style={twStyle("h-10 w-px bg-gray-200")} />
              <View style={{ flex: 1, paddingStart: 12 }}>
                <Text style={twStyle("text-xs text-gray-400")}>{cd("totalSpent")}</Text>
                <Text style={twStyle("text-base font-bold text-gray-900")} numberOfLines={1} adjustsFontSizeToFit>
                  {formatCurrency(client.total_spent)}
                </Text>
              </View>
              <View style={twStyle("h-10 w-px bg-gray-200")} />
              <View style={{ flex: 1, paddingStart: 12 }}>
                <Text style={twStyle("text-xs text-gray-400")}>{cd("rating")}</Text>
                {ratingStatsLoading ? (
                  <Text style={twStyle("text-base font-bold text-gray-400")}>…</Text>
                ) : providerBookingAvg != null ? (
                  <View style={twStyle("flex-row items-center gap-0.5")}>
                    <Ionicons name="star" size={13} color="#f59e0b" />
                    <Text style={twStyle("text-base font-bold text-gray-900")}>{providerBookingAvg}</Text>
                  </View>
                ) : customer.customer_booking_rating_avg != null ? (
                  <View style={twStyle("flex-row items-center gap-0.5")}>
                    <Ionicons name="star" size={13} color="#f59e0b" />
                    <Text style={twStyle("text-base font-bold text-gray-900")}>
                      {Number(customer.customer_booking_rating_avg).toFixed(1)}
                    </Text>
                  </View>
                ) : customer.rating_average != null ? (
                  <View style={twStyle("flex-row items-center gap-0.5")}>
                    <Ionicons name="star-outline" size={13} color="#9ca3af" />
                    <Text style={twStyle("text-base font-bold text-gray-500")}>
                      {Number(customer.rating_average).toFixed(1)}
                    </Text>
                  </View>
                ) : (
                  <Text style={twStyle("text-base font-bold text-gray-400")}>—</Text>
                )}
                <Text style={twStyle("text-[10px] text-gray-400 mt-0.5")} numberOfLines={1}>
                  {providerBookingAvg != null ? cd("yourRatings") : cd("platformAvg")}
                </Text>
              </View>
            </View>

            {membership ? (
              <View style={twStyle("mt-3 rounded-xl border border-gray-100 bg-gray-50 px-3 py-3")}>
                <Text style={twStyle("text-xs font-semibold uppercase tracking-wide text-gray-500")}>
                  {cd("membership")}
                </Text>
                <Text style={twStyle("mt-1 text-sm font-semibold text-gray-900")}>
                  {membership.plan_name ?? cd("planFallback")}
                </Text>
                <Text style={twStyle("text-xs text-gray-600")}>
                  {cd("membershipStatus", {
                    status: HISTORY_STATUS_KEYS[membership.status]
                      ? cd(HISTORY_STATUS_KEYS[membership.status])
                      : membership.status.replace(/_/g, " "),
                  })}
                  {membership.expires_at
                    ? cd("membershipEnds", { date: formatDate(membership.expires_at) })
                    : ""}
                </Text>
                {showCancelledMembershipBadge ? (
                  <ActionButton
                    label={sendingWinBack ? cd("sending") : cd("sendMembershipOffer")}
                    onPress={() => void sendMembershipWinBack()}
                    loading={sendingWinBack}
                    fullWidth
                    style={{ marginTop: 10 }}
                  />
                ) : null}
              </View>
            ) : null}

            {/* §Provider-audit 2026-04: quick-book entry point from the client
                profile — saves several taps vs. going back to the clients tab
                then hitting the row action. */}
            <TouchableOpacity
              onPress={() => {
                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                const customerId = client.customer_id || client.customer?.id;
                if (!customerId) return;
                navigateAfterSheetHidden(() => {
                  router.push(
                    `/(app)/(tabs)/bookings/new?clientId=${customerId}` as never,
                  );
                });
              }}
              style={twStyle(
                "mt-3 flex-row items-center justify-center rounded-xl bg-indigo-600 py-3",
              )}
              accessibilityLabel={cd("bookAppointmentA11y")}
              accessibilityRole="button"
            >
              <Ionicons name="calendar-outline" size={18} color="#fff" />
              <Text style={twStyle("ms-2 text-sm font-semibold text-white")}>
                {cd("bookAppointment")}
              </Text>
            </TouchableOpacity>

            {/* Tags */}
            <View style={twStyle("mt-3 border-t border-gray-100 pt-3")}>
              <Text style={twStyle("mb-1.5 text-xs font-semibold uppercase tracking-wide text-gray-400")}>
                {cd("tags")}
              </Text>
              <ChipCombobox
                value={clientTags}
                onChange={handleTagsChange}
                staticSuggestions={[
                  { value: "VIP", label: cd("tagVip") },
                  { value: "Regular", label: cd("tagRegular") },
                  { value: "New", label: cd("tagNew") },
                  { value: "At risk", label: cd("tagAtRisk") },
                  { value: "Loyal", label: cd("tagLoyal") },
                ]}
                placeholder={cd("tagsPlaceholder")}
                accessibilityLabel={cd("tagsA11y")}
              />
            </View>

            {/* Notes */}
            <View style={twStyle("mt-3 border-t border-gray-100 pt-3")}>
              <View style={twStyle("flex-row items-center justify-between mb-1.5")}>
                <Text style={twStyle("text-xs font-semibold uppercase tracking-wide text-gray-400")}>
                  {cd("privateNotes")}
                </Text>
                {!notesEditing ? (
                  <TouchableOpacity
                    onPress={openNotesEdit}
                    style={twStyle("flex-row items-center rounded-lg bg-gray-100 px-2.5 py-1")}
                    accessibilityLabel={cd("editNotesA11y")}
                    accessibilityRole="button"
                  >
                    <Ionicons name="pencil-outline" size={13} color="#6b7280" />
                    <Text style={twStyle("ms-1 text-xs font-medium text-gray-600")}>{cd("edit")}</Text>
                  </TouchableOpacity>
                ) : null}
              </View>

              {notesEditing ? (
                <View>
                  <TextInput
                    value={notesDraft}
                    onChangeText={setNotesDraft}
                    placeholder={cd("notesPlaceholder")}
                    placeholderTextColor="#9ca3af"
                    multiline
                    numberOfLines={4}
                    style={{
                      borderWidth: 1.5,
                      borderColor: "#6366f1",
                      borderRadius: 12,
                      padding: 12,
                      fontSize: 14,
                      color: "#111827",
                      backgroundColor: "#fafafa",
                      minHeight: 96,
                      textAlignVertical: "top",
                    }}
                    accessibilityLabel={cd("notesA11y")}
                  />
                  <View style={twStyle("mt-2 flex-row gap-2")}>
                    <TouchableOpacity
                      onPress={() => setNotesEditing(false)}
                      style={[
                        twStyle("flex-1 items-center justify-center rounded-xl border border-gray-200 py-3"),
                      ]}
                      accessibilityLabel={cd("cancelNotesA11y")}
                    >
                      <Text style={twStyle("text-sm font-medium text-gray-600")}>{cd("cancel")}</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      onPress={handleSaveNotes}
                      disabled={notesSaving}
                      style={[
                        twStyle("flex-1 items-center justify-center rounded-xl bg-gray-900 py-3"),
                        notesSaving ? { opacity: 0.6 } : undefined,
                      ]}
                      accessibilityLabel={cd("saveNotesA11y")}
                    >
                      <Text style={twStyle("text-sm font-semibold text-white")}>
                        {notesSaving ? cd("saving") : cd("save")}
                      </Text>
                    </TouchableOpacity>
                  </View>
                </View>
              ) : client.notes ? (
                <TouchableOpacity onPress={openNotesEdit} activeOpacity={0.7}>
                  <Text style={twStyle("text-sm text-gray-600 leading-relaxed")}>
                    {client.notes}
                  </Text>
                </TouchableOpacity>
              ) : (
                <TouchableOpacity
                  onPress={openNotesEdit}
                  style={twStyle(
                    "flex-row items-center rounded-xl border border-dashed border-gray-200 px-3 py-3"
                  )}
                  accessibilityLabel={cd("addNotesA11y")}
                  accessibilityRole="button"
                >
                  <Ionicons name="document-text-outline" size={16} color="#9ca3af" />
                  <Text style={twStyle("ms-2 text-sm text-gray-400")}>
                    {cd("tapToAddNotes")}
                  </Text>
                </TouchableOpacity>
              )}
            </View>

            {/* Home address — Mapbox + saved coords for house-call distance */}
            <View style={twStyle("mt-3 border-t border-gray-100 pt-3")}>
              <View style={twStyle("flex-row items-center justify-between mb-1.5")}>
                <Text style={twStyle("text-xs font-semibold uppercase tracking-wide text-gray-400")}>
                  {cd("homeAddress")}
                </Text>
                {!addressEditing && !homeAddressLocked ? (
                  <TouchableOpacity
                    onPress={() => {
                      resetAddressFormFromClient(client);
                      setAddressEditing(true);
                    }}
                    style={twStyle("flex-row items-center rounded-lg bg-gray-100 px-2.5 py-1")}
                    accessibilityLabel={cd("editHomeAddressA11y")}
                    accessibilityRole="button"
                  >
                    <Ionicons name="pencil-outline" size={13} color="#6b7280" />
                    <Text style={twStyle("ms-1 text-xs font-medium text-gray-600")}>{cd("edit")}</Text>
                  </TouchableOpacity>
                ) : null}
              </View>

              {addressEditing ? (
                <View>
                  <AddressAutocomplete
                    value={addressSearchValue}
                    countryCode={mapboxCountryIso}
                    defaultCountryName={defaultCountryName}
                    label={cd("searchAddress")}
                    placeholder={cd("searchAddressPlaceholder")}
                    onSelect={(p) => {
                      setHomeParsed(p);
                      setAddressSearchValue(p.full_address);
                    }}
                  />
                  <View style={twStyle("mt-2 flex-row gap-2")}>
                    <TouchableOpacity
                      onPress={() => {
                        setAddressEditing(false);
                        resetAddressFormFromClient(client);
                      }}
                      style={twStyle(
                        "flex-1 items-center justify-center rounded-xl border border-gray-200 py-3",
                      )}
                    >
                      <Text style={twStyle("text-sm font-medium text-gray-600")}>{cd("cancel")}</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      onPress={handleSaveAddress}
                      disabled={addressSaving}
                      style={[
                        twStyle("flex-1 items-center justify-center rounded-xl bg-gray-900 py-3"),
                        addressSaving ? { opacity: 0.6 } : undefined,
                      ]}
                    >
                      <Text style={twStyle("text-sm font-semibold text-white")}>
                        {addressSaving ? cd("saving") : cd("saveAddress")}
                      </Text>
                    </TouchableOpacity>
                  </View>
                </View>
              ) : customer.default_address?.address_line1 ? (
                <View>
                  <Text style={twStyle("text-sm text-gray-600 leading-relaxed")}>
                    {[customer.default_address.address_line1, customer.default_address.city]
                      .filter(Boolean)
                      .join(", ")}
                  </Text>
                  {homeAddressLocked ? (
                    <Text style={twStyle("mt-2 text-xs text-gray-500 leading-relaxed")}>
                      {cd("homeAddressCustomerLocked")}
                    </Text>
                  ) : null}
                </View>
              ) : homeAddressLocked ? null : (
                <TouchableOpacity
                  onPress={() => {
                    resetAddressFormFromClient(client);
                    setAddressEditing(true);
                  }}
                  style={twStyle(
                    "flex-row items-center rounded-xl border border-dashed border-gray-200 px-3 py-3",
                  )}
                  accessibilityLabel={cd("setHomeAddressA11y")}
                  accessibilityRole="button"
                >
                  <Ionicons name="location-outline" size={16} color="#9ca3af" />
                  <Text style={twStyle("ms-2 text-sm text-gray-400")}>
                    {cd("tapToSetHomeAddress")}
                  </Text>
                </TouchableOpacity>
              )}
            </View>
          </View>

          {/* ── Client history — bookings, group sessions, custom offers, product orders, sales ── */}
          <View style={twStyle("rounded-2xl border border-gray-100 bg-white overflow-hidden")}>
            <View style={twStyle("border-b border-gray-100 px-4 py-3")}>
              <Text style={twStyle("text-sm font-semibold text-gray-900")}>{cd("history")}</Text>
              <Text style={twStyle("text-xs text-gray-500 mt-0.5")}>
                {cd("historyCount", { count: history.length })}
              </Text>
            </View>
            {history.length === 0 ? (
              <View style={twStyle("items-center justify-center py-12 px-4")}>
                <Ionicons name="calendar-outline" size={40} color="#d1d5db" />
                <Text style={twStyle("mt-3 text-sm font-medium text-gray-400")}>{cd("noHistory")}</Text>
              </View>
            ) : (
              history.map((item) => {
                const isAppointment = item.type === "appointment";
                const isGroup = item.type === "group";
                const isCustomOffer = item.type === "custom_offer";
                const isProductOrder = item.type === "product_order";
                const isSale = item.type === "sale";
                const isNavigable = isAppointment || isGroup || isCustomOffer;

                const statusColor = item.status
                  ? STATUS_COLORS[item.status] ?? "text-gray-600"
                  : "text-gray-600";
                const statusBg = item.status
                  ? STATUS_BG[item.status] ?? "bg-gray-50"
                  : "bg-gray-50";

                const iconName = isGroup
                  ? "people"
                  : isCustomOffer
                    ? "sparkles"
                    : isProductOrder
                      ? "bag"
                      : isSale
                        ? "receipt"
                        : "calendar";
                const iconBg = isGroup
                  ? "bg-pink-50"
                  : isCustomOffer
                    ? "bg-violet-50"
                    : isProductOrder
                      ? "bg-amber-50"
                      : isSale
                        ? "bg-emerald-50"
                        : "bg-indigo-50";
                const iconColor = isGroup
                  ? "#ec4899"
                  : isCustomOffer
                    ? "#7c3aed"
                    : isProductOrder
                      ? "#f59e0b"
                      : isSale
                        ? "#10b981"
                        : "#6366f1";

                const typeLabel = isGroup
                  ? cd("typeGroup")
                  : isCustomOffer
                    ? cd("typeCustom")
                    : isProductOrder
                      ? cd("typeProducts")
                      : isSale
                        ? cd("typeWalkIn")
                        : null;

                return (
                  <TouchableOpacity
                    key={`${item.type}-${item.id}`}
                    onPress={() => {
                      if (isGroup || isCustomOffer || isAppointment) {
                        navigateAfterSheetHidden(() => {
                          router.push(`/(app)/(tabs)/bookings/${item.id}` as never);
                        });
                      }
                    }}
                    disabled={!isNavigable}
                    activeOpacity={isNavigable ? 0.7 : 1}
                    style={twStyle(
                      "flex-row items-center border-b border-gray-50 px-4 py-3 last:border-b-0"
                    )}
                  >
                    <View
                      style={twStyle(
                        `me-3 h-10 w-10 items-center justify-center rounded-xl ${iconBg}`
                      )}
                    >
                      <Ionicons name={iconName as any} size={19} color={iconColor} />
                    </View>
                    <View style={twStyle("flex-1 min-w-0")}>
                      <View style={twStyle("flex-row items-center gap-1.5 flex-wrap")}>
                        <Text
                          style={twStyle("text-sm font-medium text-gray-900")}
                          numberOfLines={1}
                        >
                          {item.description}
                        </Text>
                        {typeLabel ? (
                          <View style={twStyle(`rounded-full px-1.5 py-0.5 ${iconBg}`)}>
                            <Text style={[twStyle("text-[10px] font-semibold"), { color: iconColor }]}>
                              {typeLabel}
                            </Text>
                          </View>
                        ) : null}
                      </View>
                      <View style={twStyle("mt-0.5 flex-row flex-wrap items-center gap-x-2")}>
                        <Text style={twStyle("text-xs text-gray-500")}>
                          {formatDate(item.scheduled_at ?? item.date, "MMM d, yyyy")}
                          {item.scheduled_at ? ` · ${formatTime(item.scheduled_at)}` : ""}
                        </Text>
                        {item.status ? (
                          <View style={twStyle(`rounded-full px-2 py-0.5 ${statusBg}`)}>
                            <Text style={twStyle(`text-xs font-medium capitalize ${statusColor}`)}>
                              {HISTORY_STATUS_KEYS[item.status]
                                ? cd(HISTORY_STATUS_KEYS[item.status])
                                : item.status.replace(/_/g, " ")}
                            </Text>
                          </View>
                        ) : null}
                        {item.team_member_name ? (
                          <Text style={twStyle("text-xs text-gray-400")}>
                            {cd("withStaff", { name: item.team_member_name })}
                          </Text>
                        ) : null}
                      </View>
                    </View>
                    <View style={twStyle("items-end ms-2")}>
                      <Text style={twStyle("text-sm font-semibold text-gray-900")}>
                        {formatCurrency(item.amount)}
                      </Text>
                      {isNavigable ? (
                        <DirectionalIcon name="chevron-forward" size={14} color="#d1d5db" style={{ marginTop: 4 }} />
                      ) : (
                        <Text style={twStyle("text-xs text-gray-400 mt-1")}>
                          {isSale ? cd("typeWalkIn") : cd("orderLabel")}
                        </Text>
                      )}
                    </View>
                  </TouchableOpacity>
                );
              })
            )}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>

      {/* Edit client details — full_name / email / phone / DOB / opt-ins.
          The PATCH endpoint already writes these to the `users` row so we
          stay in parity with provider-web's ClientFormData dialog. */}
      <BottomSheet
        visible={detailsSheetOpen}
        onClose={() => {
          setDetailsSheetOpen(false);
          setShowDobPicker(false);
        }}
        title={cd("editDetailsTitle")}
        subtitle={cd("editDetailsSubtitle")}
        snapHeight="full"
      >
        <View style={twStyle("gap-4")}>
          <View>
            <Text style={twStyle("mb-1.5 text-xs font-semibold uppercase tracking-wide text-gray-500")}>
              {cd("fullName")}
            </Text>
            <TextInput
              value={formFullName}
              onChangeText={setFormFullName}
              placeholder={cd("fullNamePlaceholder")}
              placeholderTextColor="#9ca3af"
              autoCapitalize="words"
              style={{
                borderWidth: 1.5,
                borderColor: "#e5e7eb",
                borderRadius: 12,
                paddingHorizontal: 14,
                paddingVertical: 12,
                fontSize: 15,
                color: "#111827",
                backgroundColor: "#fafafa",
              }}
              accessibilityLabel={cd("fullNameA11y")}
            />
          </View>

          <View>
            <Text style={twStyle("mb-1.5 text-xs font-semibold uppercase tracking-wide text-gray-500")}>
              {cd("email")}
            </Text>
            <TextInput
              value={formEmail}
              onChangeText={setFormEmail}
              placeholder={cd("emailPlaceholder")}
              placeholderTextColor="#9ca3af"
              keyboardType="email-address"
              autoCapitalize="none"
              autoCorrect={false}
              style={{
                borderWidth: 1.5,
                borderColor: "#e5e7eb",
                borderRadius: 12,
                paddingHorizontal: 14,
                paddingVertical: 12,
                fontSize: 15,
                color: "#111827",
                backgroundColor: "#fafafa",
              }}
              accessibilityLabel={cd("emailA11y")}
            />
          </View>

          <View>
            <Text style={twStyle("mb-1.5 text-xs font-semibold uppercase tracking-wide text-gray-500")}>
              {cd("phone")}
            </Text>
            <TextInput
              value={formPhone}
              onChangeText={setFormPhone}
              placeholder={cd("phonePlaceholder")}
              placeholderTextColor="#9ca3af"
              keyboardType="phone-pad"
              style={{
                borderWidth: 1.5,
                borderColor: "#e5e7eb",
                borderRadius: 12,
                paddingHorizontal: 14,
                paddingVertical: 12,
                fontSize: 15,
                color: "#111827",
                backgroundColor: "#fafafa",
              }}
              accessibilityLabel={cd("phoneA11y")}
            />
          </View>

          <View>
            <Text style={twStyle("mb-1.5 text-xs font-semibold uppercase tracking-wide text-gray-500")}>
              {cd("dateOfBirth")}
            </Text>
            <View style={twStyle("flex-row items-center gap-2")}>
              <TouchableOpacity
                onPress={() => setShowDobPicker((v) => !v)}
                style={[
                  twStyle("flex-1 flex-row items-center rounded-xl border border-gray-200 px-3.5 py-3"),
                  { backgroundColor: "#fafafa" },
                ]}
                accessibilityLabel={cd("pickDobA11y")}
                accessibilityRole="button"
              >
                <Ionicons name="calendar-outline" size={16} color="#6b7280" />
                <Text
                  style={twStyle(
                    `ms-2 text-sm ${formDob ? "text-gray-900" : "text-gray-400"}`,
                  )}
                >
                  {dobLabel || cd("selectBirthday")}
                </Text>
              </TouchableOpacity>
              {formDob ? (
                <TouchableOpacity
                  onPress={() => {
                    setFormDob("");
                    setShowDobPicker(false);
                  }}
                  style={twStyle("rounded-xl border border-gray-200 px-3 py-3")}
                  accessibilityLabel={cd("clearDobA11y")}
                >
                  <Ionicons name="close" size={16} color="#6b7280" />
                </TouchableOpacity>
              ) : null}
            </View>
            {showDobPicker ? (
              <View style={{ marginTop: 8 }}>
                <AppDateTimePicker
                  value={formDob ? new Date(formDob) : new Date(2000, 0, 1)}
                  mode="date"
                  onClose={() => setShowDobPicker(false)}
                  maximumDate={new Date()}
                  onChange={(_: any, d?: Date) => {
                    if (d) setFormDob(formatDateFns(d, "yyyy-MM-dd"));
                  }}
                />
              </View>
            ) : null}
          </View>

          <View style={twStyle("rounded-xl border border-gray-100 bg-gray-50 p-3")}>
            <Text style={twStyle("mb-2 text-xs font-semibold uppercase tracking-wide text-gray-500")}>
              {cd("communicationPreferences")}
            </Text>
            <View style={twStyle("flex-row items-center justify-between py-1.5")}>
              <View style={twStyle("flex-1 pe-3")}>
                <Text style={twStyle("text-sm font-medium text-gray-900")}>{cd("emailMarketing")}</Text>
                <Text style={twStyle("text-xs text-gray-500 mt-0.5")}>
                  {cd("emailMarketingHint")}
                </Text>
              </View>
              <Switch
                value={formEmailOptIn}
                onValueChange={(v) => {
                  Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                  setFormEmailOptIn(v);
                }}
                trackColor={{ false: "#e5e7eb", true: "#1f2937" }}
                thumbColor="#ffffff"
                accessibilityLabel={cd("emailMarketingA11y")}
              />
            </View>
            <View style={twStyle("flex-row items-center justify-between py-1.5")}>
              <View style={twStyle("flex-1 pe-3")}>
                <Text style={twStyle("text-sm font-medium text-gray-900")}>{cd("smsMessages")}</Text>
                <Text style={twStyle("text-xs text-gray-500 mt-0.5")}>
                  {cd("smsMessagesHint")}
                </Text>
              </View>
              <Switch
                value={formSmsOptIn}
                onValueChange={(v) => {
                  Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                  setFormSmsOptIn(v);
                }}
                trackColor={{ false: "#e5e7eb", true: "#1f2937" }}
                thumbColor="#ffffff"
                accessibilityLabel={cd("smsMessagesA11y")}
              />
            </View>
          </View>

          <View style={twStyle("mt-2 flex-row gap-2")}>
            <TouchableOpacity
              onPress={() => {
                setDetailsSheetOpen(false);
                setShowDobPicker(false);
              }}
              style={twStyle(
                "flex-1 items-center justify-center rounded-xl border border-gray-200 py-3",
              )}
              accessibilityLabel={cd("cancelEditA11y")}
            >
              <Text style={twStyle("text-sm font-medium text-gray-600")}>{cd("cancel")}</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={handleSaveDetails}
              disabled={detailsSaving}
              style={[
                twStyle("flex-1 items-center justify-center rounded-xl bg-gray-900 py-3"),
                detailsSaving ? { opacity: 0.6 } : undefined,
              ]}
              accessibilityLabel={cd("saveDetailsA11y")}
            >
              <Text style={twStyle("text-sm font-semibold text-white")}>
                {detailsSaving ? cd("saving") : cd("saveChanges")}
              </Text>
            </TouchableOpacity>
          </View>
        </View>
      </BottomSheet>
    </ScreenContainer>
  );
}
