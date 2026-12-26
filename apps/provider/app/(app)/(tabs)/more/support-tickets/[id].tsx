import { useState, useEffect, useCallback, useRef } from "react";
import { View, Text, TextInput, RefreshControl, TouchableOpacity, ActivityIndicator, Platform, Image, AppState } from "react-native";
import {
  KeyboardAwareScrollView,
  type KeyboardAwareScrollViewRef,
} from "react-native-keyboard-controller";
import { useRouter, useLocalSearchParams } from "expo-router";
import * as Haptics from "expo-haptics";
import * as ImagePicker from "expo-image-picker";
import { api } from "@/lib/api-client";
import { emitNotificationBadgeRefresh } from "@/lib/notification-badge-events";
import { useAuth } from "@/providers/AuthProvider";
import { ScreenContainer } from "@/components/ui/ScreenContainer";
import { ScreenHeader } from "@/components/ui/ScreenHeader";
import { ActionButton } from "@/components/ui/ActionButton";
import { ErrorState } from "@/components/ui/ErrorState";
import { twStyle } from "@/lib/twStyle";
import { Colors } from "@/constants/colors";
import { trackSupportTicketDetailView, trackSupportTicketReply } from "@/lib/analytics";
import { labelForSupportTicketCategoryI18n } from "@beautonomi/utils";
import { appendUploadFile } from "@/lib/form-data-file";
import { invalidateSupportTicketsListCache } from "@/lib/api-response-cache";
import { launchImageLibraryWithPermission, PERMISSION_COPY } from "@/lib/native-permissions";
import { supabase } from "@/lib/supabase/client";
import { nextRealtimeTopic } from "@/lib/supabase/realtime-topic";
import { SUPPORT_TICKETS_API_PREFIX } from "@/lib/support-ticket-api";
import { useTranslation } from "@beautonomi/i18n";
import { LinkifiedMessageText } from "@/components/support/LinkifiedMessageText";
import { streamProviderSupportAssistantReply } from "@/lib/support-assistant-stream";
import { openUrlAfterSheetsHidden, alertAfterSheetsHidden  } from "@/lib/after-modal-settled";

type Message = {
  id: string;
  message: string;
  is_internal: boolean;
  created_at: string;
  user_id: string;
  author_name?: string | null;
  is_mine?: boolean;
  author_kind?: string | null;
  attachments?: SupportAttachment[];
};

type SupportAttachment = {
  url: string;
  name?: string;
  type?: string;
  size?: number;
};

type Ticket = {
  id: string;
  ticket_number: string;
  subject: string;
  status: string;
  priority: string;
  category: string | null;
  support_context_type?: string | null;
  support_context_label?: string | null;
  csat_score?: number | null;
  csat_comment?: string | null;
  handling_mode?: string | null;
  created_at: string;
  updated_at: string;
};

function formatDateSafe(value: unknown, empty: string): string {
  if (typeof value !== "string" || !value) return empty;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return empty;
  return parsed.toLocaleDateString();
}

function formatDateTimeSafe(value: unknown, empty: string): string {
  if (typeof value !== "string" || !value) return empty;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return empty;
  return parsed.toLocaleString();
}

function statusColor(status: string): string {
  switch (status) {
    case "open":
      return "bg-blue-100";
    case "in_progress":
      return "bg-amber-100";
    case "resolved":
      return "bg-green-100";
    case "closed":
      return "bg-gray-100";
    default:
      return "bg-gray-100";
  }
}

export default function SupportTicketDetailScreen() {
  const { t } = useTranslation();
  const st = useCallback(
    (key: string, opts?: Record<string, unknown>) =>
      t(`provider.mobile.screens.supportTicketDetail.${key}`, opts) as string,
    [t],
  );
  const statusLabel = (status: string) => {
    const map: Record<string, string> = {
      open: "statusOpen",
      in_progress: "statusInProgress",
      waiting_customer: "statusWaitingCustomer",
      resolved: "statusResolved",
      closed: "statusClosed",
    };
    return map[status] ? st(map[status]) : status.replace(/_/g, " ");
  };
  const priorityLabel = (priority: string) => {
    const map: Record<string, string> = {
      low: "priorityLow",
      medium: "priorityMedium",
      high: "priorityHigh",
      urgent: "priorityUrgent",
    };
    return map[priority] ? st(map[priority]) : priority;
  };
  const contextLabel = (ctx: string) => {
    const map: Record<string, string> = {
      booking: "contextBooking",
      product_order: "contextProductOrder",
      gift_card: "contextGiftCard",
      payment: "contextPayment",
      provider_onboarding: "contextProviderOnboarding",
      account: "contextAccount",
      technical: "contextTechnical",
      other: "contextOther",
    };
    return map[ctx] ? st(map[ctx]) : ctx.replace(/_/g, " ");
  };
  const router = useRouter();
  const { user } = useAuth();
  const params = useLocalSearchParams<{ id: string }>();
  const id = params.id;
  const [ticket, setTicket] = useState<Ticket | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [reply, setReply] = useState("");
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  const [pendingAttachments, setPendingAttachments] = useState<SupportAttachment[]>([]);
  const [csatScore, setCsatScore] = useState<number | null>(null);
  const [csatComment, setCsatComment] = useState("");
  const [submittingCsat, setSubmittingCsat] = useState(false);
  const [csatExpanded, setCsatExpanded] = useState(true);
  const scrollViewRef = useRef<KeyboardAwareScrollViewRef>(null);
  const assistantStreamingRef = useRef(false);
  const initialAssistantStreamRef = useRef(false);
  const csatHydratedTicketIdRef = useRef<string | null>(null);

  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    const tid = typeof id === "string" ? id : Array.isArray(id) ? id[0] : "";
    if (!tid) return;
    void api
      .post("/api/provider/notifications/mark-related-read", { ticket_id: tid })
      .then(() => emitNotificationBadgeRefresh())
      .catch(() => {});
  }, [id]);

  const loadTicket = useCallback(async () => {
    if (!id || assistantStreamingRef.current) return;
    setLoadError(null);
    try {
      const res = await api.get<{ ticket: Ticket; messages: Message[] }>(
        `${SUPPORT_TICKETS_API_PREFIX}/${id}`
      ) as { data?: { ticket?: Ticket; messages?: Message[] }; error?: { message?: string } };
      if (res.error) {
        setTicket(null);
        setMessages([]);
        setLoadError(typeof res.error === "string" ? res.error : (res.error?.message ?? st("loadFailedFallback")));
        return;
      }
      const payload = res.data as { ticket?: Ticket; messages?: Message[] } | null | undefined;
      const t = payload?.ticket ?? null;
      setTicket(t);
      if (t && csatHydratedTicketIdRef.current !== t.id) {
        csatHydratedTicketIdRef.current = t.id;
        setCsatScore(t.csat_score ?? null);
        setCsatComment(t.csat_comment ?? "");
        setCsatExpanded(typeof t.csat_score !== "number");
      }
      setMessages(Array.isArray(payload?.messages) ? payload!.messages! : []);
      void api.post(`${SUPPORT_TICKETS_API_PREFIX}/${id}/seen`, {}).catch(() => {});
      if (t) trackSupportTicketDetailView(t.id, t.ticket_number);
    } catch (e) {
      setTicket(null);
      setMessages([]);
      setLoadError(e instanceof Error ? e.message : st("loadFailedFallback"));
    } finally {
      setLoading(false);
    }
  }, [id, st]);

  const runAssistantStream = useCallback(
    async (mode: "initial" | "follow_up", userMessage: string) => {
      if (!id) return;
      assistantStreamingRef.current = true;
      const streamAssistantId = `stream-assistant-${Date.now()}`;
      setMessages((prev) => [
        ...prev,
        {
          id: streamAssistantId,
          message: "",
          is_internal: false,
          created_at: new Date().toISOString(),
          user_id: "",
          author_kind: "assistant",
          author_name: st("assistantName"),
          is_mine: false,
        },
      ]);
      try {
        const result = await streamProviderSupportAssistantReply({
          ticketId: id,
          message: userMessage,
          mode,
          onAssistantChunk: (text) => {
            setMessages((prev) =>
              prev.map((m) => (m.id === streamAssistantId ? { ...m, message: text } : m)),
            );
          },
        });
        if (result.handoff) {
          alertAfterSheetsHidden(st("handoffTitle"), result.infoMessage ?? st("handoffBody"));
        } else if (result.errorMessage && result.errorCode !== "IN_FLIGHT") {
          alertAfterSheetsHidden(st("sendFailedTitle"), result.errorMessage);
        }
      } finally {
        assistantStreamingRef.current = false;
        await loadTicket();
      }
    },
    [id, st, loadTicket],
  );

  useEffect(() => {
    loadTicket();
  }, [loadTicket]);

  useEffect(() => {
    if (!ticket || !id || initialAssistantStreamRef.current) return;
    if (ticket.handling_mode !== "assistant" || messages.length === 0) return;
    const last = messages[messages.length - 1];
    if (last.author_kind === "assistant") return;
    const isMine = last.is_mine ?? last.user_id === user?.id;
    if (!isMine) return;
    initialAssistantStreamRef.current = true;
    void runAssistantStream("initial", last.message);
  }, [ticket, messages, id, user?.id, runAssistantStream]);

  useEffect(() => {
    let active = AppState.currentState === "active";
    const sub = AppState.addEventListener("change", (state) => {
      active = state === "active";
      if (active) void loadTicket();
    });
    const pollMs = ticket?.handling_mode === "assistant" ? 2_000 : 30_000;
    const timer = setInterval(() => {
      if (active && !assistantStreamingRef.current) void loadTicket();
    }, pollMs);
    return () => {
      sub.remove();
      clearInterval(timer);
    };
  }, [loadTicket, ticket?.handling_mode]);

  useEffect(() => {
    const tid = typeof id === "string" ? id : Array.isArray(id) ? id[0] : "";
    if (!tid) return;
    const topic = nextRealtimeTopic(`provider-support-ticket:${tid}`);
    const channel = supabase
      .channel(topic)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "support_ticket_messages", filter: `ticket_id=eq.${tid}` },
        () => {
          if (!assistantStreamingRef.current) void loadTicket();
        },
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "support_tickets", filter: `id=eq.${tid}` },
        () => {
          if (!assistantStreamingRef.current) void loadTicket();
        },
      )
      .subscribe();

    return () => {
      try {
        supabase.removeChannel(channel);
      } catch {
        // Best effort cleanup only.
      }
    };
  }, [id, loadTicket]);

  const onRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await loadTicket();
    } finally {
      setRefreshing(false);
    }
  }, [loadTicket]);

  // Scroll to bottom when messages update
  useEffect(() => {
    if (messages.length > 0) {
      const t = setTimeout(() => scrollViewRef.current?.scrollToEnd({ animated: true }), 150);
      return () => clearTimeout(t);
    }
  }, [messages.length]);

  const isAssistantMode = ticket?.handling_mode === "assistant";

  const handoffToHuman = async () => {
    if (!id) return;
    try {
      await api.post(`${SUPPORT_TICKETS_API_PREFIX}/${id}/handoff`, {});
      await loadTicket();
      alertAfterSheetsHidden(st("handoffTitle"), st("handoffBody"));
    } catch (e) {
      alertAfterSheetsHidden(st("sendFailedTitle"), e instanceof Error ? e.message : st("sendReplyFallback"));
    }
  };

  const resolveViaAssistant = async () => {
    if (!id) return;
    try {
      const res = await api.post(`${SUPPORT_TICKETS_API_PREFIX}/${id}/assistant-resolve`, {});
      if (res.error) {
        alertAfterSheetsHidden(
          st("sendFailedTitle"),
          typeof res.error === "string" ? res.error : res.error.message || st("sendReplyFallback"),
        );
        return;
      }
      await loadTicket();
    } catch (e) {
      alertAfterSheetsHidden(st("sendFailedTitle"), e instanceof Error ? e.message : st("sendReplyFallback"));
    }
  };

  const handleReply = async () => {
    const msg = reply.trim();
    if ((!msg && pendingAttachments.length === 0) || !id) return;
    if (isAssistantMode && pendingAttachments.length > 0) {
      alertAfterSheetsHidden(st("uploadFailedTitle"), st("attachmentsAfterHuman"));
      return;
    }
    const attachmentsToSend = isAssistantMode ? [] : pendingAttachments;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    setSending(true);
    try {
      if (isAssistantMode && msg) {
        const localMessage: Message = {
          id: `local-${Date.now()}`,
          message: msg,
          is_internal: false,
          created_at: new Date().toISOString(),
          user_id: user?.id ?? "",
          author_name: st("you"),
          is_mine: true,
        };
        setMessages((prev) => [...prev, localMessage]);
        setReply("");
        setPendingAttachments([]);
        invalidateSupportTicketsListCache();
        trackSupportTicketReply(id);
        await runAssistantStream("follow_up", msg);
        return;
      }
      const res = await api.post(`${SUPPORT_TICKETS_API_PREFIX}/${id}/messages`, {
        message: msg,
        attachments: attachmentsToSend,
      }) as { data?: unknown; error?: { message?: string } };
      if (res.error) {
        const errMsg = typeof res.error === "string" ? res.error : (res.error?.message ?? st("sendReplyFallback"));
        setSending(false);
        alertAfterSheetsHidden(st("sendFailedTitle"), errMsg);
        return;
      }
      setReply("");
      setPendingAttachments([]);
      const payload = res.data as { message?: Message; assistantMessage?: Message } | null | undefined;
      const sentMessage = payload?.message;
      const localMessage: Message = {
        id: sentMessage?.id ?? `local-${Date.now()}`,
        message: sentMessage?.message ?? (msg || (attachmentsToSend.length ? st("attachmentOnlyMessage") : "")),
        is_internal: false,
        created_at: sentMessage?.created_at ?? new Date().toISOString(),
        user_id: sentMessage?.user_id ?? user?.id ?? "",
        author_name: st("you"),
        is_mine: true,
        attachments: sentMessage?.attachments ?? attachmentsToSend,
      };
      setMessages((prev) => {
        let next = prev.some((m) => m.id === localMessage.id) ? prev : [...prev, localMessage];
        const assistantRow = payload?.assistantMessage;
        if (assistantRow && !next.some((m) => m.id === assistantRow.id)) {
          next = [
            ...next,
            {
              ...assistantRow,
              author_kind: "assistant",
              author_name: st("assistantName"),
              is_mine: false,
            },
          ];
        }
        return next;
      });
      invalidateSupportTicketsListCache();
      trackSupportTicketReply(id);
      await loadTicket();
    } catch (e) {
      alertAfterSheetsHidden(st("errorTitle"), e instanceof Error ? e.message : st("sendReplyFallback"));
    } finally {
      setSending(false);
    }
  };

  const attachImage = async () => {
    if (!id || uploadingAttachment || pendingAttachments.length >= 6) return;
    setUploadingAttachment(true);
    try {
      const result = await launchImageLibraryWithPermission(
        {
          mediaTypes: ImagePicker.MediaTypeOptions.Images,
          quality: 0.85,
        },
        PERMISSION_COPY.photosAttach,
      );
      if (!result) return;
      if (result.canceled || !result.assets?.[0]) return;
      const asset = result.assets[0];
      const formData = new FormData();
      await appendUploadFile(formData, "files", {
        uri: asset.uri,
        name: asset.fileName || "support-image.jpg",
        type: asset.mimeType || "image/jpeg",
      });
      const res = await api.fetch<{ attachments?: SupportAttachment[] }>(
        `${SUPPORT_TICKETS_API_PREFIX}/${id}/upload`,
        { method: "POST", body: formData },
      ) as { data?: { attachments?: SupportAttachment[] }; error?: { message?: string } | string };
      if (res.error) {
        const msg = typeof res.error === "string" ? res.error : res.error.message || st("uploadFailedFallback");
        alertAfterSheetsHidden(st("uploadFailedTitle"), msg);
        return;
      }
      const attachments = res.data?.attachments ?? [];
      setPendingAttachments((prev) => [...prev, ...attachments].slice(0, 6));
    } catch (e) {
      alertAfterSheetsHidden(st("uploadFailedTitle"), e instanceof Error ? e.message : st("uploadFailedFallback"));
    } finally {
      setUploadingAttachment(false);
    }
  };

  const openAttachment = (attachment: SupportAttachment) => {
    openUrlAfterSheetsHidden(attachment.url).catch(() => alertAfterSheetsHidden(st("openFailedTitle")));
  };

  const submitCsat = async () => {
    if (!id || !csatScore) return;
    const wasFirstSubmit = typeof ticket?.csat_score !== "number";
    setSubmittingCsat(true);
    try {
      const res = await api.post(`${SUPPORT_TICKETS_API_PREFIX}/${id}/csat`, {
        score: csatScore,
        comment: csatComment.trim() || null,
      }) as { error?: { message?: string } | string };
      if (res.error) {
        alertAfterSheetsHidden(st("csatSubmitFailedTitle"), typeof res.error === "string" ? res.error : res.error.message || st("csatSubmitFailedFallback"));
        return;
      }
      invalidateSupportTicketsListCache();
      alertAfterSheetsHidden(
        st("csatThanksTitle"),
        wasFirstSubmit
          ? st("csatSavedClosed")
          : st("csatUpdated"),
      );
      setCsatExpanded(false);
      await loadTicket();
      setTimeout(() => scrollViewRef.current?.scrollTo({ y: 0, animated: true }), 200);
    } catch (e) {
      alertAfterSheetsHidden(st("csatSubmitFailedTitle"), e instanceof Error ? e.message : st("csatSubmitFailedFallback"));
    } finally {
      setSubmittingCsat(false);
    }
  };

  if (!id) {
    return (
      <ScreenContainer>
        <ScreenHeader title={st("ticketTitle")} onBack={() => router.back()} />
        <View style={twStyle("flex-1 items-center justify-center")}>
          <Text style={twStyle("text-gray-500")}>{st("invalidTicket")}</Text>
        </View>
      </ScreenContainer>
    );
  }

  if (loading && !ticket) {
    return (
      <ScreenContainer scrollable={false}>
        <ScreenHeader title={st("ticketTitle")} onBack={() => router.back()} />
        <View style={twStyle("flex-1 items-center justify-center")}>
          <ActivityIndicator size="large" color="#6366f1" />
        </View>
      </ScreenContainer>
    );
  }

  if (!ticket) {
    return (
      <ScreenContainer>
        <ScreenHeader title={st("ticketTitle")} onBack={() => router.back()} />
        <View style={twStyle("flex-1 justify-center px-4")}>
          {loadError ? (
            <ErrorState message={loadError} onRetry={loadTicket} />
          ) : (
            <>
              <Text style={twStyle("text-gray-500 text-center")}>{st("ticketNotFound")}</Text>
              <TouchableOpacity
                onPress={() => router.back()}
                style={twStyle("mt-4")}
                accessibilityLabel={st("backToListA11y")}
                accessibilityRole="button"
              >
                <Text style={twStyle("text-indigo-600 font-medium")}>{st("backToList")}</Text>
              </TouchableOpacity>
            </>
          )}
        </View>
      </ScreenContainer>
    );
  }

  const canReply = ticket.status !== "closed" && ticket.status !== "resolved";

  return (
    <ScreenContainer keyboardAvoiding={false} scrollable={false}>
      <ScreenHeader title={ticket.ticket_number} onBack={() => router.back()} />
      <KeyboardAwareScrollView
        ref={scrollViewRef}
        style={twStyle("flex-1")}
        contentContainerStyle={{ paddingBottom: 24 }}
        bottomOffset={16}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        showsVerticalScrollIndicator={false}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} />}
      >
          <View style={twStyle("px-2 pt-2")}>
            <View style={twStyle("mb-3 flex-row items-center justify-between")}>
              <View style={twStyle(`rounded-full px-2 py-1 ${statusColor(ticket.status)}`)}>
                <Text style={twStyle("text-xs font-medium text-gray-800")}>
                  {statusLabel(ticket.status)}
                </Text>
              </View>
              <Text style={twStyle("text-xs text-gray-500")}>
                {formatDateSafe(ticket.created_at, st("emptyValue"))}
              </Text>
            </View>
            <Text style={twStyle("text-lg font-semibold text-gray-900 mb-2")}>{ticket.subject}</Text>
            <Text style={twStyle("mb-4 text-xs text-gray-500")}>
              {ticket.category
                ? st("categoryPriority", {
                    category: labelForSupportTicketCategoryI18n(String(ticket.category), t),
                    priority: priorityLabel(ticket.priority),
                  })
                : st("priorityOnly", { priority: priorityLabel(ticket.priority) })}
            </Text>
            {ticket.support_context_type ? (
              <Text style={twStyle("mb-4 text-xs text-gray-600")}>
                {ticket.support_context_label
                  ? st("aboutContextWithLabel", {
                      context: contextLabel(ticket.support_context_type),
                      label: ticket.support_context_label,
                    })
                  : st("aboutContext", { context: contextLabel(ticket.support_context_type) })}
              </Text>
            ) : null}

            {isAssistantMode ? (
              <Text style={twStyle("mb-3 text-xs text-amber-800")}>{st("aiDisclaimer")}</Text>
            ) : null}

            {messages.map((m) => {
              const isOwn = m.is_mine ?? (m.user_id === user?.id);
              const isAssistant = m.author_kind === "assistant";
              const isStaffReply = !isOwn && !isAssistant && m.author_kind === "staff";
              const authorLabel = isOwn
                ? st("you")
                : isAssistant
                  ? st("assistantName")
                  : (m.author_name ?? st("supportTeam"));
              const showSupportChip =
                isStaffReply && authorLabel !== "Support Team" && authorLabel !== st("supportTeam");
              const initials = isOwn ? st("youInitials") : authorLabel.split(" ").map((w) => w[0]).join("").slice(0, 2).toUpperCase();
              const attachments = Array.isArray(m.attachments) ? m.attachments : [];
              return (
                <View
                  key={m.id}
                  style={{
                    marginBottom: 10,
                    alignItems: isOwn ? "flex-end" : "flex-start",
                  }}
                >
                  {!isOwn && (
                    <View style={{ flexDirection: "row", alignItems: "center", marginBottom: 3, gap: 4 }}>
                      <View style={{ width: 20, height: 20, borderRadius: 10, backgroundColor: Colors.primary, alignItems: "center", justifyContent: "center" }}>
                        <Text style={{ color: "#fff", fontSize: 9, fontWeight: "700" }}>{initials}</Text>
                      </View>
                      <Text style={{ fontSize: 11, color: Colors.gray[500], fontWeight: "600" }}>{authorLabel}</Text>
                      {showSupportChip ? (
                        <Text style={{ marginStart: 6, overflow: "hidden", borderRadius: 9999, backgroundColor: "#EFF6FF", paddingHorizontal: 6, paddingVertical: 1, fontSize: 10, fontWeight: "600", color: "#1D4ED8" }}>
                          {st("supportTeam")}
                        </Text>
                      ) : null}
                    </View>
                  )}
                  <View
                    style={{
                      maxWidth: "80%",
                      borderRadius: 16,
                      borderBottomRightRadius: isOwn ? 4 : 16,
                      borderBottomLeftRadius: isOwn ? 16 : 4,
                      paddingHorizontal: 14,
                      paddingVertical: 10,
                      backgroundColor: isOwn ? Colors.primary : "#F3F4F6",
                    }}
                  >
                    <LinkifiedMessageText
                      text={m.message || (isAssistant ? st("assistantTyping") : "")}
                      style={{ fontSize: 14, color: isOwn ? "#fff" : "#111827", lineHeight: 20 }}
                      linkStyle={isOwn ? { color: "#fff", textDecorationLine: "underline" } : undefined}
                      onOpenError={() => alertAfterSheetsHidden(st("openFailedTitle"))}
                    />
                    {attachments.length > 0 && (
                      <View style={{ marginTop: 8, gap: 6 }}>
                        {attachments.map((attachment, index) => {
                          const isImage = Boolean(attachment.type?.startsWith("image/") || /\.(png|jpe?g|webp|gif)$/i.test(attachment.url));
                          return (
                            <TouchableOpacity
                              key={`${m.id}-att-${index}`}
                              onPress={() => openAttachment(attachment)}
                              style={{
                                overflow: "hidden",
                                borderRadius: 10,
                                backgroundColor: isOwn ? "rgba(255,255,255,0.16)" : "#E5E7EB",
                              }}
                              accessibilityRole="button"
                            >
                              {isImage ? (
                                <Image source={{ uri: attachment.url }} style={{ height: 120, width: 220 }} resizeMode="cover" />
                              ) : null}
                              <Text
                                numberOfLines={1}
                                style={{
                                  paddingHorizontal: 10,
                                  paddingVertical: 8,
                                  fontSize: 12,
                                  fontWeight: "600",
                                  color: isOwn ? "#fff" : Colors.gray[700],
                                }}
                              >
                                📎 {attachment.name || st("attachmentFallback", { index: index + 1 })}
                              </Text>
                            </TouchableOpacity>
                          );
                        })}
                      </View>
                    )}
                    <Text style={{ marginTop: 4, fontSize: 10, color: isOwn ? "rgba(255,255,255,0.65)" : "#9CA3AF", textAlign: isOwn ? "right" : "left" }}>
                      {formatDateTimeSafe(m.created_at, st("emptyValue"))}
                    </Text>
                  </View>
                </View>
              );
            })}

            {messages.length === 0 ? (
              <Text style={twStyle("mt-3 mb-1 text-center text-sm text-gray-500")}>
                {st("emptyThread")}
              </Text>
            ) : null}

            {canReply && isAssistantMode ? (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 12, marginBottom: 8 }}>
                <TouchableOpacity
                  onPress={() => void handoffToHuman()}
                  style={{
                    borderRadius: 10,
                    borderWidth: 1,
                    borderColor: Colors.gray[300],
                    paddingHorizontal: 12,
                    paddingVertical: 8,
                  }}
                  accessibilityRole="button"
                >
                  <Text style={{ fontSize: 13, fontWeight: "600", color: Colors.gray[800] }}>{st("talkToPerson")}</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  onPress={() => void resolveViaAssistant()}
                  style={{
                    borderRadius: 10,
                    borderWidth: 1,
                    borderColor: Colors.gray[200],
                    backgroundColor: Colors.gray[50],
                    paddingHorizontal: 12,
                    paddingVertical: 8,
                  }}
                  accessibilityRole="button"
                >
                  <Text style={{ fontSize: 13, fontWeight: "600", color: Colors.gray[800] }}>{st("didThisHelp")}</Text>
                </TouchableOpacity>
              </View>
            ) : null}

            {canReply && (
              <View style={twStyle("mt-4")}>
                <Text style={twStyle("mb-2 text-sm font-medium text-gray-700")}>{st("addReply")}</Text>
                <TextInput
                  style={twStyle("mb-3 min-h-[100px] rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-base text-gray-900")}
                  placeholder={st("messagePlaceholder")}
                  placeholderTextColor="#9ca3af"
                  value={reply}
                  onChangeText={setReply}
                  multiline
                  editable={!sending}
                />
                {pendingAttachments.length > 0 && (
                  <View style={{ marginBottom: 10, gap: 6 }}>
                    {pendingAttachments.map((attachment, index) => (
                      <View
                        key={`${attachment.url}-${index}`}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                          borderRadius: 10,
                          backgroundColor: Colors.gray[100],
                          paddingHorizontal: 10,
                          paddingVertical: 8,
                        }}
                      >
                        <Text numberOfLines={1} style={{ flex: 1, marginEnd: 8, fontSize: 12, color: Colors.gray[700] }}>
                          {attachment.name || st("attachmentFallback", { index: index + 1 })}
                        </Text>
                        <TouchableOpacity
                          onPress={() => setPendingAttachments((prev) => prev.filter((_, i) => i !== index))}
                          accessibilityRole="button"
                        >
                          <Text style={{ fontSize: 12, fontWeight: "700", color: "#DC2626" }}>{st("remove")}</Text>
                        </TouchableOpacity>
                      </View>
                    ))}
                  </View>
                )}
                {!isAssistantMode ? (
                  <TouchableOpacity
                    onPress={attachImage}
                    disabled={sending || uploadingAttachment || pendingAttachments.length >= 6}
                    style={twStyle("mb-3 rounded-xl border border-gray-200 py-3 items-center")}
                    accessibilityRole="button"
                  >
                    {uploadingAttachment ? (
                      <ActivityIndicator size="small" color={Colors.primary} />
                    ) : (
                      <Text style={twStyle("text-indigo-600 font-semibold")}>{st("attachImage")}</Text>
                    )}
                  </TouchableOpacity>
                ) : null}
                <ActionButton
                  label={sending ? st("sending") : st("sendReply")}
                  onPress={handleReply}
                  fullWidth
                  disabled={
                    sending ||
                    (!reply.trim() && (isAssistantMode ? true : pendingAttachments.length === 0))
                  }
                />
              </View>
            )}

            {(ticket.status === "closed" || ticket.status === "resolved") && (
              <View style={twStyle("mt-6 border-t border-gray-100 pt-4")}>
                <TouchableOpacity
                  onPress={() => setCsatExpanded((prev) => !prev)}
                  style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginBottom: csatExpanded ? 12 : 0 }}
                  accessibilityRole="button"
                  accessibilityState={{ expanded: csatExpanded }}
                >
                  <Text style={twStyle("text-sm font-medium text-gray-700")}>
                    {typeof ticket.csat_score === "number" && !csatExpanded
                      ? st("thanksFeedback")
                      : typeof ticket.csat_score === "number"
                        ? st("updateYourRating")
                        : st("rateExperience")}
                  </Text>
                  <Text style={twStyle("text-xs font-semibold text-indigo-600")}>
                    {csatExpanded ? st("hide") : typeof ticket.csat_score === "number" ? st("update") : st("show")}
                  </Text>
                </TouchableOpacity>
                {csatExpanded ? (
                  <>
                    <View style={{ flexDirection: "row", gap: 8, marginBottom: 10 }}>
                      {[1, 2, 3, 4, 5].map((score) => (
                        <TouchableOpacity
                          key={score}
                          onPress={() => setCsatScore(score)}
                          style={{
                            minWidth: 44,
                            borderRadius: 12,
                            borderWidth: 1,
                            borderColor: csatScore === score ? Colors.primary : Colors.gray[200],
                            backgroundColor: csatScore === score ? Colors.primary : "#fff",
                            paddingVertical: 10,
                            alignItems: "center",
                          }}
                          accessibilityRole="button"
                          accessibilityState={{ selected: csatScore === score }}
                        >
                          <Text style={{ fontWeight: "700", color: csatScore === score ? "#fff" : Colors.gray[700] }}>{score}</Text>
                        </TouchableOpacity>
                      ))}
                    </View>
                    <TextInput
                      style={twStyle("mb-3 min-h-[72px] rounded-xl border border-gray-200 px-4 py-3 text-base text-gray-900")}
                      placeholder={st("optionalCommentPlaceholder")}
                      placeholderTextColor="#9ca3af"
                      value={csatComment}
                      onChangeText={setCsatComment}
                      multiline
                      maxLength={1000}
                    />
                    <ActionButton
                      label={
                        submittingCsat
                          ? st("submitting")
                          : typeof ticket.csat_score === "number"
                            ? st("saveRating")
                            : st("submitRating")
                      }
                      onPress={submitCsat}
                      fullWidth
                      disabled={!csatScore || submittingCsat}
                    />
                  </>
                ) : typeof ticket.csat_score === "number" ? (
                  <View>
                    <Text style={twStyle("text-sm font-semibold text-gray-700")}>
                      {ticket.csat_comment
                        ? st("yourRatingWithComment", { score: ticket.csat_score, comment: ticket.csat_comment })
                        : st("yourRating", { score: ticket.csat_score })}
                    </Text>
                    <Text
                      style={twStyle(
                        "mt-2 rounded-xl border border-emerald-100 bg-emerald-50 px-3 py-2 text-sm text-emerald-700",
                      )}
                    >
                      {st("csatClosedBanner")}
                    </Text>
                  </View>
                ) : null}
                <Text style={twStyle("mt-4 text-sm text-gray-500")}>
                  {st("closedNote", { status: statusLabel(ticket.status) })}
                </Text>
              </View>
            )}
          </View>
      </KeyboardAwareScrollView>
    </ScreenContainer>
  );
}
