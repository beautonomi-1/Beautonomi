import { useState, useCallback, useId, useRef, useEffect } from "react";
import { View, Text, TextInput, TouchableOpacity, FlatList, Keyboard, Platform, ActivityIndicator, Modal, Pressable, ScrollView, InteractionManager, type NativeSyntheticEvent, type NativeScrollEvent } from "react-native";
import Animated, { useAnimatedStyle } from "react-native-reanimated";
import { useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import { AppKeyboardAvoidingView as KeyboardAvoidingView } from "@/components/AppKeyboardAvoidingView";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useRestorableScreenOverlay } from "@/hooks/useRestorableScreenOverlay";
import { openUrlAfterSheetsHidden, actionSheetAfterSheetsHidden, alertAfterSheetsHidden, navigateAfterSheetHidden, runNativeUiAfterSheetsHidden } from "@/lib/after-modal-settled";
import { cancelPendingCoordinatorRestore } from "@/lib/sheet-coordinator";
import { Ionicons } from "@expo/vector-icons";
import * as Clipboard from "expo-clipboard";
import { useApi, useApiPost, useApiMutation } from "@/hooks/useApi";
import { useResponsive } from "@/hooks/useResponsive";
import { ScreenHeader } from "@/components/ui/ScreenHeader";
import { VerifiedBadge } from "@/components/ui/VerifiedBadge";
import { LoadingState } from "@/components/ui/LoadingState";
import { ErrorState } from "@/components/ui/ErrorState";
import { CustomOfferSheet } from "@/components/CustomOfferSheet";
import { formatTime, formatCurrency } from "@/lib/format";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { supabase } from "@/lib/supabase/client";
import { Colors } from "@/constants/colors";
import * as Haptics from "expo-haptics";
import { twStyle } from "@/lib/twStyle";
import { setActiveMessagingConversationId } from "@/lib/active-messaging-context";
import { chatFlatListPerf } from "@/lib/flatListPerformance";
import { useUserBlocks } from "@/hooks/useUserBlocks";
import { useTranslation } from "@beautonomi/i18n";
import { useSocialCapability, useSafetySettings } from "@/hooks/useSafetySettings";
import { ContentReportSheet } from "@/components/safety/ContentReportSheet";
import { CustomOfferCard } from "@beautonomi/ui/native";
import { Image } from "expo-image";
import * as ImagePicker from "expo-image-picker";
import * as DocumentPicker from "expo-document-picker";
import { api } from "@/lib/api-client";
import { invalidateApiCacheForPath } from "@/lib/api-response-cache";
import { emitChatBadgeRefresh, emitNotificationBadgeRefresh } from "@/lib/notification-badge-events";
import { useNotificationsCount } from "@/providers/NotificationsCountContext";
import { appendUploadFile } from "@/lib/form-data-file";
import { pushInAppBrowser } from "@/lib/in-app-web";
import {
  launchCameraWithPermission,
  launchImageLibraryWithPermission,
  PERMISSION_COPY,
} from "@/lib/native-permissions";
import { nextRealtimeTopic } from "@/lib/supabase/realtime-topic";
import { isPlanGateErrorCode, showPlanGateAlert } from "@/lib/plan-gate";

interface CustomOfferAttachment {
  type: "custom_offer";
  offer_id?: string;
  booking_id?: string | null;
  price?: number;
  currency?: string;
  duration_minutes?: number;
  preferred_start_at?: string | null;
  withdrawn?: boolean;
  expired?: boolean;
  status?: string;
}

interface ProviderOfferDetail {
  id: string;
  status: string;
  booking_id?: string | null;
  price?: number;
  currency?: string;
  duration_minutes?: number;
  expiration_at?: string | null;
  notes?: string | null;
  travel_fee?: number | null;
  request?: {
    service_name?: string | null;
    description?: string | null;
    location_type?: string | null;
    preferred_start_at?: string | null;
    address_line1?: string | null;
    address_line2?: string | null;
    address_city?: string | null;
    address_state?: string | null;
    address_postal_code?: string | null;
  } | null;
}

/** Files from /api/me/messages/upload or legacy URLs in JSON */
interface FileLikeAttachment {
  url?: string;
  type?: string;
  name?: string;
  size?: number;
  expired?: boolean;
}

interface MessageReplyTo {
  id: string;
  sender_id: string;
  sender_name: string;
  content_preview: string;
}

interface Message {
  id: string;
  content: string;
  sender_type: "provider" | "customer";
  created_at: string;
  read_at: string | null;
  attachments?: (CustomOfferAttachment | FileLikeAttachment | { type?: string })[];
  reply_to_message_id?: string | null;
  reply_to?: MessageReplyTo | null;
}

/** Supabase Realtime `payload.new` for `public.messages` (fields used in this screen). */
interface RealtimeMessageRow {
  id?: string;
  content?: string | null;
  sender_role?: string | null;
  created_at?: string;
  read_at?: string | null;
  attachments?: unknown;
  reply_to_message_id?: string | null;
}

function isImageMime(t?: string) {
  return typeof t === "string" && t.startsWith("image/");
}
function isVideoMime(t?: string) {
  return typeof t === "string" && t.startsWith("video/");
}

function fileLikeAttachments(attachments: Message["attachments"]): FileLikeAttachment[] {
  if (!Array.isArray(attachments)) return [];
  return attachments.filter((a): a is FileLikeAttachment => {
    if (!a || typeof a !== "object") return false;
    const t = (a as { type?: string }).type;
    if (t === "custom_offer" || t === "custom_request" || t === "custom_offer_paid") return false;
    return true;
  }) as FileLikeAttachment[];
}

interface ConversationDetail {
  id: string;
  customer_id?: string;
  customer_name: string;
  customer_avatar_url: string | null;
  customer_identity_verified?: boolean | null;
  customer_phone?: string | null;
  customer_email?: string | null;
  unread_count_provider?: number;
  is_pinned?: boolean;
  messages: Message[];
}

export default function ChatScreen() {
  const router = useRouter();
  const { t } = useTranslation();
  const mt = (key: string, opts?: Record<string, unknown>) =>
    t(`provider.mobile.screens.messagingThread.${key}`, opts) as string;
  const { confirmBlockUser } = useUserBlocks();
  const { screenPadding } = useResponsive();
  const insets = useSafeAreaInsets();
  const { id } = useLocalSearchParams<{ id: string }>();
  const conversationId = typeof id === "string" ? id : Array.isArray(id) ? id[0] : undefined;
  const { adjustChatUnreadCount } = useNotificationsCount();
  const directMessaging = useSocialCapability("direct_message");
  const { settings: safetySettings } = useSafetySettings();
  const canSendMessages = directMessaging.allowed && !safetySettings.restricted_mode;

  const [message, setMessage] = useState("");
  const [showCustomOfferSheet, setShowCustomOfferSheet] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [offerDetailVisible, setOfferDetailVisible] = useState(false);
  const [offerDetailLoading, setOfferDetailLoading] = useState(false);
  const [offerDetailData, setOfferDetailData] = useState<ProviderOfferDetail | null>(null);
  const messagingOverlayRestoreRef = useRef({
    offerDetailVisible: false,
    offerDetailData: null as ProviderOfferDetail | null,
  });
  const messagingOverlaySnapshotRef = useRef(messagingOverlayRestoreRef.current);
  messagingOverlaySnapshotRef.current = {
    offerDetailVisible,
    offerDetailData,
  };
  const messagingOverlayId = `messaging-overlay:${useId()}`;
  useRestorableScreenOverlay(
    messagingOverlayId,
    offerDetailVisible,
    () => {
      messagingOverlayRestoreRef.current = { ...messagingOverlaySnapshotRef.current };
      setOfferDetailVisible(false);
    },
    () => {
      const snap = messagingOverlayRestoreRef.current;
      setOfferDetailVisible(snap.offerDetailVisible);
      setOfferDetailData(snap.offerDetailData);
    },
  );
  const flatListRef = useRef<FlatList>(null);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  // Tracks whether the list is pinned near the latest message, so incoming
  // messages / keyboard-open only auto-scroll when the user is already at the
  // bottom (WhatsApp-style) instead of yanking them out of older history.
  const isNearBottomRef = useRef(true);
  const { progress: keyboardProgress } = useReanimatedKeyboardAnimation();
  const composerBottomStyle = useAnimatedStyle(() => ({
    paddingBottom: 8 + insets.bottom * (1 - keyboardProgress.value),
  }));
  // §UI-audit 2026-04: `initialScrollDone` used to be a module-level
  // mutable object shared across every mount, so switching between two
  // threads with the same message count never re-ran scroll-to-bottom.
  // It is now a per-mount ref that resets whenever `conversationId`
  // changes, together with the `scrollKey` trick that re-runs the
  // scroll effect on thread change even if the length is identical.
  const initialScrollDoneRef = useRef(false);
  const initialScrollIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const {
    data: conversation,
    loading,
    error: conversationError,
    refresh,
  } = useApi<ConversationDetail>(`/api/provider/conversations/${conversationId}`, {
    enabled: !!conversationId,
    staleTimeMs: 0,
  });
  const prevLoadingRef = useRef(true);
  const { execute: sendMessage, loading: sending } = useApiPost<any, any>(
    `/api/provider/conversations/${conversationId ?? ""}/messages`
  );
  const { execute: markRead } = useApiMutation("post");
  const { execute: retractOffer } = useApiMutation("post");
  const { execute: deleteConv } = useApiMutation("delete");

  const [realtimeMessages, setRealtimeMessages] = useState<Message[]>([]);
  const [optimisticMessage, setOptimisticMessage] = useState<Message | null>(null);
  const [replyingTo, setReplyingTo] = useState<Message | null>(null);
  const [reportMessageId, setReportMessageId] = useState<string | null>(null);
  const reportMessageRestoreRef = useRef<string | null>(null);
  const reportMessageSnapshotRef = useRef(reportMessageId);
  reportMessageSnapshotRef.current = reportMessageId;
  const messagingReportOverlayId = `messaging-report-overlay:${useId()}`;
  useRestorableScreenOverlay(
    messagingReportOverlayId,
    reportMessageId != null,
    () => {
      reportMessageRestoreRef.current = reportMessageSnapshotRef.current;
      setReportMessageId(null);
    },
    () => {
      setReportMessageId(reportMessageRestoreRef.current);
    },
  );

  const openMessageActions = useCallback(
    (msg: Message) => {
      alertAfterSheetsHidden(t("customer.chatScreen.messageActionsTitle"), undefined, [
        {
          text: t("customer.chatScreen.replyToMessage"),
          onPress: () => setReplyingTo(msg),
        },
        {
          text: t("customer.contentReport.reportMessage"),
          style: "destructive",
          onPress: () => setReportMessageId(msg.id),
        },
        { text: t("common.cancel"), style: "cancel" },
      ]);
    },
    [t],
  );
  const fromConv = conversation?.messages ?? [];
  const convIds = new Set(fromConv.map((m) => m.id));
  const fromRealtime = realtimeMessages.filter((m) => !convIds.has(m.id));
  const combined = [...fromConv, ...fromRealtime];
  if (optimisticMessage && !combined.some((m) => m.id === optimisticMessage.id))
    combined.push(optimisticMessage);
  const allMessages = combined.sort(
    (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
  );

  useEffect(() => {
    setActiveMessagingConversationId(conversationId ?? null);
    return () => setActiveMessagingConversationId(null);
  }, [conversationId]);

  useEffect(() => {
    setReplyingTo(null);
  }, [conversationId]);

  const getMessagePreviewText = useCallback((msg: Message): string => {
    const text = (msg.content || "").trim();
    if (text) return text.length > 120 ? `${text.slice(0, 120)}…` : text;
    const att = msg.attachments?.[0] as { type?: string; name?: string } | undefined;
    if (!att) return "";
    if (att.type === "custom_offer") return mt("previewCustomOffer");
    if (att.type === "custom_request") return mt("previewCustomRequest");
    if (att.type === "custom_offer_paid") return mt("previewPaymentReceived");
    if (att.type?.startsWith("image/")) return mt("previewPhoto");
    if (att.type?.startsWith("video/")) return mt("previewVideo");
    return att.name || mt("previewAttachment");
  }, [t]);

  const resolveReplyTo = useCallback(
    (msg: Message): MessageReplyTo | null => {
      if (msg.reply_to) return msg.reply_to;
      const parentId = msg.reply_to_message_id;
      if (!parentId) return null;
      const parent = allMessages.find((m) => m.id === parentId);
      if (!parent) return null;
      return {
        id: parent.id,
        sender_id: parent.sender_type === "provider" ? "provider" : "customer",
        sender_name:
          parent.sender_type === "provider"
            ? mt("you")
            : conversation?.customer_name || mt("customerFallback"),
        content_preview: getMessagePreviewText(parent),
      };
    },
    [allMessages, conversation?.customer_name, getMessagePreviewText],
  );

  const refreshRef = useRef(refresh);
  const markReadRef = useRef(markRead);
  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);
  useEffect(() => {
    markReadRef.current = markRead;
  }, [markRead]);

  // §Provider-audit 2026-04 (round 6): mark-read dependencies previously
  // included the whole `conversation` object, which re-references on every
  // refresh (realtime update, manual refresh). That caused a mark-read
  // POST storm — one per refresh — and a race with realtime inserts. We
  // now fire exactly once per thread open (per conversationId).
  const markedReadRef = useRef<string | null>(null);
  useEffect(() => {
    if (!conversationId) return;
    if (markedReadRef.current === conversationId) return;
    markedReadRef.current = conversationId;
    const unread = Number(conversation?.unread_count_provider ?? 0);
    if (unread > 0) {
      adjustChatUnreadCount(-unread);
    }
    invalidateApiCacheForPath("/api/provider/conversations");
    void markReadRef
      .current(`/api/provider/conversations/${conversationId}/mark-read`, {})
      .then(() => {
        emitChatBadgeRefresh();
      })
      .catch(() => {});
    api
      .post("/api/provider/notifications/mark-related-read", { conversation_id: conversationId })
      .then(() => emitNotificationBadgeRefresh())
      .catch(() => {});
  }, [conversationId, conversation?.unread_count_provider, adjustChatUnreadCount]);

  useEffect(() => {
    markedReadRef.current = null;
  }, [conversationId]);

  // Reset the "first scroll" flag whenever we switch threads so the
  // initial scroll-to-bottom runs again for the new conversation even
  // if its message count happens to equal the previous one.
  useEffect(() => {
    initialScrollDoneRef.current = false;
    prevLoadingRef.current = true;
    if (initialScrollIdleTimerRef.current) {
      clearTimeout(initialScrollIdleTimerRef.current);
      initialScrollIdleTimerRef.current = null;
    }
  }, [conversationId]);

  const bumpScrollToLatestForOpenThread = useCallback(() => {
    if (allMessages.length === 0 || initialScrollDoneRef.current) return;
    const run = () => flatListRef.current?.scrollToEnd({ animated: false });
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        run();
        InteractionManager.runAfterInteractions(() => {
          run();
        });
      });
    });
    if (initialScrollIdleTimerRef.current) clearTimeout(initialScrollIdleTimerRef.current);
    initialScrollIdleTimerRef.current = setTimeout(() => {
      initialScrollIdleTimerRef.current = null;
      initialScrollDoneRef.current = true;
    }, 450);
  }, [allMessages.length]);

  // After the conversation payload lands, nudge scroll even if the first
  // onContentSizeChange fired with incomplete row heights (images, etc.).
  useEffect(() => {
    if (prevLoadingRef.current && !loading && allMessages.length > 0) {
      bumpScrollToLatestForOpenThread();
    }
    prevLoadingRef.current = loading;
  }, [loading, allMessages.length, bumpScrollToLatestForOpenThread]);

  // Keep the latest message visible when the keyboard opens (WhatsApp-style),
  // but only when the user is already pinned to the bottom so we never pull
  // them out of older history they're reading.
  useEffect(() => {
    const showEvent = Platform.OS === "ios" ? "keyboardWillShow" : "keyboardDidShow";
    const sub = Keyboard.addListener(showEvent, () => {
      if (!isNearBottomRef.current) return;
      requestAnimationFrame(() => flatListRef.current?.scrollToEnd({ animated: true }));
    });
    return () => sub.remove();
  }, []);

  // Supabase Realtime: live incoming messages and read receipt updates.
  // Single `postgres_changes` binding (event: "*") — registering multiple `.on`
  // postgres_callbacks then `.subscribe()` can throw "cannot add ... after subscribe()"
  // on some RN / Realtime timing paths; one handler avoids that class of bug.
  useEffect(() => {
    if (!conversationId) return;
    setRealtimeMessages([]);
    const topic = nextRealtimeTopic(`provider-messages:${conversationId}`);
    const channel = supabase
      .channel(topic)
      .on(
        "postgres_changes",
        {
          event: "*",
          schema: "public",
          table: "messages",
          filter: `conversation_id=eq.${conversationId}`,
        },
        (payload) => {
          const ev = (payload as { eventType?: string }).eventType;
          if (ev === "INSERT") {
            const m = payload.new as RealtimeMessageRow;
            if (!m.id || !m.created_at) return;
            const rowId = m.id;
            const rowCreatedAt = m.created_at;
            const incomingContent = (m.content ?? "").trim();
            // Drop the pending optimistic message when the real DB row arrives
            // for the same content, so the user never sees a duplicate flash.
            setOptimisticMessage((prev) => {
              if (!prev) return prev;
              if (m.sender_role !== "customer" && (prev.content ?? "").trim() === incomingContent) {
                return null;
              }
              return prev;
            });
            setRealtimeMessages((prev) => {
              if (prev.some((p) => p.id === rowId)) return prev;
              const att = Array.isArray(m.attachments) ? m.attachments : [];
              return [
                ...prev,
                {
                  id: rowId,
                  content: m.content ?? "",
                  sender_type: (m.sender_role === "customer" ? "customer" : "provider") as "provider" | "customer",
                  created_at: rowCreatedAt,
                  read_at: m.read_at ?? null,
                  attachments: att as Message["attachments"],
                  reply_to_message_id: m.reply_to_message_id ?? null,
                },
              ];
            });
            if (m.sender_role === "customer") {
              markReadRef.current(
                `/api/provider/conversations/${conversationId}/mark-read`,
                {},
              );
            }
            // WhatsApp-style: follow the incoming message only when already at
            // the bottom; otherwise the floating jump button signals new content.
            if (isNearBottomRef.current) {
              requestAnimationFrame(() => flatListRef.current?.scrollToEnd({ animated: true }));
            }
            return;
          }
          if (ev === "UPDATE") {
            const updated = payload.new as RealtimeMessageRow;
            setRealtimeMessages((prev) =>
              prev.map((msg) =>
                updated.id && msg.id === updated.id
                  ? {
                      ...msg,
                      read_at: updated.read_at ?? null,
                      attachments:
                        Array.isArray(updated.attachments) && updated.attachments.length > 0
                          ? (updated.attachments as Message["attachments"])
                          : msg.attachments,
                    }
                  : msg,
              ),
            );
            void refreshRef.current();
          }
        },
      )
      .subscribe();

    return () => {
      try {
        supabase.removeChannel(channel);
      } catch {
        // Ignore
      }
    };
  }, [conversationId]);

  // Subscribe to custom_offers status changes — when a customer pays,
  // the offer status flips to "paid" and the message attachment gets patched.
  // Subscribe here too so the card updates immediately without waiting for
  // the message UPDATE to propagate.
  useEffect(() => {
    if (!conversationId) return;
    const topic = nextRealtimeTopic(`provider-offer-status:${conversationId}`);
    const channel = supabase
      .channel(topic)
      .on(
        "postgres_changes" as never,
        { event: "UPDATE", schema: "public", table: "custom_offers" },
        () => {
          // Trigger a full conversation refresh — this is consistent with how
          // message UPDATE events are handled in the provider thread.
          void refreshRef.current();
        },
      )
      .subscribe();

    return () => {
      try {
        supabase.removeChannel(channel);
      } catch {
        // Ignore
      }
    };
  }, [conversationId]);

  const handleSend = useCallback(async () => {
    const text = message.trim();
    if (!text || !conversationId || sending) return;
    const replyTarget = replyingTo;
    setMessage("");
    setReplyingTo(null);
    const optId = `opt-${Date.now()}`;
    setOptimisticMessage({
      id: optId,
      content: text,
      sender_type: "provider",
      created_at: new Date().toISOString(),
      read_at: null,
      reply_to_message_id: replyTarget?.id ?? null,
      reply_to: replyTarget
        ? {
            id: replyTarget.id,
            sender_id: "provider",
            sender_name:
              replyTarget.sender_type === "provider"
                ? mt("you")
                : conversation?.customer_name || mt("customerFallback"),
            content_preview: getMessagePreviewText(replyTarget),
          }
          : null,
    });
    // Always follow our own outgoing message to the bottom.
    isNearBottomRef.current = true;
    requestAnimationFrame(() => flatListRef.current?.scrollToEnd({ animated: true }));
    const { error, errorCode } = await sendMessage({
      content: text,
      ...(replyTarget?.id ? { reply_to_message_id: replyTarget.id } : {}),
    });
    if (!error) {
      refresh().then(() => setOptimisticMessage(null));
    } else {
      setOptimisticMessage(null);
      setMessage(text);
      if (replyTarget) setReplyingTo(replyTarget);
      const msg = typeof error === "string" ? error : mt("sendFailedFallback");
      if (isPlanGateErrorCode(errorCode)) {
        showPlanGateAlert({ message: msg, errorCode, router });
      } else {
        alertAfterSheetsHidden(mt("sendFailedTitle"), msg);
      }
    }
  }, [message, conversationId, sending, sendMessage, refresh, replyingTo, conversation?.customer_name, getMessagePreviewText, router]);

  const uploadNativeFile = useCallback(
    async (file: { uri: string; name: string; type: string }) => {
      if (!conversationId || sending || uploading) return;
      setUploading(true);
      try {
        const formData = new FormData();
        formData.append("conversation_id", conversationId);
        await appendUploadFile(formData, "files", {
          uri: file.uri,
          name: file.name,
          type: file.type || "application/octet-stream",
        });
        const res = await api.fetch<{ attachments?: FileLikeAttachment[] }>("/api/me/messages/upload", {
          method: "POST",
          body: formData,
        });
        if (res.error) {
          alertAfterSheetsHidden(mt("uploadFailedTitle"), res.error.message || mt("uploadFailedFallback"));
          return;
        }
        const payload = res.data as { attachments?: FileLikeAttachment[] } | null;
        const atts = payload?.attachments ?? [];
        if (!atts.length) {
          alertAfterSheetsHidden(mt("uploadFailedTitle"), mt("uploadEmpty"));
          return;
        }
        const replyTarget = replyingTo;
        const { error, errorCode } = await sendMessage({
          attachments: atts,
          ...(replyTarget?.id ? { reply_to_message_id: replyTarget.id } : {}),
        } as never);
        if (error) {
          if (isPlanGateErrorCode(errorCode)) {
            showPlanGateAlert({ message: error, errorCode, router });
          } else {
            alertAfterSheetsHidden(mt("errorTitle"), error);
          }
        } else {
          setReplyingTo(null);
          await refresh();
        }
      } finally {
        setUploading(false);
      }
    },
    [conversationId, sending, uploading, sendMessage, refresh, replyingTo, router],
  );

  const openAttachmentMenu = useCallback(() => {
    if (!conversationId || sending || uploading) return;

    const choosePhotoLibrary = async () => {
      const result = await launchImageLibraryWithPermission(
        {
          mediaTypes: ImagePicker.MediaTypeOptions.Images,
          quality: 0.85,
        },
        PERMISSION_COPY.photosAttach,
        { defer: true },
      );
      if (!result) return;
      if (result.canceled || !result.assets?.[0]) return;
      const asset = result.assets[0];
      await uploadNativeFile({
        uri: asset.uri,
        name: asset.fileName || "photo.jpg",
        type: asset.mimeType || "image/jpeg",
      });
    };

    const chooseVideoLibrary = async () => {
      const result = await launchImageLibraryWithPermission(
        {
          mediaTypes: ImagePicker.MediaTypeOptions.Videos,
          videoQuality: ImagePicker.UIImagePickerControllerQualityType.Medium,
        },
        PERMISSION_COPY.photosAttachVideo,
        { defer: true },
      );
      if (!result) return;
      if (result.canceled || !result.assets?.[0]) return;
      const asset = result.assets[0];
      const mime =
        asset.mimeType ||
        (asset.fileName?.toLowerCase().endsWith(".mov") ? "video/quicktime" : "video/mp4");
      await uploadNativeFile({
        uri: asset.uri,
        name: asset.fileName || "video.mp4",
        type: mime,
      });
    };

    const chooseCameraPhoto = async () => {
      const result = await launchCameraWithPermission(
        {
          mediaTypes: ImagePicker.MediaTypeOptions.Images,
          quality: 0.85,
        },
        PERMISSION_COPY.cameraPhoto,
        { defer: true },
      );
      if (!result) return;
      if (result.canceled || !result.assets?.[0]) return;
      const asset = result.assets[0];
      await uploadNativeFile({
        uri: asset.uri,
        name: asset.fileName || "photo.jpg",
        type: asset.mimeType || "image/jpeg",
      });
    };

    const chooseCameraVideo = async () => {
      const result = await launchCameraWithPermission(
        {
          mediaTypes: ImagePicker.MediaTypeOptions.Videos,
          videoMaxDuration: 120,
          videoQuality: ImagePicker.UIImagePickerControllerQualityType.Medium,
        },
        PERMISSION_COPY.cameraVideo,
        { defer: true },
      );
      if (!result) return;
      if (result.canceled || !result.assets?.[0]) return;
      const asset = result.assets[0];
      await uploadNativeFile({
        uri: asset.uri,
        name: asset.fileName || "video.mp4",
        type: asset.mimeType || "video/mp4",
      });
    };

    const chooseDocument = async () => {
      const result = await runNativeUiAfterSheetsHidden(() => DocumentPicker.getDocumentAsync({
        multiple: false,
        copyToCacheDirectory: true,
        type: [
          "application/pdf",
          "application/msword",
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ],
      }));
      if (result.canceled) return;
      const asset = result.assets?.[0];
      if (!asset?.uri) return;
      await uploadNativeFile({
        uri: asset.uri,
        name: asset.name || "document.pdf",
        type: asset.mimeType || "application/pdf",
      });
    };

    if (Platform.OS === "web") {
      alertAfterSheetsHidden(mt("attachTitle"), mt("chooseSource"), [
        { text: mt("photoLibrary"), onPress: () => void choosePhotoLibrary() },
        { text: mt("cancel"), style: "cancel" },
      ]);
      return;
    }

    if (Platform.OS === "ios") {
      actionSheetAfterSheetsHidden(
        {
          options: [
            mt("photoLibrary"),
            mt("takePhoto"),
            mt("videoLibrary"),
            mt("recordVideo"),
            mt("documentPdfWord"),
            mt("cancel"),
          ],
          cancelButtonIndex: 5,
        },
        (idx) => {
          if (idx === 0) return choosePhotoLibrary();
          if (idx === 1) return chooseCameraPhoto();
          if (idx === 2) return chooseVideoLibrary();
          if (idx === 3) return chooseCameraVideo();
          if (idx === 4) return chooseDocument();
        },
      );
      return;
    }

    alertAfterSheetsHidden(mt("attachFileTitle"), mt("chooseSource"), [
      { text: mt("photoLibrary"), onPress: () => void choosePhotoLibrary() },
      { text: mt("takePhoto"), onPress: () => void chooseCameraPhoto() },
      { text: mt("videoLibrary"), onPress: () => void chooseVideoLibrary() },
      { text: mt("recordVideo"), onPress: () => void chooseCameraVideo() },
      { text: mt("document"), onPress: () => void chooseDocument() },
      { text: mt("cancel"), style: "cancel" },
    ]);
  }, [conversationId, sending, uploading, uploadNativeFile]);

  const openOfferDetail = useCallback(async (offerId: string) => {
    setOfferDetailData(null);
    setOfferDetailVisible(true);
    setOfferDetailLoading(true);
    try {
      const res = await api.get<ProviderOfferDetail>(`/api/provider/custom-offers/${offerId}`);
      if (res.data) setOfferDetailData(res.data);
    } catch {
      // leave null — sheet shows error state
    } finally {
      setOfferDetailLoading(false);
    }
  }, []);

  const handleWithdrawOffer = useCallback(
    async (offerId: string) => {
      if (!offerId) return;
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      const { error } = await retractOffer(`/api/provider/custom-offers/${offerId}/retract`, {});
      if (error) alertAfterSheetsHidden(mt("errorTitle"), error);
      else refresh();
    },
    [retractOffer, refresh]
  );

  const customerId = (conversation as ConversationDetail | undefined)?.customer_id;
  const customerPhone = (conversation as ConversationDetail | undefined)?.customer_phone;
  const customerEmail = (conversation as ConversationDetail | undefined)?.customer_email;

  const togglePin = useCallback(async () => {
    if (!conversationId) return;
    const next = !conversation?.is_pinned;
    const res = await api.patch<{ is_pinned?: boolean }>(
      `/api/provider/conversations/${conversationId}/pin`,
      { pinned: next },
    );
    if (res.error) alertAfterSheetsHidden(mt("errorTitle"), res.error.message || mt("couldNotUpdatePin"));
    else void refresh();
  }, [conversation?.is_pinned, conversationId, refresh]);

  const showClientMenu = useCallback(() => {
    const options: string[] = [];
    if (customerId) options.push(mt("viewBookingHistory"));
    if (customerPhone) options.push(mt("callClient"));
    if (customerPhone) options.push(mt("copyPhone"));
    if (customerEmail) options.push(mt("copyEmail"));
    if (conversationId) options.push(t("customer.mobile.screens.reportUser.flow.reportThisPerson"));
    options.push(conversation?.is_pinned ? mt("unpinChat") : mt("pinChat"));
    if (customerId) options.push(mt("blockClient"));
    options.push(mt("deleteConversation"));
    options.push(mt("cancel"));
    const reportIndex = conversationId ? options.indexOf(t("customer.mobile.screens.reportUser.flow.reportThisPerson")) : -1;
    const blockIndex = customerId ? options.indexOf(mt("blockClient")) : -1;
    const pinIndex = options.indexOf(conversation?.is_pinned ? mt("unpinChat") : mt("pinChat"));
    const deleteIndex = options.length - 2;
    const cancelIndex = options.length - 1;
    const runDelete = () => {
      alertAfterSheetsHidden(mt("deleteConversationTitle"), mt("deleteConversationBody"), [
        { text: mt("cancel"), style: "cancel" },
        {
          text: mt("delete"),
          style: "destructive",
          onPress: async () => {
            if (!conversationId) return;
            const { error } = await deleteConv(`/api/provider/conversations/${conversationId}`);
            if (!error) {
              cancelPendingCoordinatorRestore();
              navigateAfterSheetHidden(() => router.back());
            } else alertAfterSheetsHidden(mt("errorTitle"), error);
          },
        },
      ]);
    };

    const handler = (idx: number) => {
      if (idx === cancelIndex) return;
      if (reportIndex >= 0 && idx === reportIndex && conversationId) {
        cancelPendingCoordinatorRestore();
        navigateAfterSheetHidden(() => {
          router.push({
            pathname: "/(app)/(tabs)/more/safety/report-user",
            params: { conversationId: String(conversationId) },
          } as never);
        });
        return;
      }
      if (idx === deleteIndex) {
        runDelete();
        return;
      }
      if (idx === pinIndex) {
        void togglePin();
        return;
      }
      if (blockIndex >= 0 && idx === blockIndex && customerId) {
        confirmBlockUser({
          userId: customerId,
          displayName: conversation?.customer_name,
          onBlocked: () => {
            cancelPendingCoordinatorRestore();
            navigateAfterSheetHidden(() => router.back());
          },
        });
        return;
      }
      let i = 0;
      if (customerId && idx === i++) {
        cancelPendingCoordinatorRestore();
        navigateAfterSheetHidden(() => {
          router.push(`/(app)/(tabs)/clients/${customerId}` as never);
        });
        return;
      }
      if (customerPhone && idx === i++) { return openUrlAfterSheetsHidden(`tel:${customerPhone}`); }
      if (customerPhone && idx === i++) { Clipboard.setStringAsync(customerPhone); return; }
      if (customerEmail && idx === i) { Clipboard.setStringAsync(customerEmail); return; }
    };

    if (Platform.OS === "ios") {
      actionSheetAfterSheetsHidden(
        { options, cancelButtonIndex: cancelIndex, destructiveButtonIndex: deleteIndex, title: mt("clientDetails") },
        handler
      );
    } else {
      alertAfterSheetsHidden(
        mt("clientDetails"),
        undefined,
        [
          { text: mt("cancel"), style: "cancel" },
          ...(customerId ? [{ text: mt("viewBookingHistory"), onPress: () => navigateAfterSheetHidden(() => { router.push(`/(app)/(tabs)/clients/${customerId}` as never); }) }] : []),
          ...(customerPhone ? [{ text: mt("call"), onPress: () => openUrlAfterSheetsHidden(`tel:${customerPhone}`) }] : []),
          ...(customerPhone ? [{ text: mt("copyPhone"), onPress: () => Clipboard.setStringAsync(customerPhone) }] : []),
          ...(customerEmail ? [{ text: mt("copyEmail"), onPress: () => Clipboard.setStringAsync(customerEmail) }] : []),
          ...(conversationId
            ? [{
                text: t("customer.mobile.screens.reportUser.flow.reportThisPerson"),
                onPress: () =>
                  navigateAfterSheetHidden(() => {
                    router.push({
                      pathname: "/(app)/(tabs)/more/safety/report-user",
                      params: { conversationId: String(conversationId) },
                    } as never);
                  }),
              }]
            : []),
          {
            text: conversation?.is_pinned ? mt("unpinChat") : mt("pinChat"),
            onPress: () => void togglePin(),
          },
          ...(customerId
            ? [{
                text: t("customer.blockUser.confirmAction"),
                style: "destructive" as const,
                onPress: () =>
                  confirmBlockUser({
                    userId: customerId,
                    displayName: conversation?.customer_name,
                    onBlocked: () => {
                      cancelPendingCoordinatorRestore();
                      navigateAfterSheetHidden(() => router.back());
                    },
                  }),
              }]
            : []),
          { text: mt("deleteConversation"), style: "destructive", onPress: runDelete },
        ].filter(Boolean) as { text: string; style?: "cancel" | "destructive"; onPress?: () => void }[]
      );
    }
  }, [conversationId, customerId, customerPhone, customerEmail, conversation?.is_pinned, conversation?.customer_name, deleteConv, router, togglePin, confirmBlockUser, t]);

  // No conversation id (invalid or list opened without id)
  if (!conversationId) {
    return (
      <SafeAreaView style={twStyle("flex-1 bg-white")} edges={["top"]}>
        <ScreenHeader title={mt("title")} showBack />
        <ErrorState
          message={mt("noConversationSelected")}
          onRetry={() => router.back()}
        />
      </SafeAreaView>
    );
  }

  // API error
  if (conversationError && !conversation) {
    return (
      <SafeAreaView style={twStyle("flex-1 bg-white")} edges={["top"]}>
        <ScreenHeader title={mt("title")} showBack />
        <ErrorState message={conversationError} onRetry={refresh} />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={twStyle("flex-1 bg-white")} edges={["top"]}>
      {/* §UI-audit 2026-04: single focus header (AppHeader is hidden
          on this route). Added a customer avatar next to the title so
          the thread clearly identifies the other party. */}
      <View style={twStyle("border-b border-gray-100 px-4")}>
        <ScreenHeader
          title={conversation?.customer_name ?? mt("title")}
          showBack
          titleAccessory={
            conversation?.customer_identity_verified ? <VerifiedBadge verified /> : null
          }
          leadingContent={
            conversation?.customer_avatar_url ? (
              <Image
                source={{ uri: conversation.customer_avatar_url }}
                style={{ width: 36, height: 36, borderRadius: 18, marginEnd: 10 }}
                contentFit="cover"
                transition={120}
              />
            ) : conversation?.customer_name ? (
              <View
                style={{
                  width: 36,
                  height: 36,
                  borderRadius: 18,
                  marginEnd: 10,
                  backgroundColor: Colors.gray[100],
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text style={{ fontSize: 14, fontWeight: "700", color: Colors.gray[700] }}>
                  {conversation.customer_name
                    .split(" ")
                    .map((p) => p[0])
                    .filter(Boolean)
                    .slice(0, 2)
                    .join("")
                    .toUpperCase()}
                </Text>
              </View>
            ) : null
          }
          rightAction={
            <View style={twStyle("flex-row items-center")}>
              <TouchableOpacity
                onPress={showClientMenu}
                style={[twStyle("p-2 rounded-full bg-gray-100"), { marginEnd: 4 }]}
                accessibilityLabel={mt("clientDetailsA11y")}
              >
                <Ionicons name="ellipsis-horizontal" size={20} color="#374151" />
              </TouchableOpacity>
              {customerId ? (
                <TouchableOpacity
                  onPress={() => setShowCustomOfferSheet(true)}
                  style={twStyle("p-2 rounded-full bg-primary/10")}
                  accessibilityLabel={mt("sendCustomOfferA11y")}
                >
                  <Ionicons name="pricetag-outline" size={20} color={Colors.primary} />
                </TouchableOpacity>
              ) : (
                <TouchableOpacity
                  onPress={() =>
                    alertAfterSheetsHidden(
                      mt("customOffersUnavailableTitle"),
                      mt("customOffersUnavailableBody"),
                    )
                  }
                  style={twStyle("p-2 rounded-full bg-gray-100 opacity-60")}
                  accessibilityLabel={mt("sendCustomOfferUnavailableA11y")}
                >
                  <Ionicons name="pricetag-outline" size={20} color={Colors.gray[400]} />
                </TouchableOpacity>
              )}
            </View>
          }
        />
      </View>

      <KeyboardAvoidingView
        style={[twStyle("flex-1"), { flex: 1 }]}
        autoOffset
        behavior="padding"
        keyboardVerticalOffset={0}
      >
        {loading && !conversation ? (
          <View style={twStyle("flex-1 justify-center py-8")}>
            <LoadingState />
          </View>
        ) : (
          <>
            <View style={{ flex: 1, minHeight: 0 }}>
            <FlatList
              {...chatFlatListPerf}
              key={conversationId ?? "none"}
              ref={flatListRef}
              data={allMessages}
              keyExtractor={(m: Message) => m.id}
              showsVerticalScrollIndicator={false}
              contentContainerStyle={{
                flexGrow: 1,
                paddingHorizontal: screenPadding,
                paddingTop: 12,
                paddingBottom: 16,
              }}
              onContentSizeChange={() => {
                bumpScrollToLatestForOpenThread();
              }}
              onScroll={(e: NativeSyntheticEvent<NativeScrollEvent>) => {
                const { contentSize, layoutMeasurement, contentOffset } = e.nativeEvent;
                const isNearBottom = contentSize.height - layoutMeasurement.height - contentOffset.y < 200;
                isNearBottomRef.current = isNearBottom;
                setShowScrollToBottom(!isNearBottom);
              }}
              scrollEventThrottle={200}
              ListEmptyComponent={
                <View style={twStyle("py-12 items-center")}>
                  <Ionicons
                    name="chatbubble-ellipses-outline"
                    size={48}
                    color={Colors.primary}
                  />
                  <Text style={twStyle("text-gray-500 mt-3 text-center")}>
                    {mt("emptyThread")}
                  </Text>
                </View>
              }
              renderItem={({ item: msg }: { item: Message }) => {
                const isMe = msg.sender_type === "provider";
                const offer = msg.attachments?.find(
                  (a): a is CustomOfferAttachment =>
                    !!a && typeof a === "object" && (a as { type?: string }).type === "custom_offer"
                );
                const showOfferCard = !!offer;
                const paidAtt = msg.attachments?.find(
                  (a): a is { type: "custom_offer_paid"; booking_id?: string; booking_number?: string | null } =>
                    !!a && typeof a === "object" && (a as { type?: string }).type === "custom_offer_paid"
                );
                const hasCustomRequest = msg.attachments?.some((a: { type?: string }) => a.type === "custom_request");
                const customRequestAtt = msg.attachments?.find((a: { type?: string }) => a?.type === "custom_request") as
                  | { request_id?: string; id?: string; image_urls?: string[] }
                  | undefined;
                const customRequestNavId = customRequestAtt?.request_id ?? customRequestAtt?.id;
                const customRequestImages = Array.isArray(customRequestAtt?.image_urls)
                  ? customRequestAtt!.image_urls!.filter(Boolean).slice(0, 6)
                  : [];
                const files = fileLikeAttachments(msg.attachments);
                const hasText = !!(msg.content && msg.content.trim());
                const quotedReply = resolveReplyTo(msg);

                const renderFileRow = (att: FileLikeAttachment, idx: number) => {
                  const key = `${msg.id}-f-${idx}-${att.name || att.url || idx}`;
                  if (att.expired || !att.url) {
                    return (
                      <View
                        key={key}
                        style={twStyle(
                          `max-w-[85%] rounded-xl px-3 py-2.5 border border-dashed border-gray-300 ${isMe ? "bg-primary/5" : "bg-gray-50"}`
                        )}
                      >
                        <Text style={twStyle(`text-sm ${isMe ? "text-primary" : "text-gray-600"}`)}>
                          {mt("attachmentExpired", { name: att.name || mt("previewAttachment") })}
                        </Text>
                      </View>
                    );
                  }
                  if (isImageMime(att.type)) {
                    return (
                      <TouchableOpacity
                        key={key}
                        activeOpacity={0.9}
                        onPress={() => pushInAppBrowser(router, att.url!, att.name || mt("imageTitle"))}
                      >
                        <Image
                          source={{ uri: att.url }}
                          style={{ width: 220, height: 220, borderRadius: 12 }}
                          contentFit="cover"
                          cachePolicy="memory-disk"
                        />
                      </TouchableOpacity>
                    );
                  }
                  if (isVideoMime(att.type)) {
                    return (
                      <TouchableOpacity
                        key={key}
                        onPress={() => pushInAppBrowser(router, att.url!, att.name || mt("videoTitle"))}
                        style={twStyle(
                          `max-w-[85%] rounded-xl px-3 py-3 flex-row items-center border ${isMe ? "border-primary/30 bg-primary/5" : "border-gray-200 bg-white"}`
                        )}
                      >
                        <Ionicons name="videocam-outline" size={22} color={isMe ? Colors.primary : "#6b7280"} style={{ marginEnd: 10 }} />
                        <Text style={twStyle("text-sm text-gray-800 flex-1")} numberOfLines={2}>
                          {att.name || mt("videoTapToOpen")}
                        </Text>
                      </TouchableOpacity>
                    );
                  }
                  return (
                    <TouchableOpacity
                      key={key}
                      onPress={() => pushInAppBrowser(router, att.url!, att.name || mt("documentTitle"))}
                      style={twStyle(
                        `max-w-[85%] rounded-xl px-3 py-3 flex-row items-center border ${isMe ? "border-primary/30 bg-primary/5" : "border-gray-200 bg-white"}`
                      )}
                    >
                      <Ionicons name="document-text-outline" size={22} color={isMe ? Colors.primary : "#6b7280"} style={{ marginEnd: 10 }} />
                      <Text style={twStyle("text-sm text-gray-800 flex-1")} numberOfLines={2}>
                        {att.name || mt("documentTapToOpen")}
                      </Text>
                    </TouchableOpacity>
                  );
                };

                return (
                  <Pressable
                    onLongPress={() => openMessageActions(msg)}
                    delayLongPress={280}
                    style={twStyle(`mb-3 ${isMe ? "items-end" : "items-start"}`)}
                    accessibilityLabel={mt("replyToMessageA11y")}
                  >
                    {quotedReply ? (
                      <View
                        style={{
                          maxWidth: "85%",
                          marginBottom: 4,
                          paddingStart: 8,
                          paddingVertical: 6,
                          borderLeftWidth: 3,
                          borderLeftColor: Colors.primary,
                          backgroundColor: isMe ? "rgba(255,255,255,0.9)" : "#f3f4f6",
                          borderRadius: 8,
                          alignSelf: isMe ? "flex-end" : "flex-start",
                        }}
                      >
                        <Text style={{ fontSize: 12, fontWeight: "700", color: Colors.primary }} numberOfLines={1}>
                          {quotedReply.sender_name}
                        </Text>
                        <Text style={{ fontSize: 12, color: "#6b7280" }} numberOfLines={2}>
                          {quotedReply.content_preview}
                        </Text>
                      </View>
                    ) : null}
                    {showOfferCard ? (
                      <CustomOfferCard
                        attachment={offer}
                        isMe={isMe}
                        role="provider"
                        onPress={() => offer?.offer_id && void openOfferDetail(offer.offer_id)}
                        onViewBooking={() => {
                          if (offer?.booking_id) {
                            Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                            navigateAfterSheetHidden(() => {
                              router.push(`/(app)/(tabs)/more/bookings/${offer.booking_id}` as never);
                            });
                          }
                        }}
                        onWithdraw={() => offer?.offer_id && handleWithdrawOffer(offer.offer_id)}
                        onEdit={() => {
                          if (!offer?.offer_id) return;
                          const requestId = customRequestNavId;
                          if (requestId) {
                            navigateAfterSheetHidden(() => {
                              router.push(`/(app)/(tabs)/more/custom-requests/${requestId}` as never);
                            });
                          } else {
                            navigateAfterSheetHidden(() => {
                              router.push("/(app)/(tabs)/more/custom-requests" as never);
                            });
                          }
                        }}
                      />
                    ) : null}

                    {paidAtt?.booking_id ? (
                      <TouchableOpacity
                        activeOpacity={0.85}
                        onPress={() => {
                          Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                          navigateAfterSheetHidden(() => {
                            router.push(`/(app)/(tabs)/more/bookings/${paidAtt.booking_id}` as never);
                          });
                        }}
                        style={{
                          maxWidth: "85%",
                          borderRadius: 12,
                          paddingHorizontal: 12,
                          paddingVertical: 10,
                          marginBottom: 4,
                          backgroundColor: "#ECFDF5",
                          borderWidth: 1,
                          borderColor: "#A7F3D0",
                          alignSelf: isMe ? "flex-end" : "flex-start",
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 8,
                        }}
                        accessibilityRole="button"
                        accessibilityLabel={mt("viewBookingDetailsA11y")}
                      >
                        <Text style={{ fontSize: 16, color: "#059669" }}>✓</Text>
                        <View style={{ flex: 1 }}>
                          <Text style={{ fontSize: 12, fontWeight: "700", color: "#065F46" }}>
                            {paidAtt.booking_number ? mt("bookingConfirmedNumber", { number: paidAtt.booking_number }) : mt("bookingConfirmed")}
                          </Text>
                          <Text style={{ fontSize: 11, color: "#047857", marginTop: 2 }}>
                            {mt("tapToViewBooking")}
                          </Text>
                        </View>
                      </TouchableOpacity>
                    ) : null}

                    {hasCustomRequest ? (
                      <TouchableOpacity
                        activeOpacity={0.85}
                        onPress={() => {
                          Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
                          if (customRequestNavId) {
                            navigateAfterSheetHidden(() => {
                              router.push(`/(app)/(tabs)/more/custom-requests/${customRequestNavId}` as never);
                            });
                          } else {
                            navigateAfterSheetHidden(() => {
                              router.push("/(app)/(tabs)/more/custom-requests" as never);
                            });
                          }
                        }}
                        style={twStyle(
                          `max-w-[85%] rounded-xl px-3 py-2 mb-1 border border-blue-100 ${isMe ? "bg-blue-50 self-end" : "bg-blue-50 self-start"}`
                        )}
                        accessibilityRole="button"
                        accessibilityLabel={mt("openCustomRequestA11y")}
                      >
                        <Text style={twStyle("text-xs font-semibold text-blue-900")}>{mt("customRequest")}</Text>
                        <Text style={twStyle("text-xs text-blue-800 mt-0.5")}>
                          {customRequestNavId ? mt("openRequestInApp") : mt("openRequestInbox")}
                        </Text>
                        {customRequestImages.length > 0 ? (
                          <View style={twStyle("mt-2 flex-row flex-wrap gap-1.5")}>
                            {customRequestImages.map((url, idx) => (
                              <TouchableOpacity
                                key={`${msg.id}-cr-img-${idx}`}
                                activeOpacity={0.9}
                                onPress={(e) => {
                                  e.stopPropagation?.();
                                  pushInAppBrowser(router, url, mt("attachmentTitle"));
                                }}
                              >
                                <Image
                                  source={{ uri: url }}
                                  style={{ width: 56, height: 56, borderRadius: 8 }}
                                  contentFit="cover"
                                  cachePolicy="memory-disk"
                                />
                              </TouchableOpacity>
                            ))}
                          </View>
                        ) : null}
                      </TouchableOpacity>
                    ) : null}

                    {files.length > 0 ? (
                      <View style={twStyle(`gap-2 ${showOfferCard || hasCustomRequest ? "mt-1" : ""}`)}>
                        {files.map((att, idx) => renderFileRow(att, idx))}
                        {files.length > 0 && !hasText ? (
                          <View style={twStyle("flex-row items-center justify-end mt-0.5")}>
                            <Text style={[twStyle("text-[11px] text-gray-400"), { marginEnd: 4 }]}>{formatTime(msg.created_at)}</Text>
                            {isMe ? (
                              <Ionicons
                                name={msg.read_at ? "checkmark-done" : "checkmark"}
                                size={14}
                                color="#6b7280"
                              />
                            ) : null}
                          </View>
                        ) : null}
                      </View>
                    ) : null}

                    {hasText ? (
                      <View
                        style={twStyle(`max-w-[80%] rounded-2xl px-4 py-2.5 ${
                          showOfferCard || files.length > 0 || hasCustomRequest ? "mt-1" : ""
                        } ${isMe ? "rounded-br-sm bg-primary" : "rounded-bl-sm bg-gray-100"}`)}
                      >
                        <Text style={twStyle(`text-[15px] leading-5 ${isMe ? "text-white" : "text-gray-900"}`)}>{msg.content.trim()}</Text>
                        <View style={twStyle("flex-row items-center justify-end mt-1")}>
                          <Text style={[twStyle(`text-[11px] ${isMe ? "text-white/80" : "text-gray-400"}`), { marginEnd: 4 }]}>
                            {formatTime(msg.created_at)}
                          </Text>
                          {isMe ? (
                            <Ionicons
                              name={msg.read_at ? "checkmark-done" : "checkmark"}
                              size={14}
                              color={msg.read_at ? "rgba(255,255,255,0.9)" : "rgba(255,255,255,0.7)"}
                            />
                          ) : null}
                        </View>
                      </View>
                    ) : null}
                  </Pressable>
                );
              }}
            />

            {/* Scroll to Bottom Button */}
            {showScrollToBottom && (
              <TouchableOpacity
                onPress={() => flatListRef.current?.scrollToEnd({ animated: true })}
                style={{
                  position: "absolute",
                  bottom: 12,
                  right: 16,
                  width: 44,
                  height: 44,
                  borderRadius: 22,
                  backgroundColor: Colors.white,
                  alignItems: "center",
                  justifyContent: "center",
                  shadowColor: "#000",
                  shadowOffset: { width: 0, height: 2 },
                  shadowOpacity: 0.15,
                  shadowRadius: 4,
                  elevation: 4,
                  zIndex: 10,
                }}
                accessibilityRole="button"
                accessibilityLabel={mt("scrollToBottomA11y")}
              >
                <Ionicons name="chevron-down" size={24} color={Colors.gray[600]} />
              </TouchableOpacity>
            )}
            </View>

            {/* §UI-audit 2026-04: bottom safe-area is now part of the
                input row itself (inside KeyboardAvoidingView) so the
                composer stays above the home indicator whether or not
                the keyboard is open. The trailing SafeAreaView below
                was ineffective because it rendered outside KAV. */}
            {replyingTo ? (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  borderTopWidth: 1,
                  borderTopColor: "#e5e7eb",
                  backgroundColor: "#f9fafb",
                  paddingHorizontal: 12,
                  paddingVertical: 8,
                }}
              >
                <View style={{ width: 3, alignSelf: "stretch", backgroundColor: Colors.primary, borderRadius: 2, marginEnd: 10 }} />
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={{ fontSize: 12, fontWeight: "700", color: Colors.primary }} numberOfLines={1}>
                    {replyingTo.sender_type === "provider"
                      ? mt("you")
                      : conversation?.customer_name || mt("customerFallback")}
                  </Text>
                  <Text style={{ fontSize: 12, color: "#6b7280" }} numberOfLines={2}>
                    {getMessagePreviewText(replyingTo)}
                  </Text>
                </View>
                <TouchableOpacity onPress={() => setReplyingTo(null)} style={{ padding: 6 }} accessibilityLabel={mt("cancelReplyA11y")}>
                  <Ionicons name="close" size={20} color="#6b7280" />
                </TouchableOpacity>
              </View>
            ) : null}

            <Animated.View
              style={[
                twStyle("border-t border-gray-100 px-3 flex-row items-end"),
                { paddingTop: 8 },
                composerBottomStyle,
              ]}
            >
              {canSendMessages ? (
              <>
              <TouchableOpacity
                onPress={openAttachmentMenu}
                disabled={sending || uploading}
                style={twStyle("w-11 h-11 rounded-full bg-gray-100 items-center justify-center me-2")}
                accessibilityLabel={mt("attachA11y")}
              >
                {uploading ? (
                  <ActivityIndicator size="small" color={Colors.primary} />
                ) : (
                  <Ionicons name="attach-outline" size={22} color={Colors.primary} />
                )}
              </TouchableOpacity>
              <TextInput
                style={[twStyle("flex-1 border border-gray-200 rounded-2xl px-4 py-2.5 text-[15px] text-gray-900 max-h-24 bg-gray-50"), { marginEnd: 8 }]}
                placeholder={mt("messagePlaceholder")}
                placeholderTextColor="#9ca3af"
                value={message}
                onChangeText={setMessage}
                multiline
                maxLength={2000}
                editable={!sending && !uploading}
              />
              <TouchableOpacity
                onPress={handleSend}
                disabled={!message.trim() || sending || uploading}
                style={{
                  width: 44,
                  height: 44,
                  borderRadius: 22,
                  backgroundColor:
                    message.trim() && !sending ? Colors.primary : "#e5e7eb",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                {sending ? (
                  <ActivityIndicator size="small" color="#fff" />
                ) : (
                  <Ionicons
                    name="arrow-up"
                    size={20}
                    color={message.trim() ? "#fff" : "#9ca3af"}
                  />
                )}
              </TouchableOpacity>
              </>
              ) : (
                <View style={twStyle("flex-1 py-2 items-center")}>
                  <Text style={twStyle("text-sm text-gray-600 text-center leading-5")}>
                    {t("customer.chatScreen.safetyMessagingOff")}
                  </Text>
                  <TouchableOpacity
                    onPress={() =>
                      navigateAfterSheetHidden(() => {
                        router.push("/(app)/(tabs)/more/settings/content-and-safety-controls" as never);
                      })
                    }
                    style={twStyle("mt-2")}
                    accessibilityRole="button"
                  >
                    <Text style={twStyle("text-sm font-semibold text-primary")}>
                      {t("customer.safety.socialRestricted.openControls")}
                    </Text>
                  </TouchableOpacity>
                </View>
              )}
            </Animated.View>
          </>
        )}
      </KeyboardAvoidingView>
      <CustomOfferSheet
        visible={showCustomOfferSheet}
        onClose={() => setShowCustomOfferSheet(false)}
        customerId={customerId ?? ""}
        customerName={conversation?.customer_name}
        conversationId={conversationId}
        onSuccess={() => refresh()}
      />

      {/* Offer Detail Sheet */}
      <Modal
        visible={offerDetailVisible}
        transparent
        animationType="slide"
        onRequestClose={() => setOfferDetailVisible(false)}
      >
        <Pressable
          style={{ flex: 1, backgroundColor: "rgba(0,0,0,0.45)", justifyContent: "flex-end" }}
          onPress={() => setOfferDetailVisible(false)}
        >
          <Pressable
            style={{
              backgroundColor: "#fff",
              borderTopLeftRadius: 20,
              borderTopRightRadius: 20,
              paddingTop: 8,
              paddingBottom: 36,
              maxHeight: "88%",
            }}
            onPress={(e) => e.stopPropagation()}
          >
            {/* drag handle */}
            <View style={{ width: 40, height: 4, borderRadius: 2, backgroundColor: "#e5e7eb", alignSelf: "center", marginBottom: 14 }} />
            {/* header */}
            <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 20, marginBottom: 18 }}>
              <Text style={{ flex: 1, fontSize: 17, fontWeight: "700", color: "#111827" }}>{mt("offerDetailTitle")}</Text>
              <TouchableOpacity onPress={() => setOfferDetailVisible(false)} hitSlop={12}>
                <Ionicons name="close" size={22} color="#6b7280" />
              </TouchableOpacity>
            </View>

            {offerDetailLoading ? (
              <View style={{ alignItems: "center", paddingVertical: 40 }}>
                <ActivityIndicator size="large" color={Colors.primary} />
              </View>
            ) : !offerDetailData ? (
              <View style={{ alignItems: "center", paddingVertical: 40, paddingHorizontal: 20 }}>
                <Text style={{ color: "#6b7280", textAlign: "center" }}>{mt("offerLoadFailed")}</Text>
              </View>
            ) : (() => {
              const d = offerDetailData;
              const req = d.request;
              const pastExpiration =
                !!d.expiration_at && new Date(d.expiration_at).getTime() <= Date.now();
              const isWithdrawn = d.status === "withdrawn";
              const isPaid = d.status === "paid" || (d.status === "accepted" && Boolean(d.booking_id));
              const isFinalizeFailed = d.status === "finalize_failed" || (d.status === "accepted" && !d.booking_id);
              const isExpired =
                d.status === "expired" ||
                (pastExpiration && !isPaid && !isFinalizeFailed && !isWithdrawn && d.status !== "declined");
              const canWithdraw =
                (d.status === "pending" || d.status === "changes_requested") && !isExpired && !isPaid;

              const formatDate = (iso: string | null | undefined) => {
                if (!iso) return mt("emptyValue");
                return new Date(iso).toLocaleString("en-ZA", {
                  weekday: "short",
                  day: "numeric",
                  month: "short",
                  year: "numeric",
                  hour: "2-digit",
                  minute: "2-digit",
                });
              };

              const statusBadge = isWithdrawn
                ? { label: mt("statusWithdrawn"), bg: "#FEF3C7", text: "#92400E" }
                : d.status === "declined"
                ? { label: t("provider.mobile.screens.messagingThread.statusDeclined", { defaultValue: "Declined" }) as string, bg: "#F3F4F6", text: "#6B7280" }
                : isExpired
                ? { label: mt("statusExpired"), bg: "#F3F4F6", text: "#6B7280" }
                : d.status === "changes_requested"
                ? { label: t("provider.mobile.screens.messagingThread.statusChangesRequested", { defaultValue: "Changes requested" }) as string, bg: "#DBEAFE", text: "#1D4ED8" }
                : isFinalizeFailed
                ? { label: mt("statusFinalizeFailed"), bg: "#FEE2E2", text: "#991B1B" }
                : isPaid
                ? { label: mt("statusPaidBooked"), bg: "#DCFCE7", text: "#166534" }
                : d.status === "payment_pending"
                ? { label: mt("statusPaymentInProgress"), bg: "#DBEAFE", text: "#1D4ED8" }
                : { label: mt("statusPendingAcceptance"), bg: "#EFF6FF", text: "#1E40AF" };

              const locationLabel = req?.location_type === "at_home" ? mt("atHome") : req?.location_type === "at_salon" ? mt("atSalon") : req?.location_type ?? mt("emptyValue");
              const addressParts = [req?.address_line1, req?.address_line2, req?.address_city, req?.address_state, req?.address_postal_code].filter(Boolean);

              return (
                <ScrollView contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: 8 }} showsVerticalScrollIndicator={false}>
                  {/* Status badge */}
                  <View style={{ alignSelf: "flex-start", paddingHorizontal: 10, paddingVertical: 5, borderRadius: 999, backgroundColor: statusBadge.bg, marginBottom: 16 }}>
                    <Text style={{ color: statusBadge.text, fontSize: 12, fontWeight: "700" }}>{statusBadge.label}</Text>
                  </View>

                  {/* Service name */}
                  {req?.service_name ? (
                    <Text style={{ fontSize: 20, fontWeight: "700", color: "#111827", marginBottom: 4 }}>{req.service_name}</Text>
                  ) : null}

                  {/* Price */}
                  <Text style={{ fontSize: 28, fontWeight: "800", color: Colors.primary, marginBottom: 4 }}>
                    {formatCurrency(d.price ?? 0, d.currency ?? "")}
                    {typeof d.travel_fee === "number" && d.travel_fee > 0
                      ? mt("travelFee", { amount: formatCurrency(d.travel_fee, d.currency ?? "") })
                      : ""}
                  </Text>

                  {/* Description */}
                  {req?.description ? (
                    <Text style={{ color: "#4b5563", fontSize: 14, marginBottom: 14, lineHeight: 20 }}>{req.description}</Text>
                  ) : null}

                  {/* Detail rows */}
                  <View style={{ gap: 12 }}>
                    {d.duration_minutes ? (
                      <View style={{ flexDirection: "row", gap: 10 }}>
                        <Ionicons name="time-outline" size={16} color="#6b7280" style={{ marginTop: 1 }} />
                        <Text style={{ color: "#374151", fontSize: 14 }}>{mt("durationMin", { count: d.duration_minutes })}</Text>
                      </View>
                    ) : null}
                    {req?.preferred_start_at ? (
                      <View style={{ flexDirection: "row", gap: 10 }}>
                        <Ionicons name="calendar-outline" size={16} color="#6b7280" style={{ marginTop: 1 }} />
                        <Text style={{ color: "#374151", fontSize: 14 }}>{formatDate(req.preferred_start_at)}</Text>
                      </View>
                    ) : null}
                    {d.expiration_at ? (
                      <View style={{ flexDirection: "row", gap: 10 }}>
                        <Ionicons name="hourglass-outline" size={16} color={isExpired ? "#B45309" : "#6b7280"} style={{ marginTop: 1 }} />
                        <Text style={{ color: isExpired ? "#B45309" : "#374151", fontSize: 14 }}>
                          {mt("offerExpires", { date: formatDate(d.expiration_at) })}
                        </Text>
                      </View>
                    ) : null}
                    {req?.location_type ? (
                      <View style={{ flexDirection: "row", gap: 10 }}>
                        <Ionicons name="location-outline" size={16} color="#6b7280" style={{ marginTop: 1 }} />
                        <View>
                          <Text style={{ color: "#374151", fontSize: 14 }}>{locationLabel}</Text>
                          {addressParts.length > 0 ? (
                            <Text style={{ color: "#6b7280", fontSize: 12, marginTop: 2 }}>{addressParts.join(", ")}</Text>
                          ) : null}
                        </View>
                      </View>
                    ) : null}
                    {d.notes ? (
                      <View style={{ flexDirection: "row", gap: 10 }}>
                        <Ionicons name="document-text-outline" size={16} color="#6b7280" style={{ marginTop: 1 }} />
                        <Text style={{ color: "#374151", fontSize: 14, flex: 1, lineHeight: 20 }}>{d.notes}</Text>
                      </View>
                    ) : null}
                  </View>

                  {/* Actions */}
                  {isPaid && d.booking_id ? (
                    <TouchableOpacity
                      onPress={() => {
                        setOfferDetailVisible(false);
                        navigateAfterSheetHidden(() => {
                          router.push(`/(app)/(tabs)/more/bookings/${d.booking_id}` as never);
                        });
                      }}
                      style={{
                        marginTop: 24,
                        borderRadius: 12,
                        backgroundColor: "#059669",
                        alignItems: "center",
                        justifyContent: "center",
                        paddingVertical: 14,
                      }}
                    >
                      <Text style={{ color: "#fff", fontSize: 15, fontWeight: "700" }}>{mt("viewBooking")}</Text>
                    </TouchableOpacity>
                  ) : null}
                  {canWithdraw && d.id ? (
                    <TouchableOpacity
                      onPress={() => {
                        setOfferDetailVisible(false);
                        setTimeout(() => handleWithdrawOffer(d.id), 300);
                      }}
                      style={{
                        marginTop: 24,
                        borderRadius: 12,
                        backgroundColor: "#F59E0B",
                        alignItems: "center",
                        justifyContent: "center",
                        paddingVertical: 14,
                      }}
                    >
                      <Text style={{ color: "#fff", fontSize: 15, fontWeight: "700" }}>{mt("withdrawOffer")}</Text>
                    </TouchableOpacity>
                  ) : null}
                </ScrollView>
              );
            })()}
          </Pressable>
        </Pressable>
      </Modal>
      {reportMessageId ? (
        <ContentReportSheet
          visible
          onClose={() => setReportMessageId(null)}
          targetType="message"
          targetId={reportMessageId}
          title={t("customer.contentReport.reportMessage")}
        />
      ) : null}
    </SafeAreaView>
  );
}
