import React, { useState, useCallback, useMemo, useEffect, useRef } from "react";
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
} from "react-native";
import { FlashList } from "@shopify/flash-list";
import { useFocusEffect, useRouter } from "expo-router";
import { useAfterHide } from "@/hooks/useAfterHide";
import {
  registerRestorableCoordinatorSheet,
  restorePendingCoordinatorSheets,
  setCoordinatorSheetVisible,
} from "@/lib/sheet-coordinator";
import { alertAfterSheetsHidden, navigateAfterSheetHidden } from "@/lib/after-modal-settled";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { useApi, useApiPost } from "@/hooks/useApi";
import { getApiErrorMessage } from "@/lib/api-error";
import { useFocusedApi } from "@/hooks/useFocusedApi";
import { useResponsive } from "@/hooks/useResponsive";
import { ScreenContainer } from "@/components/ui/ScreenContainer";
import { ScreenHeader } from "@/components/ui/ScreenHeader";
import { SearchBar } from "@/components/ui/SearchBar";
import { Avatar } from "@/components/ui/Avatar";
import { EmptyState } from "@/components/ui/EmptyState";
import { ErrorState } from "@/components/ui/ErrorState";
import { SkeletonList } from "@/components/ui/Skeleton";
import { BottomSheet } from "@/components/ui/BottomSheet";
import { ActionButton } from "@/components/ui/ActionButton";
import { FilterChipGroup } from "@/components/ui/FilterChip";
import { formatPhone, formatTimeAgo, formatCurrency } from "@/lib/format";
import { clientContactMatches } from "@/lib/phone";
import { api } from "@/lib/api-client";
import { useProvider } from "@/providers/ProviderContext";
import { Colors } from "@/constants/colors";
import { tabScreenScrollBottomPadding } from "@/constants/layout";
import { E164PhoneField } from "@/components/E164PhoneField";
import { VerifiedBadge } from "@/components/ui/VerifiedBadge";
import { validateE164Phone } from "@/lib/phone-country-codes";
import { useDefaultPhoneDial } from "@/hooks/useDefaultPhoneDial";
import { shouldShowCancelledMembershipBadge } from "@beautonomi/utils";
import { useTranslation } from "@beautonomi/i18n";
import { DirectionalIcon } from "@/components/ui/DirectionalIcon";

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

interface ApiClient {
  id: string;
  customer_id: string;
  notes?: string | null;
  tags?: string[];
  is_favorite?: boolean;
  last_service_date?: string | null;
  total_bookings?: number;
  total_spent?: number;
  created_at: string;
  salon_membership?: {
    subscription_id: string;
    plan_id: string;
    plan_name: string | null;
    plan_is_active?: boolean;
    status: string;
    expires_at: string | null;
    started_at: string | null;
    cancelled_at: string | null;
    /** Matches booking discount rules when true. */
    is_entitled?: boolean;
    show_cancelled_badge?: boolean;
  } | null;
  customer?: {
    id: string;
    full_name?: string;
    email?: string;
    phone?: string;
    avatar_url?: string | null;
    is_limited_platform_link?: boolean;
    identity_verified?: boolean | null;
  };
  relationship_source?: string | null;
  privacy_level?: string | null;
  linked_existing_platform_user?: boolean;
}

interface Client {
  id: string;
  customer_id: string;
  full_name: string;
  email: string;
  phone: string;
  avatar_url?: string | null;
  created_at: string;
  total_bookings?: number;
  total_spent?: number;
  last_visit?: string | null;
  notes?: string | null;
  tags?: string[];
  /**
   * §Provider-audit 2026-04: false for walk-in / placeholder clients that
   * don't have a Beautonomi auth account yet (e.g. created via the provider
   * add-client form with a generated @beautonomi.invalid email). These
   * clients can't be messaged via the in-app chat.
   */
  is_registered?: boolean;
  is_limited_platform_link?: boolean;
  identity_verified?: boolean | null;
  salon_membership?: ApiClient["salon_membership"];
}

type ClientFilter = "all" | "vip" | "regular" | "new" | "members";

/* ------------------------------------------------------------------ */
/*  Validation helpers                                                 */
/* ------------------------------------------------------------------ */

function validateEmail(email: string): boolean {
  if (!email) return true;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function clientHasBookableSalonMembership(c: Client): boolean {
  const m = c.salon_membership;
  if (!m) return false;
  if (m.is_entitled != null) return m.is_entitled;
  return m.status === "active";
}

/**
 * §Provider-audit 2026-05: when a membership has lapsed (cancelled or
 * expired) we still surface the historic relationship via this helper so
 * providers can quickly resubscribe the client. We deliberately do NOT
 * route this through `clientHasBookableSalonMembership` so the bookable
 * pricing logic stays exact (no stale benefits applied).
 */
type MembershipBadgeKind = "active" | "expired" | "cancelled";

function membershipBadgeState(c: Client): MembershipBadgeKind | null {
  const m = c.salon_membership;
  if (!m) return null;
  if (clientHasBookableSalonMembership(c)) return "active";
  // §Provider-launch (audit 2026-06): only surface the transient
  // "Cancelled" pill when the badge is still within its TTL. The cancel
  // flow always stamps `cancelled_at`, so a genuine recent cancellation
  // shows the pill; legacy / manually-edited rows with no anchor (which
  // used to display "Cancelled" forever and mislead the provider) are
  // gated out by `shouldShowCancelledMembershipBadge`.
  if (m.status === "cancelled" || m.cancelled_at) {
    const showBadge =
      m.show_cancelled_badge ??
      shouldShowCancelledMembershipBadge({ status: m.status, cancelled_at: m.cancelled_at });
    if (!showBadge) return null;
    return "cancelled";
  }
  if (m.expires_at) {
    const t = new Date(m.expires_at).getTime();
    if (Number.isFinite(t) && t < Date.now()) {
      return "expired";
    }
  }
  if (m.status && m.status !== "active") {
    return "expired";
  }
  return null;
}

function useClientsListT() {
  const { t } = useTranslation();
  return useCallback(
    (key: string, opts?: Record<string, unknown>) =>
      t(`provider.mobile.screens.clientsList.${key}`, opts) as string,
    [t],
  );
}

/* ------------------------------------------------------------------ */
/*  Client card (memoized for FlashList performance)                   */
/* ------------------------------------------------------------------ */

interface ClientCardProps {
  client: Client;
  onPress: (client: Client) => void;
  onBook: (client: Client) => void;
  onMessage: (client: Client) => void;
  onManageMembership?: (client: Client) => void;
}

const ClientCard = React.memo(function ClientCard({ client, onPress, onBook, onMessage, onManageMembership }: ClientCardProps) {
  const cl = useClientsListT();
  const isVip =
    client.tags?.some((t) => t.toLowerCase() === "vip") ||
    (client.total_bookings != null && client.total_bookings >= 10) ||
    (client.total_spent != null && client.total_spent >= 5000);
  const membership = membershipBadgeState(client);
  const membershipLabel =
    membership === "active"
      ? cl("member")
      : membership === "cancelled"
        ? cl("cancelled")
        : membership === "expired"
          ? cl("expired")
          : "";

  // §Provider-audit 2026-05: membership tag is now clickable so providers
  // can jump straight into managing the subscription (or starting a new
  // one when the client is expired/cancelled). Also adds explicit
  // "Cancelled"/"Expired" pills so a stale membership never reads as
  // "still a Member" on the list.
  const renderMembershipTag = () => {
    if (!membership) return null;
    const palette =
      membership === "active"
        ? { bg: "#f3e8ff", fg: "#7c3aed" }
        : membership === "cancelled"
          ? { bg: "#fee2e2", fg: "#b91c1c" }
          : { bg: "#fef3c7", fg: "#b45309" };
    const handlePress = () => {
      if (onManageMembership) onManageMembership(client);
    };
    return (
      <TouchableOpacity
        onPress={handlePress}
        disabled={!onManageMembership}
        activeOpacity={0.7}
        accessibilityRole="button"
        accessibilityLabel={cl("manageMembershipA11y", { name: client.full_name, label: membershipLabel })}
        style={{
          marginStart: 8,
          borderRadius: 9999,
          backgroundColor: palette.bg,
          paddingHorizontal: 8,
          paddingVertical: 2,
          flexDirection: "row",
          alignItems: "center",
        }}
      >
        <Text style={{ fontSize: 10, fontWeight: "700", color: palette.fg }}>{membershipLabel}</Text>
        {onManageMembership ? (
          <DirectionalIcon
            name="chevron-forward"
            size={11}
            color={palette.fg}
            style={{ marginStart: 2 }}
          />
        ) : null}
      </TouchableOpacity>
    );
  };

  return (
    <View style={{ marginBottom: 8, borderRadius: 12, borderWidth: 1, borderColor: Colors.gray[100], backgroundColor: Colors.white, padding: 16, elevation: 1 }}>
      <TouchableOpacity
        onPress={() => onPress(client)}
        accessibilityRole="button"
        accessibilityLabel={cl("cardA11y", { name: client.full_name, count: client.total_bookings ?? 0 })}
        activeOpacity={0.7}
      >
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <Avatar name={client.full_name} imageUrl={client.avatar_url} size="md" />
          <View style={{ marginStart: 12, flex: 1 }}>
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap" }}>
              <Text style={{ fontSize: 16, fontWeight: "500", color: Colors.gray[900] }} numberOfLines={1}>
                {client.full_name}
              </Text>
              {client.identity_verified && (
                <VerifiedBadge verified style={{ marginStart: 8 }} />
              )}
              {isVip && (
                <View style={{ marginStart: 8, borderRadius: 9999, backgroundColor: "#fef3c7", paddingHorizontal: 8, paddingVertical: 2 }}>
                  <Text style={{ fontSize: 10, fontWeight: "700", color: "#b45309" }}>{cl("vip")}</Text>
                </View>
              )}
              {client.is_limited_platform_link && (
                <View style={{ marginStart: 8, borderRadius: 9999, backgroundColor: "#eff6ff", paddingHorizontal: 8, paddingVertical: 2 }}>
                  <Text style={{ fontSize: 10, fontWeight: "700", color: "#1d4ed8" }}>{cl("platform")}</Text>
                </View>
              )}
              {renderMembershipTag()}
            </View>
            <Text style={{ marginTop: 2, fontSize: 14, color: Colors.gray[500] }} numberOfLines={1}>
              {client.phone ? formatPhone(client.phone) : client.email || cl("noContact")}
            </Text>
          </View>
        </View>
      </TouchableOpacity>

      <View style={{ marginTop: 12, flexDirection: "row", alignItems: "center", borderTopWidth: 1, borderTopColor: Colors.gray[50], paddingTop: 12 }}>
        <View style={{ flex: 1, flexDirection: "row", alignItems: "center" }}>
          <Ionicons name="calendar-outline" size={13} color={Colors.gray[400]} />
          <Text style={{ marginStart: 4, fontSize: 12, color: Colors.gray[500] }}>
            {cl("visits", { count: client.total_bookings ?? 0 })}
          </Text>
        </View>
        <View style={{ flex: 1, flexDirection: "row", alignItems: "center" }}>
          <Ionicons name="wallet-outline" size={13} color={Colors.gray[400]} />
          <Text style={{ marginStart: 4, fontSize: 12, color: Colors.gray[500] }}>
            {formatCurrency(client.total_spent ?? 0)}
          </Text>
        </View>
        {client.last_visit && (
          <View style={{ flex: 1, alignItems: "flex-end" }}>
            <Text style={{ fontSize: 10, color: Colors.gray[400] }}>
              {cl("lastVisit", { time: formatTimeAgo(client.last_visit) })}
            </Text>
          </View>
        )}
      </View>

      <View style={{ marginTop: 12, flexDirection: "row" }}>
        <TouchableOpacity
          style={{ flex: 1, marginEnd: 8, flexDirection: "row", alignItems: "center", justifyContent: "center", borderRadius: 8, backgroundColor: Colors.gray[900], paddingVertical: 8 }}
          onPress={() => onBook(client)}
          accessibilityRole="button"
          accessibilityLabel={cl("bookA11y", { name: client.full_name })}
        >
          <Ionicons name="calendar" size={14} color="#fff" />
          <Text style={{ marginStart: 6, fontSize: 12, fontWeight: "600", color: Colors.white }}>{cl("book")}</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            borderRadius: 8,
            borderWidth: 1,
            borderColor: Colors.gray[200],
            backgroundColor: Colors.white,
            paddingVertical: 8,
            opacity: client.is_registered === false ? 0.5 : 1,
          }}
          onPress={() => onMessage(client)}
          accessibilityRole="button"
          accessibilityLabel={
            client.is_registered === false
              ? cl("notOnBeautonomiA11y", { name: client.full_name })
              : cl("messageA11y", { name: client.full_name })
          }
          accessibilityState={{ disabled: client.is_registered === false }}
        >
          <Ionicons name="chatbubble-outline" size={14} color={Colors.gray[700]} />
          <Text style={{ marginStart: 6, fontSize: 12, fontWeight: "600", color: Colors.gray[700] }}>
            {cl("message")}
          </Text>
        </TouchableOpacity>
      </View>
    </View>
  );
});

/* ------------------------------------------------------------------ */
/*  Main component                                                     */
/* ------------------------------------------------------------------ */

export default function ClientsScreen() {
  const cl = useClientsListT();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const listBottomPadding = tabScreenScrollBottomPadding(insets.bottom, 16);
  useResponsive();
  const defaultPhoneDial = useDefaultPhoneDial();
  const { selectedLocationId } = useProvider();
  const [search, setSearch] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [clientFilter, setClientFilter] = useState<ClientFilter>("all");
  const [showAddSheet, setShowAddSheet] = useState(false);
  const clientsOverlayOpenRef = useRef(false);
  clientsOverlayOpenRef.current = showAddSheet;
  useEffect(() => {
    if (showAddSheet) setCoordinatorSheetVisible("clients-overlay", true);
  }, [showAddSheet]);
  useAfterHide(showAddSheet, () => {
    setCoordinatorSheetVisible("clients-overlay", false);
  });
  useEffect(() => {
    return () => setCoordinatorSheetVisible("clients-overlay", false);
  }, []);
  useEffect(() => {
    const unregister = registerRestorableCoordinatorSheet({
      id: "clients-overlay",
      isOpen: () => clientsOverlayOpenRef.current,
      hide: () => setShowAddSheet(false),
      restore: () => setShowAddSheet(true),
    });
    restorePendingCoordinatorSheets(["clients-overlay"]);
    return unregister;
  }, []);
  useFocusEffect(
    useCallback(() => {
      restorePendingCoordinatorSheets(["clients-overlay"]);
    }, []),
  );
  const [refreshing, setRefreshing] = useState(false);

  // §Provider-audit 2026-04 (round 3): debounce search input so every
  // keystroke doesn't trigger a fresh `/api/provider/clients?search=…`
  // request. 300ms feels snappy in testing.
  useEffect(() => {
    const trimmed = search.trim();
    if (trimmed.length === 0) {
      setDebouncedSearch("");
      return;
    }
    const timer = setTimeout(() => setDebouncedSearch(trimmed), 300);
    return () => clearTimeout(timer);
  }, [search]);

  // §Provider-audit 2026-04 (round 4): paginate the primary clients feed.
  // API exposes `X-Total-Count` and accepts `limit`/`offset` (see the
  // `route.ts` change from round 3). First page is 50 rows; we load
  // additional pages on scroll via `loadMore()` below. Serviced /
  // conversations feeds remain unpaginated (they're naturally capped).
  const CLIENT_PAGE_SIZE = 50;
  const locQ = useMemo(() => {
    const parts: string[] = [`limit=${CLIENT_PAGE_SIZE}`];
    if (selectedLocationId) parts.push(`location_id=${encodeURIComponent(selectedLocationId)}`);
    if (debouncedSearch.length > 0) parts.push(`search=${encodeURIComponent(debouncedSearch)}`);
    return `?${parts.join("&")}`;
  }, [selectedLocationId, debouncedSearch]);
  const secondaryLocQ = useMemo(() => {
    const parts: string[] = [];
    if (selectedLocationId) parts.push(`location_id=${encodeURIComponent(selectedLocationId)}`);
    if (debouncedSearch.length > 0) parts.push(`search=${encodeURIComponent(debouncedSearch)}`);
    return parts.length > 0 ? `?${parts.join("&")}` : "";
  }, [selectedLocationId, debouncedSearch]);

  // Form state - separate first/last name fields
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [phoneE164, setPhoneE164] = useState("");
  const [email, setEmail] = useState("");
  const [formErrors, setFormErrors] = useState<Record<string, string>>({});
  const { isFocused } = useFocusedApi();

  const { data: rawClients, loading, error: clientsError, refresh } = useApi<ApiClient[]>(
    `/api/provider/clients${locQ}`,
    { enabled: isFocused, staleTimeMs: 20_000 },
  );
  const { data: servicedClients, loading: loadingServiced, refresh: refreshServiced } = useApi<any[]>(
    `/api/provider/clients/serviced${secondaryLocQ}`,
    { enabled: isFocused, staleTimeMs: 20_000 },
  );
  const { data: conversationClients, loading: loadingConversations, refresh: refreshConversations } = useApi<any[]>(
    `/api/provider/clients/conversations${secondaryLocQ}`,
    { enabled: isFocused, staleTimeMs: 20_000 },
  );

  // §Provider-audit 2026-04 (round 4): infinite scroll state for the
  // primary feed. `extraPages` holds pages 2..N; reset whenever the
  // query (location or debounced search) changes so stale results from
  // a prior filter don't stick around.
  const [extraPages, setExtraPages] = useState<ApiClient[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);

  useEffect(() => {
    // Reset pagination state whenever the first-page query URL changes.
    setExtraPages([]);
    setHasMore(Array.isArray(rawClients) && rawClients.length >= CLIENT_PAGE_SIZE);
  }, [rawClients, selectedLocationId, debouncedSearch]);

  const loadMoreClients = useCallback(async () => {
    if (loadingMore || !hasMore) return;
    const offset = (rawClients?.length ?? 0) + extraPages.length;
    const parts: string[] = [`limit=${CLIENT_PAGE_SIZE}`, `offset=${offset}`];
    if (selectedLocationId) parts.push(`location_id=${encodeURIComponent(selectedLocationId)}`);
    if (debouncedSearch.length > 0) parts.push(`search=${encodeURIComponent(debouncedSearch)}`);
    const url = `/api/provider/clients?${parts.join("&")}`;
    setLoadingMore(true);
    try {
      const res = await api.get<ApiClient[]>(url);
      if (res.error) {
        setHasMore(false);
        alertAfterSheetsHidden(cl("loadMoreFailedTitle"), getApiErrorMessage(res.error, cl("loadMoreFailedFallback")));
        return;
      }
      const page = Array.isArray(res.data) ? res.data : [];
      if (page.length > 0) {
        setExtraPages((prev) => [...prev, ...page]);
      }
      if (page.length < CLIENT_PAGE_SIZE) {
        setHasMore(false);
      }
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, hasMore, rawClients, extraPages.length, selectedLocationId, debouncedSearch, cl]);

  const clients = useMemo<Client[] | null>(() => {
    if (rawClients === null) return null;
    // Avoid an empty-state flash: main list may be [] while serviced/conversations
    // still load clients who only appear in those feeds.
    if (
      rawClients.length === 0 &&
      (loadingServiced || loadingConversations)
    ) {
      return null;
    }

    const indexByCustomerId = new Map<string, number>();
    const result: Client[] = [];

    const addClient = (c: any) => {
      const custId = c.customer_id;
      // §Membership-cancel 2026-05: when a customer was first surfaced by an
      // earlier feed without `salon_membership` (e.g. the serviced feed
      // landed first), backfill the membership from a later feed instead of
      // silently dropping the duplicate. This keeps the Cancelled / Active
      // pill correct regardless of which list the customer appeared in first.
      const existingIndex = indexByCustomerId.get(custId);
      if (existingIndex !== undefined) {
        const existing = result[existingIndex];
        if (!existing.salon_membership && c.salon_membership) {
          result[existingIndex] = { ...existing, salon_membership: c.salon_membership };
        }
        return;
      }
      const email: string = c.customer?.email || "";
      // Treat explicit `is_registered: false` as authoritative; otherwise fall
      // back to the placeholder-email heuristic so older server responses
      // without the flag still branch correctly.
      const isRegistered =
        typeof c.customer?.is_registered === "boolean"
          ? c.customer.is_registered
          : Boolean(email) &&
            !email.includes("beautonomi.invalid") &&
            !email.includes("beautonomi.local");
      indexByCustomerId.set(custId, result.length);
      result.push({
        id: c.id || custId,
        customer_id: custId,
        full_name: c.customer?.full_name || cl("unknownName"),
        email,
        phone: c.customer?.phone || "",
        avatar_url: c.customer?.avatar_url ?? null,
        created_at: c.created_at || "",
        total_bookings: c.total_bookings,
        total_spent: c.total_spent,
        last_visit: c.last_service_date ?? null,
        notes: c.notes ?? null,
        tags: c.tags ?? [],
        is_registered: isRegistered,
        is_limited_platform_link: Boolean(c.customer?.is_limited_platform_link || c.privacy_level === "limited"),
        identity_verified: Boolean(c.customer?.identity_verified),
        salon_membership: c.salon_membership ?? null,
      });
    };

    rawClients.forEach(addClient);
    extraPages.forEach(addClient);
    servicedClients?.forEach(addClient);
    conversationClients?.forEach(addClient);

    return result;
  }, [rawClients, extraPages, servicedClients, conversationClients, loadingServiced, loadingConversations, cl]);
  const { execute: createClient, loading: creating } = useApiPost<any, Client>(
    "/api/provider/clients/create"
  );

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      setExtraPages([]);
      setHasMore(false);
      await Promise.all([refresh(), refreshServiced(), refreshConversations()]);
    } finally {
      setRefreshing(false);
    }
  }, [refresh, refreshServiced, refreshConversations]);

  // Filter chips
  const filterOptions = useMemo(
    () => [
      { label: cl("filterAll"), value: "all" },
      { label: cl("filterVip"), value: "vip" },
      { label: cl("filterRegular"), value: "regular" },
      { label: cl("filterNew"), value: "new" },
      { label: cl("filterMembers"), value: "members" },
    ],
    [cl]
  );

  // Apply search + filter
  const filteredClients = useMemo(() => {
    if (!clients) return [];
    let result = clients;

    // Filter by category
    if (clientFilter === "vip") {
      result = result.filter(
        (c) =>
          c.tags?.some((t) => t.toLowerCase() === "vip") ||
          (c.total_bookings != null && c.total_bookings >= 10) ||
          (c.total_spent != null && c.total_spent >= 5000)
      );
    } else if (clientFilter === "regular") {
      result = result.filter(
        (c) =>
          !c.tags?.some((t) => t.toLowerCase() === "vip") &&
          c.total_bookings != null &&
          c.total_bookings >= 2
      );
    } else if (clientFilter === "new") {
      result = result.filter(
        (c) => c.total_bookings == null || c.total_bookings <= 1
      );
    } else if (clientFilter === "members") {
      result = result.filter((c) => clientHasBookableSalonMembership(c));
    }

    const q = search.trim();
    if (q && q !== debouncedSearch) {
      const lower = q.toLowerCase();
      result = result.filter(
        (c) =>
          clientContactMatches(q, {
            name: c.full_name,
            email: c.email,
            phone: c.phone,
          }) ||
          Boolean(c.notes?.toLowerCase().includes(lower)) ||
          Boolean(c.tags?.some((tag) => tag.toLowerCase().includes(lower)))
      );
    }

    return result;
  }, [clients, search, debouncedSearch, clientFilter]);

  // Filter counts
  const filterCounts = useMemo(() => {
    if (!clients) return { all: 0, vip: 0, regular: 0, new: 0, members: 0 };
    return {
      all: clients.length,
      vip: clients.filter(
        (c) =>
          c.tags?.some((t) => t.toLowerCase() === "vip") ||
          (c.total_bookings != null && c.total_bookings >= 10) ||
          (c.total_spent != null && c.total_spent >= 5000)
      ).length,
      regular: clients.filter(
        (c) =>
          !c.tags?.some((t) => t.toLowerCase() === "vip") &&
          c.total_bookings != null &&
          c.total_bookings >= 2
      ).length,
      new: clients.filter((c) => c.total_bookings == null || c.total_bookings <= 1).length,
      members: clients.filter((c) => clientHasBookableSalonMembership(c)).length,
    };
  }, [clients]);

  const filterChipOptions = useMemo(
    () =>
      filterOptions.map((f) => ({
        ...f,
        label: cl("filterChip", { label: f.label, count: filterCounts[f.value as ClientFilter] }),
      })),
    [filterOptions, filterCounts, cl],
  );

  // Validation
  function validateForm(): boolean {
    const errors: Record<string, string> = {};

    if (!firstName.trim()) {
      errors.firstName = cl("firstNameRequired");
    }

    if (email && !validateEmail(email)) {
      errors.email = cl("invalidEmail");
    }

    if (phoneE164.trim()) {
      const pe = validateE164Phone(phoneE164);
      if (pe) errors.phone = pe;
    }

    if (!phoneE164.trim() && !email.trim()) {
      errors.phone = cl("phoneOrEmail");
      errors.email = cl("phoneOrEmail");
    }

    setFormErrors(errors);
    return Object.keys(errors).length === 0;
  }

  function resetForm() {
    setFirstName("");
    setLastName("");
    setPhoneE164("");
    setEmail("");
    setFormErrors({});
  }

  async function handleCreateClient() {
    if (!validateForm()) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);

    const fullName = `${firstName.trim()} ${lastName.trim()}`.trim();
    const { error } = await createClient({
      full_name: fullName,
      first_name: firstName.trim(),
      last_name: lastName.trim(),
      phone: phoneE164.trim() || undefined,
      email: email.trim() || undefined,
    });

    if (error) {
      alertAfterSheetsHidden(cl("errorTitle"), error);
      return;
    }

    setShowAddSheet(false);
    resetForm();
    await Promise.all([refresh(), refreshServiced(), refreshConversations()]);
    alertAfterSheetsHidden(cl("successTitle"), cl("clientAdded"));
  }

  const handleViewClient = useCallback((client: Client) => {
    navigateAfterSheetHidden(() => {
      router.push(`/(app)/(tabs)/clients/${client.id}` as never);
    });
  }, [router]);

  const handleBook = useCallback((client: Client) => {
    navigateAfterSheetHidden(() => {
      router.push(`/(app)/(tabs)/bookings/new?clientId=${client.customer_id}` as never);
    });
  }, [router]);

  // §Provider-audit 2026-05: tapping the membership badge sends the
  // provider to the membership management section of the client detail
  // page so they can renew/cancel subscriptions in one tap.
  const handleManageMembership = useCallback((client: Client) => {
    navigateAfterSheetHidden(() => {
      router.push(`/(app)/(tabs)/clients/${client.id}?section=membership` as never);
    });
  }, [router]);

  const handleMessage = useCallback(async (client: Client) => {
    // §Provider-audit 2026-04: walk-in / placeholder clients don't have a
    // Beautonomi auth account, so there's no inbox to deliver a chat to.
    // Surface a clear hint instead of firing a POST that will 404.
    if (client.is_registered === false) {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning);
      alertAfterSheetsHidden(
        cl("inviteTitle"),
        cl("inviteBody", { name: client.full_name || cl("thisClient") }),
        [{ text: cl("ok"), style: "default" }],
      );
      return;
    }
    try {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      const result = await api.post<{ id: string }>("/api/provider/conversations/create", {
        customer_id: client.customer_id,
      });
      if (result.error) {
        const code = (result.error as { code?: string } | undefined)?.code;
        if (code === "CUSTOMER_UNREGISTERED") {
          alertAfterSheetsHidden(
            cl("inviteTitle"),
            result.error.message || cl("inviteUnregisteredFallback"),
          );
        } else {
          alertAfterSheetsHidden(cl("cannotMessage"), result.error.message);
        }
        return;
      }
      const conversationId = result.data?.id;
      if (conversationId) {
        navigateAfterSheetHidden(() => {
          router.push(`/(app)/(tabs)/chats/${conversationId}` as never);
        });
      }
    } catch {
      alertAfterSheetsHidden(cl("errorTitle"), cl("startConversationFailed"));
    }
  }, [router, cl]);

  /* ---------------------------------------------------------------- */
  /*  Client card                                                     */
  /* ---------------------------------------------------------------- */

  const renderClient = useCallback(({ item: client }: { item: Client }) => (
    <ClientCard
      client={client}
      onPress={handleViewClient}
      onBook={handleBook}
      onMessage={handleMessage}
      onManageMembership={handleManageMembership}
    />
  ), [handleViewClient, handleBook, handleMessage, handleManageMembership]);

  /* ---------------------------------------------------------------- */
  /*  JSX                                                             */
  /* ---------------------------------------------------------------- */

  return (
    <ScreenContainer scrollable={false}>
      <ScreenHeader
        title={cl("title")}
        subtitle={cl("subtitle", { count: filteredClients.length })}
        rightAction={
          <TouchableOpacity
            style={{ height: 40, width: 40, alignItems: "center", justifyContent: "center", borderRadius: 20, backgroundColor: Colors.gray[900] }}
            onPress={() => {
              resetForm();
              setShowAddSheet(true);
            }}
            accessibilityRole="button"
            accessibilityLabel={cl("addClientA11y")}
          >
            <Ionicons name="add" size={20} color="#fff" />
          </TouchableOpacity>
        }
      />

      <View style={{ flex: 1, minHeight: 0 }}>
      <View style={{ marginBottom: 8 }}>
        <FilterChipGroup
          options={filterChipOptions}
          selected={clientFilter}
          onSelect={(v) => setClientFilter(v as ClientFilter)}
        />
      </View>

      <View style={{ marginBottom: 12 }}>
        <SearchBar placeholder={cl("searchPlaceholder")} value={search} onChangeText={setSearch} />
      </View>

      {(loading || loadingServiced || loadingConversations) && clients === null ? (
        <SkeletonList rows={6} />
      ) : clientsError && !clients ? (
        <ErrorState message={clientsError} onRetry={refresh} />
      ) : filteredClients.length === 0 ? (
        <EmptyState
          icon="people-outline"
          title={search ? cl("emptySearchTitle") : cl("emptyTitle")}
          description={
            search
              ? cl("emptySearchDescription")
              : cl("emptyDescription")
          }
          actionLabel={!search ? cl("emptyAction") : undefined}
          onAction={
            !search
              ? () => {
                  resetForm();
                  setShowAddSheet(true);
                }
              : undefined
          }
        />
      ) : (
        <FlashList
          data={filteredClients}
          keyExtractor={(c: Client) => c.id}
          renderItem={renderClient}
          showsVerticalScrollIndicator={true}
          refreshing={refreshing}
          onRefresh={handleRefresh}
          onEndReached={loadMoreClients}
          onEndReachedThreshold={0.5}
          ListFooterComponent={
            loadingMore ? (
              <View style={{ paddingVertical: 16, alignItems: "center" }}>
                <Text style={{ fontSize: 12, color: Colors.gray[400] }}>{cl("loadingMore")}</Text>
              </View>
            ) : null
          }
          contentContainerStyle={{ paddingBottom: listBottomPadding }}
        />
      )}

      </View>

      {/* -------- Add Client Sheet -------- */}
      <BottomSheet
        visible={showAddSheet}
        onClose={() => setShowAddSheet(false)}
        title={cl("addClient")}
      >
        <View>
          <View style={{ marginBottom: 16 }}>
            <Text style={{ marginBottom: 6, fontSize: 14, fontWeight: "500", color: Colors.gray[700] }}>
              {cl("firstNameLabel")} <Text style={{ color: Colors.error }}>*</Text>
            </Text>
            <TextInput
              style={{
                borderRadius: 12,
                borderWidth: 1,
                borderColor: formErrors.firstName ? "#f87171" : Colors.gray[200],
                backgroundColor: Colors.gray[50],
                paddingHorizontal: 16,
                paddingVertical: 12,
                fontSize: 16,
                color: Colors.gray[900],
              }}
              placeholder={cl("firstNamePlaceholder")}
              placeholderTextColor={Colors.gray[400]}
              value={firstName}
              onChangeText={(t) => {
                setFirstName(t);
                if (formErrors.firstName) setFormErrors((e) => ({ ...e, firstName: "" }));
              }}
              autoCapitalize="words"
              accessibilityLabel={cl("firstNameA11y")}
            />
            {formErrors.firstName ? (
              <Text style={{ marginTop: 4, fontSize: 12, color: Colors.error }}>{formErrors.firstName}</Text>
            ) : null}
          </View>

          <View style={{ marginBottom: 16 }}>
            <Text style={{ marginBottom: 6, fontSize: 14, fontWeight: "500", color: Colors.gray[700] }}>{cl("lastNameLabel")}</Text>
            <TextInput
              style={{ borderRadius: 12, borderWidth: 1, borderColor: Colors.gray[200], backgroundColor: Colors.gray[50], paddingHorizontal: 16, paddingVertical: 12, fontSize: 16, color: Colors.gray[900] }}
              placeholder={cl("lastNamePlaceholder")}
              placeholderTextColor={Colors.gray[400]}
              value={lastName}
              onChangeText={setLastName}
              autoCapitalize="words"
              accessibilityLabel={cl("lastNameA11y")}
            />
          </View>

          <View style={{ marginBottom: 16 }}>
            <E164PhoneField
              label={cl("phoneLabel")}
              valueE164={phoneE164}
              onChangeE164={(e164) => {
                setPhoneE164(e164);
                if (formErrors.phone) setFormErrors((e) => ({ ...e, phone: "" }));
              }}
              defaultCountryDial={defaultPhoneDial}
              muted
              accessibilityLabel={cl("phoneA11y")}
            />
            {formErrors.phone ? (
              <Text style={{ marginTop: 4, fontSize: 12, color: Colors.error }}>{formErrors.phone}</Text>
            ) : null}
          </View>

          <View style={{ marginBottom: 16 }}>
            <Text style={{ marginBottom: 6, fontSize: 14, fontWeight: "500", color: Colors.gray[700] }}>{cl("emailLabel")}</Text>
            <TextInput
              style={{
                borderRadius: 12,
                borderWidth: 1,
                borderColor: formErrors.email ? "#f87171" : Colors.gray[200],
                backgroundColor: Colors.gray[50],
                paddingHorizontal: 16,
                paddingVertical: 12,
                fontSize: 16,
                color: Colors.gray[900],
              }}
              placeholder={cl("emailPlaceholder")}
              placeholderTextColor={Colors.gray[400]}
              value={email}
              onChangeText={(t) => {
                setEmail(t);
                if (formErrors.email) setFormErrors((e) => ({ ...e, email: "" }));
              }}
              keyboardType="email-address"
              autoCapitalize="none"
              accessibilityLabel={cl("emailA11y")}
            />
            {formErrors.email ? (
              <Text style={{ marginTop: 4, fontSize: 12, color: Colors.error }}>{formErrors.email}</Text>
            ) : null}
          </View>

          <ActionButton
            label={cl("saveClient")}
            onPress={handleCreateClient}
            loading={creating}
            fullWidth
          />
        </View>
      </BottomSheet>
    </ScreenContainer>
  );
}
