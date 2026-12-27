import { useCallback, useState, useEffect, useRef, useMemo } from "react";
import {
  View,
  Text,
  TouchableOpacity,
  ScrollView,
  RefreshControl,
  TextInput,
} from "react-native";
import { useRouter, useLocalSearchParams, useNavigation, useFocusEffect, usePathname } from "expo-router";
import { Ionicons } from "@expo/vector-icons";
import { useApi } from "@/hooks/useApi";
import { api } from "@/lib/api-client";
import { useResponsive } from "@/hooks/useResponsive";
import { supabase } from "@/lib/supabase/client";
import { nextRealtimeTopic } from "@/lib/supabase/realtime-topic";
import { useProvider } from "@/providers/ProviderContext";
import { ScreenContainer } from "@/components/ui/ScreenContainer";
import { ScreenHeader } from "@/components/ui/ScreenHeader";
import { Avatar } from "@/components/ui/Avatar";
import { VerifiedBadge } from "@/components/ui/VerifiedBadge";
import { EmptyState } from "@/components/ui/EmptyState";
import { SkeletonList } from "@/components/ui/Skeleton";
import { ErrorState } from "@/components/ui/ErrorState";
import { Colors } from "@/constants/colors";
import { providerMessagingBaseFromPathname } from "@/lib/provider-messaging-routes";
import { useTranslation } from "@beautonomi/i18n";
import { useSocialCapability, useSafetySettings } from "@/hooks/useSafetySettings";
import { DirectionalIcon } from "@/components/ui/DirectionalIcon";
import { alertAfterSheetsHidden, navigateAfterSheetHidden } from "@/lib/after-modal-settled";

interface Conversation {
  id: string;
  customer_id: string;
  customer_name: string;
  customer_avatar: string | null;
  customer_identity_verified?: boolean | null;
  last_message_preview: string;
  last_message_at: string;
  unread_count: number;
  booking_number: string | null;
  booking_id?: string | null;
  is_pinned?: boolean;
}

function formatDateTimeSafe(value: unknown, empty = "—"): string {
  if (typeof value !== "string" || !value) return empty;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return empty;
  return parsed.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function MessagingListScreen() {
  const { t } = useTranslation();
  const ml = (key: string, opts?: Record<string, unknown>) =>
    t(`provider.mobile.screens.messagingList.${key}`, opts) as string;
  const router = useRouter();
  const pathname = usePathname();
  const threadBase = providerMessagingBaseFromPathname(pathname);
  const navigation = useNavigation();
  const canGoBack = navigation.canGoBack();
  const { screenPadding } = useResponsive();
  const { provider } = useProvider();
  const params = useLocalSearchParams<{ customerId?: string }>();
  const customerId = typeof params.customerId === "string" ? params.customerId : undefined;
  const hasRedirected = useRef(false);
  const [refreshing, setRefreshing] = useState(false);
  const [search, setSearch] = useState("");
  const directMessaging = useSocialCapability("direct_message");
  const messagingDisabled = !directMessaging.allowed;
  const openControlsLabel = t("customer.safety.socialRestricted.openControls");
  const { data, loading, error, refresh } = useApi<Conversation[]>("/api/provider/conversations", {
    staleTimeMs: 0,
  });

  // Keep a stable ref so the channel effect doesn't need refresh in its deps
  // (changing refresh identity causes subscribe/re-subscribe races).
  const refreshRef = useRef(refresh);
  useEffect(() => { refreshRef.current = refresh; }, [refresh]);

  useEffect(() => {
    if (!provider?.id) return;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleRefresh = () => {
      if (refreshTimer) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        void refreshRef.current();
      }, 400);
    };

    // Supabase may return an existing channel when the same topic is reused
    // during fast remounts. Give every subscription a unique topic so all
    // postgres_changes handlers are attached before subscribe().
    const topic = nextRealtimeTopic(`provider-conversations:${provider.id}`);
    const channel = supabase
      .channel(topic)
      .on(
        "postgres_changes" as never,
        {
          event: "*",
          schema: "public",
          table: "conversations",
          filter: `provider_id=eq.${provider.id}`,
        },
        () => scheduleRefresh(),
      )
      .subscribe();

    return () => {
      if (refreshTimer) clearTimeout(refreshTimer);
      try {
        supabase.removeChannel(channel);
      } catch {
        // Ignore
      }
    };
  }, [provider?.id]);

  /** One row per client (API may still return multiple rows for legacy data; DB unique enforces one going forward). */
  const conversations = useMemo(() => {
    const list = (Array.isArray(data) ? data : []) as Conversation[];
    const byCustomer = new Map<string, Conversation[]>();
    for (const c of list) {
      const k = c.customer_id || c.id;
      if (!byCustomer.has(k)) byCustomer.set(k, []);
      byCustomer.get(k)!.push(c);
    }
    const onePer: Conversation[] = [];
    byCustomer.forEach((threads) => {
      const pinned = threads.find((t) => t.is_pinned);
      const general = threads.find((t) => t.booking_id == null);
      const latest = threads
        .slice()
        .sort(
          (a, b) =>
            new Date(b.last_message_at ?? 0).getTime() - new Date(a.last_message_at ?? 0).getTime()
        )[0];
      const display = pinned ?? general ?? latest;
      const unreadTotal = threads.reduce((s, t) => s + (t.unread_count ?? 0), 0);
      onePer.push({
        ...display,
        id: display.id,
        unread_count: unreadTotal,
        is_pinned: threads.some((t) => t.is_pinned),
      });
    });
    onePer.sort((a, b) => {
      const pinDiff = (b.is_pinned ? 1 : 0) - (a.is_pinned ? 1 : 0);
      if (pinDiff !== 0) return pinDiff;
      return (
        new Date(b.last_message_at ?? 0).getTime() - new Date(a.last_message_at ?? 0).getTime()
      );
    });
    return onePer;
  }, [data]);

  const filteredConversations = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return conversations;
    return conversations.filter(
      (c) =>
        (c.customer_name || "").toLowerCase().includes(q) ||
        (c.last_message_preview || "").toLowerCase().includes(q) ||
        (c.booking_number || "").toLowerCase().includes(q)
    );
  }, [conversations, search]);

  useEffect(() => {
    if (!customerId || loading || hasRedirected.current || conversations.length === 0) return;
    const conv = conversations.find((c) => c.customer_id === customerId);
    if (conv) {
      hasRedirected.current = true;
      navigateAfterSheetHidden(() => {
        router.replace(`${threadBase}/${conv.id}` as never);
      });
    }
  }, [customerId, loading, conversations, router, threadBase]);

  useFocusEffect(
    useCallback(() => {
      refresh();
    }, [refresh])
  );

  const togglePin = useCallback(
    async (conv: Conversation) => {
      const next = !conv.is_pinned;
      const res = await api.patch<{ is_pinned?: boolean }>(
        `/api/provider/conversations/${conv.id}/pin`,
        { pinned: next },
      );
      if (res.error) {
        alertAfterSheetsHidden(ml("errorTitle"), res.error.message || ml("couldNotUpdatePin"));
        return;
      }
      void refresh();
    },
    [refresh],
  );

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await refresh();
    } finally {
      setRefreshing(false);
    }
  }, [refresh]);

  if (loading && !data) {
    return (
      <ScreenContainer scrollable={false}>
        <ScreenHeader title={ml("title")} showBack={canGoBack} />
        <View style={{ flex: 1, paddingHorizontal: screenPadding, paddingTop: 12 }}>
          <SkeletonList rows={8} />
        </View>
      </ScreenContainer>
    );
  }

  if (error && !data) {
    return (
      <ScreenContainer scrollable={false}>
        <ScreenHeader title={ml("title")} showBack={canGoBack} />
        <View style={{ flex: 1, justifyContent: "center", paddingHorizontal: 16 }}>
          <ErrorState message={error} onRetry={refresh} />
        </View>
      </ScreenContainer>
    );
  }

  return (
    <ScreenContainer scrollable={false}>
      <ScreenHeader
        title={ml("title")}
        showBack={canGoBack}
        subtitle={ml("conversationCount", { count: filteredConversations.length })}
      />
      {messagingDisabled ? (
        <View
          style={{
            marginHorizontal: screenPadding,
            marginTop: 8,
            marginBottom: 4,
            borderRadius: 12,
            backgroundColor: Colors.gray[100],
            padding: 12,
          }}
        >
          <Text style={{ fontSize: 14, color: Colors.gray[600], lineHeight: 20, textAlign: "center" }}>
            {ml("messagingDisabled")}
          </Text>
          <TouchableOpacity
            onPress={() => navigateAfterSheetHidden(() => router.push("/(app)/(tabs)/more/settings/content-and-safety-controls" as never))}
            style={{ marginTop: 10, alignSelf: "center" }}
            accessibilityRole="button"
          >
            <Text style={{ fontSize: 14, fontWeight: "600", color: Colors.primary }}>{openControlsLabel}</Text>
          </TouchableOpacity>
        </View>
      ) : null}
      <View
        style={{
          paddingHorizontal: screenPadding,
          paddingTop: 8,
          paddingBottom: 4,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            borderWidth: 1,
            borderColor: Colors.gray[200],
            backgroundColor: Colors.gray[50],
            borderRadius: 12,
            paddingHorizontal: 10,
            paddingVertical: 8,
          }}
        >
          <Ionicons name="search" size={18} color={Colors.gray[400]} style={{ marginEnd: 6 }} />
          <TextInput
            value={search}
            onChangeText={setSearch}
            placeholder={ml("searchPlaceholder")}
            placeholderTextColor={Colors.gray[400]}
            style={{ flex: 1, fontSize: 14, color: Colors.gray[900] }}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
          />
          {search.length > 0 ? (
            <TouchableOpacity
              onPress={() => setSearch("")}
              accessibilityLabel={ml("clearSearchA11y")}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            >
              <Ionicons name="close-circle" size={20} color={Colors.gray[400]} />
            </TouchableOpacity>
          ) : null}
        </View>
      </View>
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingHorizontal: screenPadding, paddingBottom: 120 }}
        refreshControl={
          <RefreshControl refreshing={refreshing} onRefresh={onRefresh} />
        }
        showsVerticalScrollIndicator={false}
      >
        {filteredConversations.length === 0 ? (
          <EmptyState
            icon="chatbubbles-outline"
            title={conversations.length === 0 ? ml("emptyTitle") : ml("noMatches")}
            description={
              conversations.length === 0
                ? ml("emptyDesc")
                : ml("noMatchesDesc")
            }
          />
        ) : (
          filteredConversations.map((conv) => (
            <TouchableOpacity
              key={conv.id}
              onPress={() =>
                navigateAfterSheetHidden(() => {
                  router.push(`${threadBase}/${conv.id}` as never);
                })
              }
              onLongPress={() => {
                alertAfterSheetsHidden(conv.customer_name, undefined, [
                  {
                    text: conv.is_pinned ? ml("unpinChat") : ml("pinChat"),
                    onPress: () => void togglePin(conv),
                  },
                  { text: ml("cancel"), style: "cancel" },
                ]);
              }}
              style={{ marginBottom: 8, flexDirection: "row", alignItems: "center", borderRadius: 16, borderWidth: 1, borderColor: Colors.gray[100], backgroundColor: Colors.white, padding: 16 }}
              activeOpacity={0.7}
            >
              <Avatar
                name={conv.customer_name}
                imageUrl={conv.customer_avatar}
                size="md"
              />
              <View style={{ marginStart: 12, flex: 1 }}>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
                    {conv.is_pinned ? (
                      <Ionicons name="pin" size={14} color={Colors.primary} style={{ transform: [{ rotate: "45deg" }] }} />
                    ) : null}
                    <Text style={{ fontSize: 16, fontWeight: "600", color: Colors.gray[900] }} numberOfLines={1}>
                      {conv.customer_name}
                    </Text>
                    {conv.customer_identity_verified ? (
                      <VerifiedBadge verified iconOnly />
                    ) : null}
                  </View>
                  {conv.unread_count > 0 && (
                    <View style={{ borderRadius: 9999, backgroundColor: "#4f46e5", paddingHorizontal: 8, paddingVertical: 2 }}>
                      <Text style={{ fontSize: 12, fontWeight: "500", color: Colors.white }}>
                        {conv.unread_count}
                      </Text>
                    </View>
                  )}
                </View>
                <Text style={{ marginTop: 2, fontSize: 14, color: Colors.gray[500] }} numberOfLines={1}>
                  {conv.last_message_preview || ml("noMessagesYet")}
                </Text>
                <Text style={{ marginTop: 2, fontSize: 12, color: Colors.gray[400] }}>
                  {formatDateTimeSafe(conv.last_message_at, ml("emptyValue"))}
                </Text>
              </View>
              <DirectionalIcon name="chevron-forward" size={20} color="#9ca3af" />
            </TouchableOpacity>
          ))
        )}
      </ScrollView>
    </ScreenContainer>
  );
}
