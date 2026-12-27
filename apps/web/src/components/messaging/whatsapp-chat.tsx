"use client";
import { useState, useRef, useEffect, useCallback } from "react";
import { useRouter } from "next/navigation";
import { useClientMounted } from "@/hooks/use-client-mounted";
import { Send, ArrowLeft, MoreVertical, Phone, Tag, User, Mail, Copy, Check, Paperclip, X, File, Play, Trash2, Undo2, Info, Loader2, ExternalLink, Clock, MapPin, FileText, CornerDownRight, Pin, PinOff, Flag } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { VerifiedBadge } from "@/components/ui/verified-badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { fetcher, FetchError } from "@/lib/http/fetcher";
import { getDefaultMoneyLocale } from "@beautonomi/utils";
import { isPlanGateErrorCode } from "@/lib/subscriptions/subscription-upgrade-copy";
import { getSupabaseClient } from "@/lib/supabase/client";
import { toast } from "sonner";
import { format, isToday, isYesterday } from "date-fns";
import CustomOfferModal from "./custom-offer-modal";
import { CustomOfferCard } from "@beautonomi/ui/web";
import Image from "next/image";
import { cn } from "@/lib/utils";
import { useTranslation } from "@beautonomi/i18n";
import { useFeatureFlag } from "@/providers/ConfigBundleProvider";
import { FEATURE_FLAG_KEYS } from "@/lib/server/feature-flag-keys";
import { mimeMatchesAllowed, resolveUploadMime } from "@/lib/uploads/resolve-upload-mime";

interface Attachment {
  url: string;
  type: string;
  name: string;
  size?: number;
  currency?: string;
  price?: number;
  duration_minutes?: number;
  offer_id?: string;
  /** Present on custom-offer / booking-linked attachments from messaging API. */
  booking_number?: string | null;
  preferred_start_at?: string | null;
  withdrawn?: boolean;
  /** Set when file URLs are past retention or removed server-side */
  expired?: boolean;
  /** Custom offer lifecycle: pending | payment_pending | paid | expired | withdrawn | declined */
  status?: string;
  booking_id?: string | null;
  notes?: string | null;
  expiration_at?: string | null;
  request_id?: string | null;
}

interface MessageReplyTo {
  id: string;
  sender_id: string;
  sender_name: string;
  content_preview: string;
}

interface Message {
  id: string;
  conversation_id: string;
  sender_id: string;
  sender_name?: string;
  sender_role?: string;
  content: string;
  attachments?: Attachment[];
  created_at: string;
  read_at?: string;
  is_read?: boolean;
  reply_to_message_id?: string | null;
  reply_to?: MessageReplyTo | null;
}

interface Conversation {
  id: string;
  booking_id?: string;
  provider_id?: string;
  customer_id: string;
  last_message_at: string;
  unread_count: number;
  provider_name?: string;
  provider_phone?: string;
  provider_email?: string;
  customer_name?: string;
  customer_identity_verified?: boolean | null;
  customer_phone?: string | null;
  customer_email?: string | null;
  booking_number?: string;
  avatar?: string;
  customer_avatar?: string;
  is_pinned?: boolean;
}

interface WhatsAppChatProps {
  conversation: Conversation | null;
  currentUserId: string;
  onBack?: () => void;
  onConversationUpdate?: () => void;
  messagesEndpoint?: string; // Optional custom endpoint for messages
  initialOfferId?: string | null;
}

export default function WhatsAppChat({
  conversation,
  currentUserId,
  onBack,
  onConversationUpdate,
  messagesEndpoint,
  initialOfferId,
}: WhatsAppChatProps) {
  const clientMounted = useClientMounted();
  const router = useRouter();
  const { t } = useTranslation();
  const customOfferFullCheckout = useFeatureFlag(FEATURE_FLAG_KEYS.CUSTOM_OFFER_FULL_CHECKOUT);
  const [messages, setMessages] = useState<Message[]>([]);
  const [messageInput, setMessageInput] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [showCustomOfferModal, setShowCustomOfferModal] = useState(false);
  const [editOfferId, setEditOfferId] = useState<string | null>(null);
  const [copiedPhone, setCopiedPhone] = useState(false);
  const [copiedEmail, setCopiedEmail] = useState(false);
  const [hasInitiallyScrolled, setHasInitiallyScrolled] = useState(false);
  const [shouldAutoScroll, setShouldAutoScroll] = useState(false);
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [filePreviews, setFilePreviews] = useState<Array<{ file: File; preview: string }>>([]);
  const [showDeleteDialog, setShowDeleteDialog] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  // Offer detail sheet
  const [offerDetailOpen, setOfferDetailOpen] = useState(false);
  const [offerDetailLoading, setOfferDetailLoading] = useState(false);
  const [offerDetailData, setOfferDetailData] = useState<Record<string, any> | null>(null);
  // Payment option (full vs deposit) for customer Accept & Pay from chat
  const [paymentOptionOpen, setPaymentOptionOpen] = useState(false);
  const [selectedOfferIdForPayment, setSelectedOfferIdForPayment] = useState<string | null>(null);
  const [isAcceptingOffer, setIsAcceptingOffer] = useState(false);
  const [paymentQuote, setPaymentQuote] = useState<{
    pricing?: {
      totalAmount?: number;
      subtotal?: number;
      travelFee?: number;
      promotionDiscountAmount?: number;
      membershipDiscountAmount?: number;
      loyaltyDiscountAmount?: number;
      taxAmount?: number;
      serviceFeeAmount?: number;
      tipAmount?: number;
    };
    deposit?: { required?: boolean; percentage?: number; deposit_amount?: number; full_total?: number };
  } | null>(null);
  const [paymentQuoteLoading, setPaymentQuoteLoading] = useState(false);
  const [paymentOfferCurrency, setPaymentOfferCurrency] = useState<string | undefined>(undefined);
  const [decliningOfferId, setDecliningOfferId] = useState<string | null>(null);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [replyingTo, setReplyingTo] = useState<Message | null>(null);
  /** When message attachment JSON lags behind DB (e.g. after payment). */
  const [offerStatusById, setOfferStatusById] = useState<
    Record<string, { status: string; booking_id: string | null }>
  >({});
  const offerStatusByIdRef = useRef(offerStatusById);
  offerStatusByIdRef.current = offerStatusById;
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const isNearBottomRef = useRef(true);

  useEffect(() => {
    setReplyingTo(null);
  }, [conversation?.id]);

  // Determine if this is a provider chat (provider uses messagesEndpoint)
  const isProviderChat = !!messagesEndpoint;

  const getMessagePreviewText = (msg: Message): string => {
    const text = (msg.content || "").trim();
    if (text) return text.length > 120 ? `${text.slice(0, 120)}…` : text;
    const att = msg.attachments?.[0];
    if (!att) return "";
    if (att.type === "custom_offer") return t("web.messaging.whatsappChat.previewCustomOffer");
    if (att.type === "custom_request") return t("web.messaging.whatsappChat.previewCustomRequest");
    if (att.type === "custom_offer_paid") return t("web.messaging.whatsappChat.previewPaymentReceived");
    if (att.type?.startsWith("image/")) return t("web.messaging.whatsappChat.previewPhoto");
    if (att.type?.startsWith("video/")) return t("web.messaging.whatsappChat.previewVideo");
    return att.name || t("web.messaging.whatsappChat.previewAttachment");
  };

  const buildReplyPreview = (msg: Message): MessageReplyTo => ({
    id: msg.id,
    sender_id: msg.sender_id,
    sender_name:
      msg.sender_name ||
      (msg.sender_id === currentUserId
        ? t("web.messaging.whatsappChat.you")
        : isProviderChat
          ? t("web.messaging.whatsappChat.customer")
          : t("web.messaging.whatsappChat.provider")),
    content_preview: getMessagePreviewText(msg),
  });

  const resolveReplyTo = (msg: Message, list: Message[]): MessageReplyTo | null => {
    if (msg.reply_to) return msg.reply_to;
    const parentId = msg.reply_to_message_id;
    if (!parentId) return null;
    const parent = list.find((m) => m.id === parentId);
    return parent ? buildReplyPreview(parent) : null;
  };
  
  // In provider view use customer contact; in customer view use provider contact
  const contactPhone = isProviderChat ? conversation?.customer_phone : conversation?.provider_phone;
  const contactEmail = isProviderChat ? conversation?.customer_email : conversation?.provider_email;

  const handlePhoneCall = () => {
    if (!contactPhone) {
      toast.error(t("web.messaging.whatsappChat.phoneNotAvailable"));
      return;
    }
    window.location.href = `tel:${contactPhone}`;
  };

  const handleCopyPhone = async () => {
    if (!contactPhone) {
      toast.error(t("web.messaging.whatsappChat.phoneNotAvailable"));
      return;
    }
    try {
      await navigator.clipboard.writeText(contactPhone);
      setCopiedPhone(true);
      toast.success(t("web.messaging.whatsappChat.phoneCopied"));
      setTimeout(() => setCopiedPhone(false), 2000);
    } catch {
      toast.error(t("web.messaging.whatsappChat.copyPhoneFailed"));
    }
  };

  const handleCopyEmail = async () => {
    if (!contactEmail) {
      toast.error(t("web.messaging.whatsappChat.emailNotAvailable"));
      return;
    }
    try {
      await navigator.clipboard.writeText(contactEmail);
      setCopiedEmail(true);
      toast.success(t("web.messaging.whatsappChat.emailCopied"));
      setTimeout(() => setCopiedEmail(false), 2000);
    } catch {
      toast.error(t("web.messaging.whatsappChat.copyEmailFailed"));
    }
  };
  
  const handleViewProfile = () => {
    if (isProviderChat) {
      // Provider viewing customer profile
      if (!conversation?.customer_id) {
        toast.error(t("web.messaging.whatsappChat.customerInfoUnavailable"));
        return;
      }
      window.location.href = `/provider/customers/${conversation.customer_id}/profile`;
    } else {
      // Customer viewing provider profile
      if (!conversation?.provider_id) {
        toast.error(t("web.messaging.whatsappChat.providerInfoUnavailable"));
        return;
      }
      window.location.href = `/partner-profile?slug=${conversation.provider_id}`;
    }
  };

  const handleTogglePin = async () => {
    if (!conversation?.id) {
      toast.error(t("web.messaging.whatsappChat.pinMissingConversation"));
      return;
    }
    const nextPinned = !conversation.is_pinned;
    try {
      const endpoint = isProviderChat
        ? `/api/provider/conversations/${conversation.id}/pin`
        : `/api/me/conversations/${conversation.id}/pin`;
      await fetcher.patch(endpoint, { pinned: nextPinned });
      toast.success(nextPinned ? t("web.messaging.whatsappChat.chatPinned") : t("web.messaging.whatsappChat.chatUnpinned"));
      onConversationUpdate?.();
    } catch (err) {
      const message = err instanceof FetchError ? err.message : t("web.messaging.whatsappChat.pinUpdateFailed");
      toast.error(message);
    }
  };

  const handleDeleteConversation = async () => {
    if (!conversation || !conversation.id) {
      toast.error(t("web.messaging.whatsappChat.deleteMissingConversation"));
      setShowDeleteDialog(false);
      return;
    }

    setIsDeleting(true);
    try {
      const endpoint = isProviderChat
        ? `/api/provider/conversations/${conversation.id}`
        : `/api/me/conversations/${conversation.id}`;

      await fetcher.delete(endpoint);
      
      toast.success(t("web.messaging.whatsappChat.conversationDeleted"));
      setShowDeleteDialog(false);
      
      // Call onConversationUpdate to refresh the list
      if (onConversationUpdate) {
        onConversationUpdate();
      }
      
      // Navigate back to conversation list
      if (onBack) {
        onBack();
      }
    } catch (error) {
      console.error("Error deleting conversation:", error);
      toast.error(t("web.messaging.whatsappChat.deleteConversationFailed"));
    } finally {
      setIsDeleting(false);
    }
  };

  const openOfferDetail = async (offerId: string) => {
    setOfferDetailOpen(true);
    setOfferDetailLoading(true);
    setOfferDetailData(null);
    try {
      const endpoint = isProviderChat
        ? `/api/provider/custom-offers/${offerId}`
        : `/api/me/custom-offers/${offerId}`;
      const res = await fetcher.get<{ data: Record<string, any> }>(endpoint);
      setOfferDetailData(res.data);
    } catch {
      toast.error(t("web.messaging.whatsappChat.offerDetailsLoadFailed"));
      setOfferDetailOpen(false);
    } finally {
      setOfferDetailLoading(false);
    }
  };

  const handleDeclineOffer = async (offerId: string) => {
    if (!window.confirm(t("web.messaging.whatsappChat.declineOfferConfirm"))) return;
    setDecliningOfferId(offerId);
    try {
      await fetcher.post(`/api/me/custom-offers/${offerId}/decline`, {});
      toast.success(t("web.messaging.whatsappChat.offerDeclined"));
      setPaymentOptionOpen(false);
      setOfferDetailOpen(false);
      await loadMessages();
      onConversationUpdate?.();
    } catch (err) {
      toast.error(err instanceof FetchError ? err.message : t("web.messaging.whatsappChat.declineOfferFailed"));
    } finally {
      setDecliningOfferId(null);
    }
  };

  const handleRequestChanges = async (offerId: string) => {
    const note = window.prompt(t("web.messaging.whatsappChat.requestChangesPrompt"));
    if (note === null) return;
    if (!note.trim()) {
      toast.error(t("web.messaging.whatsappChat.requestChangesEmpty"));
      return;
    }
    try {
      await fetcher.post(`/api/me/custom-offers/${offerId}/request-changes`, { note: note.trim() });
      toast.success(t("web.messaging.whatsappChat.changeRequestSent"));
      setOfferDetailOpen(false);
      await loadMessages();
      onConversationUpdate?.();
    } catch (err) {
      toast.error(err instanceof FetchError ? err.message : t("web.messaging.whatsappChat.requestChangesFailed"));
    }
  };

  const handleAcceptOffer = async (offerId: string, paymentOption: "full" | "deposit" = "full") => {
    setIsAcceptingOffer(true);
    try {
      const res = await fetcher.post<{ data: { paymentUrl?: string; payment_url?: string; charged?: boolean } }>(
        `/api/me/custom-offers/${offerId}/pay`,
        { payment_option: paymentOption },
      );
      const url = res.data?.paymentUrl ?? res.data?.payment_url;
      if (url) {
        window.location.href = url;
      } else if (res.data?.charged) {
        toast.success(t("web.messaging.whatsappChat.paymentSuccessful"));
        setPaymentOptionOpen(false);
        setOfferDetailOpen(false);
        setTimeout(() => loadMessages(), 600);
      } else {
        toast.error(t("web.messaging.whatsappChat.paymentStartFailed"));
      }
    } catch (err) {
      toast.error(err instanceof FetchError ? err.message : t("web.messaging.whatsappChat.acceptOfferFailed"));
    } finally {
      setIsAcceptingOffer(false);
    }
  };

  const openPaymentDialog = async (offerId: string, currency?: string) => {
    if (customOfferFullCheckout) {
      window.location.href = `/checkout/custom-offer/${encodeURIComponent(offerId)}`;
      return;
    }
    setSelectedOfferIdForPayment(offerId);
    setPaymentOfferCurrency(currency);
    setPaymentQuote(null);
    setPaymentOptionOpen(true);
    setPaymentQuoteLoading(true);
    try {
      const res = await fetcher.get<{ data: typeof paymentQuote }>(`/api/me/custom-offers/${offerId}/quote`);
      setPaymentQuote(res.data ?? null);
    } catch {
      // Graceful fallback — dialog still works without quote data
    } finally {
      setPaymentQuoteLoading(false);
    }
  };

  const formatPaymentMoney = useCallback((amount: number, currency?: string) => {
    if (!currency) return amount.toFixed(2);
    try {
      return new Intl.NumberFormat(getDefaultMoneyLocale(), {
        style: "currency",
        currency,
        maximumFractionDigits: 2,
      }).format(amount);
    } catch {
      return `${currency} ${amount.toFixed(2)}`;
    }
  }, []);

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;

    // Validate file types and sizes
    const allowedImageTypes = ["image/jpeg", "image/jpg", "image/png", "image/webp", "image/gif", "image/heic", "image/heif"];
    const allowedVideoTypes = ["video/mp4", "video/webm", "video/quicktime", "video/x-msvideo"];
    const allowedDocTypes = ["application/pdf", "application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"];
    const allowedTypes = [...allowedImageTypes, ...allowedVideoTypes, ...allowedDocTypes];
    
    const maxImageSize = 10 * 1024 * 1024; // 10MB
    const maxVideoSize = 50 * 1024 * 1024; // 50MB
    const maxDocSize = 10 * 1024 * 1024; // 10MB

    const validFiles: File[] = [];
    const _previews: Array<{ file: File; preview: string }> = [];

    for (const file of files) {
      const resolvedType = resolveUploadMime(file.type, file.name);
      if (!mimeMatchesAllowed(file.type, file.name, allowedTypes)) {
        toast.error(t("web.messaging.whatsappChat.invalidFileType", { name: file.name }));
        continue;
      }

      let maxSize = maxDocSize;
      if (allowedImageTypes.includes(resolvedType) || resolvedType === "image/jpeg") {
        maxSize = maxImageSize;
      } else if (allowedVideoTypes.includes(resolvedType)) {
        maxSize = maxVideoSize;
      }

      if (file.size > maxSize) {
        const sizeMB = Math.round(maxSize / (1024 * 1024));
        toast.error(t("web.messaging.whatsappChat.fileTooLarge", { name: file.name, sizeMB }));
        continue;
      }

      validFiles.push(file);

      // Create preview for images
      if (allowedImageTypes.includes(resolvedType) || resolvedType.startsWith("image/")) {
        const reader = new FileReader();
        reader.onload = (e) => {
          const preview = e.target?.result as string;
          setFilePreviews((prev) => [...prev, { file, preview }]);
        };
        reader.readAsDataURL(file);
      }
    }

    if (validFiles.length > 0) {
      setSelectedFiles((prev) => [...prev, ...validFiles]);
      toast.success(t("web.messaging.whatsappChat.filesSelected", { count: validFiles.length }));
    }

    // Reset input
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  };

  const removeFile = (index: number) => {
    setSelectedFiles((prev) => prev.filter((_, i) => i !== index));
    setFilePreviews((prev) => prev.filter((_, i) => i !== index));
  };

  const clearFiles = () => {
    setSelectedFiles([]);
    setFilePreviews([]);
  };

  const isImage = (type: string) => {
    return type.startsWith("image/");
  };

  const isVideo = (type: string) => {
    return type.startsWith("video/");
  };

  // Check if user is near bottom of messages
  const checkIfNearBottom = () => {
    if (!messagesContainerRef.current) return false;
    const container = messagesContainerRef.current;
    const threshold = 100; // pixels from bottom
    const isNearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < threshold;
    isNearBottomRef.current = isNearBottom;
    setShowScrollToBottom(!isNearBottom);
    return isNearBottom;
  };

  // Scroll to bottom when new messages arrive (only if user is near bottom or it's their own message)
  useEffect(() => {
    if (messages.length === 0) return;

    // On initial load / thread switch: snap to bottom immediately, again after layout, and once more
    // after images/async content change scrollHeight (same pattern as native apps).
    if (!hasInitiallyScrolled) {
      const snap = () => {
        const container = messagesContainerRef.current;
        if (container) {
          container.scrollTo({ top: container.scrollHeight, behavior: "auto" });
        }
      };
      snap();
      requestAnimationFrame(() => {
        requestAnimationFrame(snap);
      });
      const idle = window.setTimeout(() => {
        snap();
        setHasInitiallyScrolled(true);
      }, 400);
      return () => window.clearTimeout(idle);
    }

    // For new messages, only auto-scroll if user is near bottom or should auto-scroll
    if (shouldAutoScroll || isNearBottomRef.current) {
      setTimeout(() => {
        const container = messagesContainerRef.current;
        if (container) {
          scrollToBottom(true); // Smooth scroll for new messages
          setShouldAutoScroll(false);
        }
      }, 50);
    }
  }, [messages.length, hasInitiallyScrolled, shouldAutoScroll]);
  
  // Track scroll position
  useEffect(() => {
    const container = messagesContainerRef.current;
    if (!container) return;
    
    const handleScroll = () => {
      checkIfNearBottom();
    };
    
    container.addEventListener('scroll', handleScroll);
    return () => container.removeEventListener('scroll', handleScroll);
  }, []);

  // Auto-focus input after sending message
  useEffect(() => {
    if (!isSending && messageInput === "") {
      inputRef.current?.focus();
    }
  }, [isSending, messageInput]);

  // Load messages when conversation changes. Defer realtime so React Strict Mode unmount doesn't call removeChannel before connect.
  useEffect(() => {
    if (conversation) {
      setHasInitiallyScrolled(false);
      setShouldAutoScroll(false);
      setOfferStatusById({});
      loadMessages();
      let cancelled = false;
      let unsubscribe: (() => void) | null = null;
      const timer = setTimeout(() => {
        if (!cancelled) unsubscribe = subscribeToMessages();
      }, 200);
      setTimeout(() => inputRef.current?.focus(), 100);
      return () => {
        cancelled = true;
        clearTimeout(timer);
        if (unsubscribe) {
          try {
            unsubscribe();
          } catch {
            // Ignore when channel is still connecting
          }
        }
      };
    } else {
      setMessages([]);
      setHasInitiallyScrolled(false);
      setOfferStatusById({});
    }
  }, [conversation?.id]);

  // Re-fetch custom offer rows when bubbles still show pending / payment_pending (stale attachments).
  useEffect(() => {
    if (!messages.length) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      const base = isProviderChat ? "/api/provider/custom-offers" : "/api/me/custom-offers";
      const offerIds = new Set<string>();
      for (const message of messages) {
        const first = message.attachments?.[0];
        if (!first || first.type !== "custom_offer" || !first.offer_id) continue;
        const st = (first.status || "").toLowerCase();
        if (st === "pending" || st === "payment_pending" || !st) {
          const known = offerStatusByIdRef.current[first.offer_id];
          const knownSt = (known?.status || "").toLowerCase();
          if (
            knownSt === "paid" ||
            knownSt === "declined" ||
            knownSt === "withdrawn" ||
            knownSt === "expired"
          ) {
            continue;
          }
          offerIds.add(first.offer_id);
        }
      }
      if (offerIds.size === 0 || cancelled) return;
      void (async () => {
        const patch: Record<string, { status: string; booking_id: string | null }> = {};
        await Promise.all(
          [...offerIds].map(async (oid) => {
            try {
              const res = await fetcher.get<{ data: { status?: string; booking_id?: string | null } }>(
                `${base}/${encodeURIComponent(oid)}`,
              );
              const row = res.data;
              if (!row?.status) return;
              patch[oid] = { status: row.status, booking_id: row.booking_id ?? null };
            } catch {
              /* ignore */
            }
          }),
        );
        if (!cancelled && Object.keys(patch).length > 0) {
          setOfferStatusById((prev) => ({ ...prev, ...patch }));
        }
      })();
    }, 400);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [messages, isProviderChat]);

  const scrollToBottom = (smooth: boolean = true) => {
    // Scroll the messages container, not the entire page
    const container = messagesContainerRef.current;
    if (container) {
      // Prevent any window/document scrolling
      const scrollTop = window.scrollY || document.documentElement.scrollTop;
      
      container.scrollTo({
        top: container.scrollHeight,
        behavior: smooth ? "smooth" : "auto"
      });
      
      // Restore window scroll position if it changed (shouldn't happen, but safety check)
      requestAnimationFrame(() => {
        if (window.scrollY !== scrollTop || document.documentElement.scrollTop !== scrollTop) {
          window.scrollTo(0, scrollTop);
        }
      });
    }
  };

  const loadMessages = async () => {
    if (!conversation) return;
    try {
      setIsLoading(true);
      const endpoint = messagesEndpoint
        ? `/api/provider/conversations/${conversation.id}/messages`
        : `/api/me/messages?conversation_id=${conversation.id}`;
      const response = await fetcher.get<any>(endpoint);
      // Normalize: API may return { data: [...] }, { data: { messages: [...] } }, { messages: [...] }, or raw array
      const data = response && typeof response === "object" && "data" in response ? (response as { data: any }).data : response;
      let raw: any = [];
      if (Array.isArray(data)) {
        raw = data;
      } else if (data && typeof data === "object" && "messages" in data) {
        const m = (data as { messages: any }).messages;
        raw = Array.isArray(m) ? m : [];
      } else if (data && typeof data === "object" && "data" in data) {
        const d = (data as { data: any }).data;
        raw = Array.isArray(d) ? d : [];
      }
      const list: Message[] = Array.isArray(raw) ? raw : [];
      const transformed = list.map((msg: any) => ({
        ...msg,
        sender_role: msg.sender_type || msg.sender_role,
      }));
      transformed.sort((a, b) =>
        new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
      );
      setMessages(transformed);
    } catch (err) {
      setMessages([]);
      toast.error(t("web.messaging.whatsappChat.loadMessagesFailed"));
      console.error("Error loading messages:", err);
    } finally {
      setIsLoading(false);
    }
  };

  const subscribeToMessages = () => {
    if (!conversation) return () => {};
    
    const supabase = getSupabaseClient();
    const channelName = `messages:${conversation.id}`;
    const channel = supabase
      .channel(channelName)
      .on(
        "postgres_changes",
        {
          event: "INSERT",
          schema: "public",
          table: "messages",
          filter: `conversation_id=eq.${conversation.id}`,
        },
        (payload) => {
          const newMessage = payload.new as Message;
          setMessages((prev) => {
            const safePrev = Array.isArray(prev) ? prev : [];
            // Remove any temporary optimistic messages with same content from same sender
            const filtered = safePrev.filter((m) => 
              !(m.id.startsWith('temp-') && 
                m.sender_id === newMessage.sender_id && 
                m.content === newMessage.content &&
                Math.abs(new Date(m.created_at).getTime() - new Date(newMessage.created_at).getTime()) < 5000)
            );
            
            // Avoid duplicates (check by ID)
            if (filtered.some((m) => m.id === newMessage.id)) {
              return filtered;
            }

            const withReply: Message = {
              ...newMessage,
              reply_to: resolveReplyTo(newMessage, filtered),
            };
            
            // Add new message and sort to maintain order
            const updated = [...filtered, withReply];
            updated.sort((a, b) => 
              new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
            );
            
            // Auto-scroll if it's a new message from current user or user is near bottom
            const isOwnMessage = newMessage.sender_id === currentUserId;
            if (isOwnMessage || isNearBottomRef.current) {
              setShouldAutoScroll(true);
            }
            return updated;
          });
          // Only update conversation list if it's not our own message (to avoid duplicate updates)
          // For own messages, we already handled it optimistically
          if (onConversationUpdate && newMessage.sender_id !== currentUserId) {
            // Debounce the update to prevent excessive calls
            setTimeout(() => {
              onConversationUpdate();
            }, 500);
          }
        }
      )
      .on(
        "postgres_changes",
        {
          event: "UPDATE",
          schema: "public",
          table: "messages",
          filter: `conversation_id=eq.${conversation.id}`,
        },
        (payload) => {
          // Merge read status AND attachments so offer lifecycle patches update live.
          const updatedMessage = payload.new as Message;
          setMessages((prev) => {
            const safePrev = Array.isArray(prev) ? prev : [];
            return safePrev.map((msg) =>
              msg.id === updatedMessage.id
                ? {
                    ...msg,
                    read_at: updatedMessage.read_at,
                    is_read: updatedMessage.is_read,
                    // Merge updated attachments (e.g. offer status patch by webhook)
                    attachments: Array.isArray(updatedMessage.attachments) && updatedMessage.attachments.length > 0
                      ? updatedMessage.attachments
                      : msg.attachments,
                    content: updatedMessage.content || msg.content,
                  }
                : msg
            );
          });
        }
      )
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          console.log(`Subscribed to messages for conversation ${conversation.id}`);
        }
      });

    // Second channel: custom_offers status changes so offer cards update immediately
    // when a customer pays, without waiting for the message attachment patch.
    // RLS ensures we only receive rows the authenticated user can read.
    const offerChannel = supabase
      .channel(`${channelName}-offers`)
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "custom_offers" },
        (payload) => {
          const row = payload.new as { id?: string; status?: string; booking_id?: string | null };
          const oid = row.id;
          const status = row.status;
          const bookingId = row.booking_id ?? null;
          if (!oid || !status) return;
          setOfferStatusById((prev) => {
            if (!(oid in prev) && status === "pending") return prev;
            return { ...prev, [oid]: { status, booking_id: bookingId } };
          });
        },
      )
      .subscribe();

    return () => {
      try {
        supabase.removeChannel(channel);
      } catch {
        // Ignore when channel is still connecting (e.g. React Strict Mode unmount)
      }
      try {
        supabase.removeChannel(offerChannel);
      } catch {
        // Ignore
      }
    };
  };

  const sendMessage = async () => {
    if ((!messageInput.trim() && selectedFiles.length === 0) || !conversation || isSending || isUploading) return;

    const messageContent = messageInput.trim();
    const tempId = `temp-${Date.now()}`;
    let uploadedAttachments: Attachment[] = [];

    // Upload files first if any
    if (selectedFiles.length > 0) {
      try {
        setIsUploading(true);
        const formData = new FormData();
        formData.append("conversation_id", conversation.id);
        selectedFiles.forEach((file) => {
          formData.append("files", file);
        });

        const uploadResponse = await fetch("/api/me/messages/upload", {
          method: "POST",
          body: formData,
        });

        if (!uploadResponse.ok) {
          const error = await uploadResponse.json();
          throw new Error(error.error?.message || t("web.messaging.whatsappChat.uploadFilesFailed"));
        }

        const uploadData = await uploadResponse.json();
        uploadedAttachments = uploadData.data?.attachments || [];
      } catch (err: any) {
        toast.error(err.message || t("web.messaging.whatsappChat.uploadFilesFailed"));
        setIsUploading(false);
        return;
      } finally {
        setIsUploading(false);
      }
    }

    // Optimistic UI update - show message immediately
    const replyTarget = replyingTo;
    const optimisticMessage: Message = {
      id: tempId,
      conversation_id: conversation.id,
      sender_id: currentUserId,
      content: messageContent || (uploadedAttachments.length > 0 ? t("web.messaging.whatsappChat.optimisticAttachment") : ""),
      attachments: uploadedAttachments,
      created_at: new Date().toISOString(),
      read_at: undefined,
      reply_to_message_id: replyTarget?.id ?? null,
      reply_to: replyTarget ? buildReplyPreview(replyTarget) : null,
    };
    
    setMessages((prev) => {
      const safePrev = Array.isArray(prev) ? prev : [];
      const updated = [...safePrev, optimisticMessage];
      updated.sort((a, b) =>
        new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
      );
      return updated;
    });
    setMessageInput("");
    clearFiles();
    setReplyingTo(null);
    setShouldAutoScroll(true); // Auto-scroll for own messages
    
    try {
      setIsSending(true);
      const replyPayload = replyTarget?.id ? { reply_to_message_id: replyTarget.id } : {};
      // Use custom endpoint if provided, otherwise use default
      if (messagesEndpoint) {
        // For provider endpoint: /api/provider/conversations/[id]/messages
        await fetcher.post(`/api/provider/conversations/${conversation.id}/messages`, {
          content: messageContent || "",
          attachments: uploadedAttachments,
          ...replyPayload,
        });
      } else {
        // For customer endpoint: /api/me/messages
        await fetcher.post("/api/me/messages", {
          conversation_id: conversation.id,
          content: messageContent || "",
          attachments: uploadedAttachments,
          ...replyPayload,
        });
      }
      // Real-time subscription will update with actual message (replacing temp one)
      // Don't call onConversationUpdate here - let the subscription handle it
      // This prevents duplicate reloads and keeps the UI seamless
    } catch (err) {
      // Remove optimistic message on error
      setMessages((prev) => (Array.isArray(prev) ? prev : []).filter((m) => m.id !== tempId));
      
      let errorMessage = t("web.messaging.whatsappChat.sendMessageFailed");
      if (err instanceof FetchError) {
        errorMessage = err.message || t("web.messaging.whatsappChat.sendMessageFailed");
        if (isProviderChat && isPlanGateErrorCode(err.code)) {
          toast.error(errorMessage, {
            action: {
              label: t("web.messaging.whatsappChat.viewPlans"),
              onClick: () => {
                window.location.assign("/provider/subscription");
              },
            },
          });
          console.error("Error sending message:", err);
          setMessageInput(messageContent);
          if (replyTarget) setReplyingTo(replyTarget);
          setSelectedFiles(selectedFiles);
          return;
        }
      }
      
      toast.error(errorMessage);
      console.error("Error sending message:", err);
      // Restore message input, reply target, and files
      setMessageInput(messageContent);
      if (replyTarget) setReplyingTo(replyTarget);
      setSelectedFiles(selectedFiles);
    } finally {
      setIsSending(false);
    }
  };

  const formatMessageTime = (dateString: string) => {
    if (!clientMounted) return "\u2013";
    const date = new Date(dateString);
    if (isToday(date)) {
      return format(date, "HH:mm");
    } else if (isYesterday(date)) {
      return t("web.messaging.whatsappChat.yesterday");
    } else {
      return format(date, "dd/MM/yyyy");
    }
  };

  const getContactName = () => {
    if (!conversation) return "";
    // For provider chat, show customer name; for customer chat, show provider name
    if (isProviderChat) {
      return conversation.customer_name || t("web.messaging.whatsappChat.customer");
    } else {
      return conversation.provider_name || t("web.messaging.whatsappChat.provider");
    }
  };

  const getContactAvatar = () => {
    if (!conversation) return "";
    // For provider chat, show customer avatar; for customer chat, show provider avatar
    if (isProviderChat) {
      return conversation.customer_avatar || conversation.avatar || "";
    } else {
      return conversation.avatar || "";
    }
  };

  if (!conversation) {
    return (
      <div className="flex flex-col h-full bg-[#f0f2f5] items-center justify-center">
        <div className="text-center p-8">
          <div className="w-16 h-16 rounded-full bg-primary mx-auto mb-4 flex items-center justify-center">
            <Send className="w-8 h-8 text-white" />
          </div>
          <p className="text-[#667781] text-sm">{t("web.messaging.whatsappChat.selectConversation")}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col h-full min-h-0 bg-gray-100 overflow-hidden relative">
      {/* Header - Beautonomi brand (column header; scroll is messages only) */}
      <div className="bg-primary text-white px-3 md:px-4 py-3 flex items-center gap-2 md:gap-3 shadow-md z-20 flex-shrink-0">
        {onBack && (
          <button
            onClick={onBack}
            className="md:hidden p-2 -ms-1 hover:bg-white/10 rounded-full transition-colors active:bg-white/20"
            aria-label={t("web.messaging.whatsappChat.backToConversations")}
          >
            <ArrowLeft className="w-6 h-6" />
          </button>
        )}
        <Avatar className="w-9 h-9 md:w-10 md:h-10 border-2 border-white/20 flex-shrink-0">
          <AvatarImage src={getContactAvatar()} alt={getContactName()} />
          <AvatarFallback className="bg-white/20 text-white">
            {getContactName().charAt(0).toUpperCase()}
          </AvatarFallback>
        </Avatar>
        <div className="flex-1 min-w-0">
          <h2 className="font-semibold text-sm md:text-base truncate flex items-center gap-1.5">
            <span className="truncate">{getContactName()}</span>
            {isProviderChat && conversation.customer_identity_verified ? (
              <VerifiedBadge verified iconOnly className="text-white" />
            ) : null}
          </h2>
          {conversation.booking_number && (
            <p className="text-xs text-white/80 truncate">{t("web.messaging.whatsappChat.bookingNumber", { number: conversation.booking_number })}</p>
          )}
        </div>
        <div className="flex items-center gap-1 md:gap-2">
          {isProviderChat && conversation.customer_id && (
            <button
              onClick={() => setShowCustomOfferModal(true)}
              className="p-2 hover:bg-white/10 active:bg-white/20 rounded-full transition-colors"
              title={t("web.messaging.whatsappChat.sendCustomOffer")}
            >
              <Tag className="w-5 h-5" />
            </button>
          )}
          {contactPhone && (
            <button
              onClick={handlePhoneCall}
              className="p-2 hover:bg-white/10 active:bg-white/20 rounded-full transition-colors"
              title={isProviderChat ? t("web.messaging.whatsappChat.callClient") : t("web.messaging.whatsappChat.call")}
            >
              <Phone className="w-5 h-5" />
            </button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                className="p-2 hover:bg-white/10 active:bg-white/20 rounded-full transition-colors flex items-center gap-1"
                title={isProviderChat ? t("web.messaging.whatsappChat.clientDetailsOptions") : t("web.messaging.whatsappChat.moreOptions")}
                aria-label={isProviderChat ? t("web.messaging.whatsappChat.clientDetailsAndOptions") : t("web.messaging.whatsappChat.moreOptions")}
              >
                {isProviderChat ? (
                  <>
                    <Info className="w-5 h-5 md:w-5 md:h-5" />
                    <span className="hidden sm:inline text-xs font-medium">{t("web.messaging.whatsappChat.details")}</span>
                  </>
                ) : (
                  <MoreVertical className="w-5 h-5" />
                )}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56 bg-white">
              {isProviderChat && conversation.customer_id && (
                <>
                  <DropdownMenuItem onClick={() => setShowCustomOfferModal(true)}>
                    <Tag className="w-4 h-4 me-2" />
                    {t("web.messaging.whatsappChat.sendCustomOffer")}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={handleViewProfile}>
                    <User className="w-4 h-4 me-2" />
                    {t("web.messaging.whatsappChat.viewCustomerProfile")}
                  </DropdownMenuItem>
                  {(contactPhone || contactEmail) && <DropdownMenuSeparator />}
                </>
              )}
              {conversation.provider_id && !isProviderChat && (
                <DropdownMenuItem onClick={handleViewProfile}>
                  <User className="w-4 h-4 me-2" />
                  {t("web.messaging.whatsappChat.viewProviderProfile")}
                </DropdownMenuItem>
              )}
              {contactPhone && (
                <>
                  <DropdownMenuItem onClick={handleCopyPhone}>
                    {copiedPhone ? (
                      <>
                        <Check className="w-4 h-4 me-2" />
                        {t("web.messaging.whatsappChat.copied")}
                      </>
                    ) : (
                      <>
                        <Copy className="w-4 h-4 me-2" />
                        {isProviderChat ? t("web.messaging.whatsappChat.copyClientPhone") : t("web.messaging.whatsappChat.copyPhoneNumber")}
                      </>
                    )}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={handlePhoneCall}>
                    <Phone className="w-4 h-4 me-2" />
                    {t("web.messaging.whatsappChat.callPhone", { phone: contactPhone })}
                  </DropdownMenuItem>
                </>
              )}
              {contactEmail && (
                <DropdownMenuItem onClick={handleCopyEmail}>
                  {copiedEmail ? (
                    <>
                      <Check className="w-4 h-4 me-2" />
                      {t("web.messaging.whatsappChat.copied")}
                    </>
                  ) : (
                    <>
                      <Mail className="w-4 h-4 me-2" />
                      {isProviderChat ? t("web.messaging.whatsappChat.copyClientEmail") : t("web.messaging.whatsappChat.copyEmail")}
                    </>
                  )}
                </DropdownMenuItem>
              )}
              {conversation.id && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    onClick={() =>
                      router.push(
                        `/account-settings/safety/report-user?conversationId=${encodeURIComponent(conversation.id)}`,
                      )
                    }
                  >
                    <Flag className="w-4 h-4 me-2" />
                    {t("web.messaging.whatsappChat.reportThisPerson")}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => void handleTogglePin()}>
                    {conversation.is_pinned ? (
                      <>
                        <PinOff className="w-4 h-4 me-2" />
                        {t("web.messaging.whatsappChat.unpinChat")}
                      </>
                    ) : (
                      <>
                        <Pin className="w-4 h-4 me-2" />
                        {t("web.messaging.whatsappChat.pinChat")}
                      </>
                    )}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => setShowDeleteDialog(true)}
                    className="text-red-600 focus:text-red-600 focus:bg-red-50"
                  >
                    <Trash2 className="w-4 h-4 me-2" />
                    {t("web.messaging.whatsappChat.deleteConversation")}
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {/* Delete Confirmation Dialog */}
      <AlertDialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("web.messaging.whatsappChat.deleteConversation")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("web.messaging.whatsappChat.deleteConversationDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={isDeleting}>{t("web.messaging.whatsappChat.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={handleDeleteConversation}
              disabled={isDeleting}
              className="bg-red-600 hover:bg-red-700 focus:ring-red-600"
            >
              {isDeleting ? t("web.messaging.whatsappChat.deleting") : t("web.messaging.whatsappChat.delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Messages Area - Scrollable container */}
      <div
        ref={messagesContainerRef}
        className="flex-1 min-h-0 overflow-y-auto overflow-x-hidden overscroll-y-contain p-3 md:p-4 pb-2 md:pb-4 space-y-2 bg-[#efeae2] bg-[url('data:image/svg+xml,%3Csvg%20width%3D%2260%22%20height%3D%2260%22%20viewBox%3D%220%200%2060%2060%22%20xmlns%3D%22http%3A//www.w3.org/2000/svg%22%3E%3Cg%20fill%3D%22none%22%20fill-rule%3D%22evenodd%22%3E%3Cg%20fill%3D%22%23ddded6%22%20fill-opacity%3D%220.4%22%3E%3Cpath%20d%3D%22M36%2034v-4h-2v4h-4v2h4v4h2v-4h4v-2h-4zm0-30V0h-2v4h-4v2h4v4h2V6h4V4h-4zM6%2034v-4H4v4H0v2h4v4h2v-4h4v-2H6zM6%204V0H4v4H0v2h4v4h2V6h4V4H6z%22/%3E%3C/g%3E%3C/g%3E%3C/svg%3E')] messages-container"
        style={{
          scrollBehavior: "smooth",
          WebkitOverflowScrolling: "touch",
        }}
      >
        {isLoading ? (
          <div className="flex items-center justify-center h-full">
            <div className="text-[#667781] text-sm">{t("web.messaging.whatsappChat.loadingMessages")}</div>
          </div>
        ) : (() => {
          const messageList = Array.isArray(messages) ? messages : [];
          return messageList.length === 0 ? (
            <div className="flex items-center justify-center h-full">
              <div className="text-center">
                <p className="text-[#667781] text-sm">{t("web.messaging.whatsappChat.noMessagesYet")}</p>
                <p className="text-[#667781] text-xs mt-1">{t("web.messaging.whatsappChat.startConversation")}</p>
              </div>
            </div>
          ) : (
          messageList.map((message, index) => {
            const isOwnMessage = message.sender_id === currentUserId;
            const quotedReply = resolveReplyTo(message, messageList);
            const _showTime =
              index === messageList.length - 1 ||
              new Date(message.created_at).getTime() -
                new Date(messageList[index + 1]?.created_at || message.created_at).getTime() >
                300000; // 5 minutes

            return (
              <div
                key={message.id}
                className={`group flex items-end gap-1 ${isOwnMessage ? "justify-end" : "justify-start"}`}
              >
                <button
                  type="button"
                  onClick={() => {
                    setReplyingTo(message);
                    inputRef.current?.focus();
                  }}
                  className={cn(
                    "shrink-0 p-1.5 rounded-full text-[#667781] hover:bg-white/80 hover:text-primary transition-opacity",
                    "opacity-100 md:opacity-0 md:group-hover:opacity-100",
                    "focus:opacity-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
                    isOwnMessage ? "order-first" : "order-last"
                  )}
                  title={t("web.messaging.whatsappChat.reply")}
                  aria-label={t("web.messaging.whatsappChat.replyToMessage")}
                >
                  <CornerDownRight className="w-4 h-4" />
                </button>
                <div
                  id={`msg-${message.id}`}
                  className={`max-w-[85%] md:max-w-[60%] rounded-lg px-3 py-2 shadow-sm ${
                    isOwnMessage
                      ? "bg-[#FFE5F0] rounded-tr-none"
                      : "bg-white rounded-tl-none"
                  }`}
                >
                  {!isOwnMessage && message.sender_name && (
                    <p className="text-xs font-semibold text-primary mb-1">
                      {message.sender_name}
                    </p>
                  )}
                  {quotedReply ? (
                    <div
                      className={cn(
                        "mb-2 rounded-md border-s-4 ps-2 py-1 pe-1 text-xs cursor-pointer",
                        quotedReply.sender_id === currentUserId
                          ? "border-primary/60 bg-primary/5"
                          : "border-primary bg-[#f5f6f6]"
                      )}
                      role="button"
                      tabIndex={0}
                      onClick={() => {
                        const el = document.getElementById(`msg-${quotedReply.id}`);
                        el?.scrollIntoView({ behavior: "smooth", block: "center" });
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          document.getElementById(`msg-${quotedReply.id}`)?.scrollIntoView({
                            behavior: "smooth",
                            block: "center",
                          });
                        }
                      }}
                    >
                      <p className="font-semibold text-primary truncate">{quotedReply.sender_name}</p>
                      <p className="text-[#667781] line-clamp-2 break-words">{quotedReply.content_preview}</p>
                    </div>
                  ) : null}
                  {Array.isArray(message.attachments) &&
                  message.attachments.length > 0 &&
                  message.attachments[0]?.type === "custom_offer" ? (() => {
                    const att = message.attachments[0];
                    const oid = att.offer_id ?? "";
                    const ov = oid ? offerStatusById[oid] : undefined;
                    return (
                    <div className="space-y-2">
                      {message.content && (
                        <p className="text-sm text-[#111b21]">{message.content}</p>
                      )}
                      <CustomOfferCard
                        attachment={att}
                        statusOverride={ov}
                        isMe={message.sender_id === currentUserId}
                        role={isProviderChat ? "provider" : "customer"}
                        onClick={() => att.offer_id && openOfferDetail(att.offer_id)}
                        onAccept={() => {
                          void openPaymentDialog(att.offer_id!, att.currency);
                        }}
                        onDecline={() => att.offer_id && void handleDeclineOffer(att.offer_id)}
                        onRequestChanges={() => att.offer_id && void handleRequestChanges(att.offer_id)}
                        isDeclineLoading={decliningOfferId === att.offer_id}
                        onResume={() => {
                          void openPaymentDialog(att.offer_id!, att.currency);
                        }}
                        onViewBooking={() => {
                          const bid = ov?.booking_id ?? att.booking_id ?? null;
                          if (bid) window.location.href = `/account-settings/bookings/${bid}`;
                        }}
                        onWithdraw={async () => {
                          try {
                            await fetcher.post(`/api/provider/custom-offers/${att.offer_id}/retract`, {});
                            toast.success(t("web.messaging.whatsappChat.offerWithdrawn"));
                            loadMessages();
                            onConversationUpdate?.();
                          } catch {
                            toast.error(t("web.messaging.whatsappChat.retractOfferFailed"));
                          }
                        }}
                        onEdit={() => {
                          setEditOfferId(att.offer_id ?? null);
                          setShowCustomOfferModal(true);
                        }}
                      />
                    </div>
                    );
                  })() : Array.isArray(message.attachments) &&
                    message.attachments.length > 0 &&
                    message.attachments[0]?.type === "custom_request" ? (
                    <div className="space-y-2">
                      <p className="text-sm text-[#111b21]">{message.content}</p>
                      <div className="rounded-md border border-primary/20 bg-white/50 p-3">
                        <div className="text-sm font-semibold text-[#111b21]">{t("web.messaging.whatsappChat.customRequest")}</div>
                        <div className="text-xs text-[#667781] mt-1">
                          {messagesEndpoint ? (
                            <>
                              {t("web.messaging.whatsappChat.trackInCustomRequests")}{" "}
                              <a
                                href="/provider/custom-requests"
                                className="underline text-primary"
                              >
                                {t("web.messaging.whatsappChat.customRequestsLink")}
                              </a>
                            </>
                          ) : (
                            <>
                              {t("web.messaging.whatsappChat.viewRespondCustomRequests")}{" "}
                              <a
                                href="/account-settings/custom-requests"
                                className="underline text-primary"
                              >
                                {t("web.messaging.whatsappChat.customRequestsLink")}
                              </a>
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                  ) : Array.isArray(message.attachments) &&
                    message.attachments.length > 0 &&
                    message.attachments[0]?.type === "custom_offer_paid" ? (
                    <div className="space-y-2">
                      {message.content && (
                        <p className="text-sm text-[#111b21]">{message.content}</p>
                      )}
                      <div className="rounded-xl bg-emerald-50 border border-emerald-200 p-3 flex items-start gap-3">
                        <div className="text-emerald-600 text-xl mt-0.5">✓</div>
                        <div className="flex-1 min-w-0">
                          <div className="text-sm font-semibold text-emerald-800">{t("web.messaging.whatsappChat.paymentReceivedConfirmed")}</div>
                          {message.attachments[0]?.booking_number && (
                            <div className="text-xs text-emerald-600 mt-0.5">#{message.attachments[0].booking_number}</div>
                          )}
                          {message.attachments[0]?.booking_id && (
                            <a
                              href={
                                isProviderChat
                                  ? `/provider/bookings/${message.attachments[0].booking_id}`
                                  : `/account-settings/bookings/${message.attachments[0].booking_id}`
                              }
                              className="text-xs text-emerald-700 underline mt-1 inline-block"
                            >
                              {t("web.messaging.whatsappChat.viewBookingArrow")}
                            </a>
                          )}
                        </div>
                      </div>
                    </div>
                  ) : (
                    <>
                      {/* Display attachments (excluding custom_offer types which are handled above) */}
                      {Array.isArray(message.attachments) && 
                       message.attachments.length > 0 && 
                       message.attachments.filter(a => a.type !== "custom_offer" && a.type !== "custom_request" && a.type !== "custom_offer_paid").length > 0 && (
                        <div className="space-y-2 mb-2">
                          {message.attachments
                            .filter(a => a.type !== "custom_offer" && a.type !== "custom_request" && a.type !== "custom_offer_paid")
                            .map((attachment, idx) => (
                            <div key={idx} className="rounded-lg overflow-hidden">
                              {attachment.expired || !attachment.url ? (
                                <div className="flex items-center gap-2 p-3 bg-gray-100/80 rounded-lg border border-dashed border-gray-300 text-sm text-[#667781]">
                                  <File className="w-5 h-5 shrink-0 opacity-60" />
                                  <span>{t("web.messaging.whatsappChat.attachmentExpiredNamed", { name: attachment.name || t("web.messaging.whatsappChat.previewAttachment") })}</span>
                                </div>
                              ) : isImage(attachment.type) ? (
                                <div className="relative max-w-full">
                                  <Image
                                    src={attachment.url}
                                    alt={attachment.name || t("web.messaging.whatsappChat.imageAlt")}
                                    width={300}
                                    height={300}
                                    className="rounded-lg object-cover max-w-full h-auto cursor-pointer"
                                    onClick={() => window.open(attachment.url, "_blank")}
                                    unoptimized
                                  />
                                </div>
                              ) : isVideo(attachment.type) ? (
                                <div className="relative max-w-full">
                                  <video
                                    src={attachment.url}
                                    controls
                                    className="rounded-lg max-w-full h-auto max-h-[400px]"
                                    preload="metadata"
                                  >
                                    {t("web.messaging.whatsappChat.videoNotSupported")}
                                  </video>
                                </div>
                              ) : (
                                <a
                                  href={attachment.url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="flex items-center gap-2 p-2 bg-white/50 rounded border border-gray-200 hover:bg-white/70 transition-colors"
                                >
                                  <File className="w-5 h-5 text-primary" />
                                  <span className="text-sm text-[#111b21] truncate flex-1">
                                    {attachment.name || t("web.messaging.whatsappChat.document")}
                                  </span>
                                  <span className="text-xs text-[#667781]">
                                    {attachment.size ? t("web.messaging.whatsappChat.sizeKb", { size: Math.round(attachment.size / 1024) }) : ""}
                                  </span>
                                </a>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                      {/* Message content */}
                      {message.content && (
                        <p className="text-sm text-[#111b21] whitespace-pre-wrap break-words whatsapp-message-bubble">
                          {message.content}
                        </p>
                      )}
                    </>
                  )}
                  <div className="flex items-center justify-end gap-1 mt-1">
                    <span className="text-[10px] text-[#667781]">
                      {formatMessageTime(message.created_at)}
                    </span>
                    {isOwnMessage && (
                      <span 
                        className={`text-[10px] ${
                          message.read_at 
                            ? "text-primary"
                            : "text-[#667781]"
                        }`}
                        title={
                          message.read_at 
                            ? t("web.messaging.whatsappChat.read")
                            : t("web.messaging.whatsappChat.delivered")
                        }
                      >
                        {message.read_at ? "✓✓" : "✓"}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            );
          })
          ); })()}
        <div ref={messagesEndRef} />
      </div>

      {/* Scroll to Bottom Button */}
      {showScrollToBottom && (
        <button
          onClick={() => scrollToBottom(true)}
          className="absolute bottom-[90px] right-4 z-30 w-10 h-10 bg-white rounded-full shadow-lg border border-gray-200 flex items-center justify-center text-[#667781] hover:text-[#111b21] hover:bg-gray-50 transition-all hover:scale-105 active:scale-95"
          aria-label={t("web.messaging.whatsappChat.scrollToBottom")}
        >
          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 14l-7 7m0 0l-7-7m7 7V3" />
          </svg>
        </button>
      )}

      {/* File Previews */}
      {selectedFiles.length > 0 && (
        <div className="bg-white px-3 md:px-4 py-2 border-t border-gray-200 flex-shrink-0 relative z-10">
          <div className="flex items-start gap-2 overflow-x-auto pb-2">
            {selectedFiles.map((file, index) => (
              <div key={index} className="relative flex-shrink-0">
                {isImage(file.type) ? (
                  <div className="relative w-20 h-20 rounded-lg overflow-hidden border border-gray-200">
                    <Image
                      src={filePreviews.find(p => p.file === file)?.preview || ""}
                      alt={file.name}
                      fill
                      className="object-cover"
                      unoptimized
                    />
                    <button
                      onClick={() => removeFile(index)}
                      className="absolute top-1 right-1 bg-red-500 text-white rounded-full p-1 hover:bg-red-600 transition-colors"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                ) : (
                  <div className="relative w-20 h-20 rounded-lg border border-gray-200 bg-gray-100 flex items-center justify-center">
                    {isVideo(file.type) ? (
                      <Play className="w-6 h-6 text-primary" />
                    ) : (
                      <File className="w-6 h-6 text-primary" />
                    )}
                    <button
                      onClick={() => removeFile(index)}
                      className="absolute top-1 right-1 bg-red-500 text-white rounded-full p-1 hover:bg-red-600 transition-colors"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                )}
                <p className="text-xs text-[#667781] mt-1 truncate w-20" title={file.name}>
                  {file.name}
                </p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Reply composer preview */}
      {replyingTo ? (
        <div className="bg-[#f0f2f5] px-3 md:px-4 py-2 border-t border-gray-200 flex items-start gap-2 flex-shrink-0 relative z-10">
          <div className="w-1 self-stretch rounded-full bg-primary shrink-0" aria-hidden />
          <div className="flex-1 min-w-0">
            <p className="text-xs font-semibold text-primary truncate">
              {replyingTo.sender_id === currentUserId
                ? t("web.messaging.whatsappChat.you")
                : replyingTo.sender_name || getContactName()}
            </p>
            <p className="text-xs text-[#667781] line-clamp-2 break-words">
              {getMessagePreviewText(replyingTo)}
            </p>
          </div>
          <button
            type="button"
            onClick={() => setReplyingTo(null)}
            className="p-1 rounded-full text-[#667781] hover:bg-white/80 shrink-0"
            aria-label={t("web.messaging.whatsappChat.cancelReply")}
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      ) : null}

      {/* Input area: in-flow footer; provider shell adds bottom padding for mobile nav */}
      <div
        className={cn(
          "bg-white px-3 md:px-4 py-2 md:py-3 border-t border-gray-200 flex-shrink-0 relative z-10",
          "pb-[max(0.5rem,env(safe-area-inset-bottom,0px))] md:pb-2"
        )}
      >
        <div className="flex items-end gap-2">
          {/* Hidden file input */}
          <input
            ref={fileInputRef}
            type="file"
            multiple
            accept="image/*,video/*,.pdf,.doc,.docx"
            onChange={handleFileSelect}
            className="hidden"
          />
          
          {/* Attachment button */}
          <button
            onClick={() => fileInputRef.current?.click()}
            disabled={isSending || isUploading}
            className="p-2 hover:bg-gray-100 active:bg-gray-200 rounded-full transition-colors disabled:opacity-50 disabled:cursor-not-allowed flex-shrink-0"
            title={t("web.messaging.whatsappChat.attachFile")}
          >
            <Paperclip className="w-5 h-5 text-primary" />
          </button>
          
          <div className="flex-1 relative">
            <Input
              ref={inputRef}
              value={messageInput}
              onChange={(e) => setMessageInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  sendMessage();
                }
              }}
              placeholder={selectedFiles.length > 0 ? t("web.messaging.whatsappChat.captionPlaceholder") : t("web.messaging.whatsappChat.typeMessage")}
              className="rounded-full border-gray-200 bg-gray-100 focus:bg-white focus:border-primary pe-12 py-5 md:py-6 text-sm md:text-base message-input"
              disabled={isSending || isUploading}
              autoFocus
            />
          </div>
          <Button
            onClick={sendMessage}
            disabled={(!messageInput.trim() && selectedFiles.length === 0) || isSending || isUploading}
            className="rounded-full bg-primary hover:bg-primary-hover active:bg-primary-hover text-white p-2.5 md:p-3 h-auto w-auto min-w-[44px] md:min-w-[48px] disabled:opacity-50 disabled:cursor-not-allowed transition-colors flex-shrink-0"
          >
            {isUploading ? (
              <div className="w-5 h-5 border-2 border-white border-t-transparent rounded-full animate-spin" />
            ) : (
              <Send className="w-5 h-5" />
            )}
          </Button>
        </div>
      </div>

      {/* Custom Offer Modal (provider: create / edit) */}
      {isProviderChat && conversation.customer_id && (
        <CustomOfferModal
          isOpen={showCustomOfferModal}
          onClose={() => {
            setShowCustomOfferModal(false);
            setEditOfferId(null);
          }}
          customerId={conversation.customer_id}
          customerName={conversation.customer_name}
          conversationId={conversation.id}
          editOfferId={editOfferId}
          onSuccess={() => {
            setEditOfferId(null);
            setTimeout(() => {
              loadMessages();
              if (onConversationUpdate) {
                onConversationUpdate();
              }
            }, 300);
          }}
        />
      )}

      {/* Payment Option Dialog (customer: full vs deposit) */}
      <Dialog open={paymentOptionOpen} onOpenChange={(open) => { if (!isAcceptingOffer) setPaymentOptionOpen(open); }}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{t("web.messaging.whatsappChat.completePaymentTitle")}</DialogTitle>
            <DialogDescription>{t("web.messaging.whatsappChat.completePaymentDesc")}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3 py-2">
            {paymentQuoteLoading ? (
              <div className="flex items-center justify-center py-4">
                <Loader2 className="w-5 h-5 animate-spin text-primary" />
              </div>
            ) : (
              <>
                {paymentQuote?.pricing ? (
                  <div className="rounded-lg border border-emerald-100 bg-emerald-50/50 p-3 text-sm space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-gray-600">{t("web.messaging.whatsappChat.serviceSubtotal")}</span>
                      <span className="font-medium text-gray-900">{formatPaymentMoney(Number(paymentQuote.pricing.subtotal ?? 0), paymentOfferCurrency)}</span>
                    </div>
                    {Number(paymentQuote.pricing.travelFee ?? 0) > 0 && (
                      <div className="flex items-center justify-between">
                        <span className="text-gray-600">{t("web.messaging.whatsappChat.travelFee")}</span>
                        <span className="font-medium text-gray-900">{formatPaymentMoney(Number(paymentQuote.pricing.travelFee ?? 0), paymentOfferCurrency)}</span>
                      </div>
                    )}
                    {Number(paymentQuote.pricing.promotionDiscountAmount ?? 0) > 0 && (
                      <div className="flex items-center justify-between">
                        <span className="text-emerald-700">{t("web.messaging.whatsappChat.promotionDiscount")}</span>
                        <span className="font-medium text-emerald-700">-{formatPaymentMoney(Number(paymentQuote.pricing.promotionDiscountAmount ?? 0), paymentOfferCurrency)}</span>
                      </div>
                    )}
                    {Number(paymentQuote.pricing.membershipDiscountAmount ?? 0) > 0 && (
                      <div className="flex items-center justify-between">
                        <span className="text-emerald-700">{t("web.messaging.whatsappChat.membershipDiscount")}</span>
                        <span className="font-medium text-emerald-700">-{formatPaymentMoney(Number(paymentQuote.pricing.membershipDiscountAmount ?? 0), paymentOfferCurrency)}</span>
                      </div>
                    )}
                    {Number(paymentQuote.pricing.loyaltyDiscountAmount ?? 0) > 0 && (
                      <div className="flex items-center justify-between">
                        <span className="text-emerald-700">{t("web.messaging.whatsappChat.loyaltyDiscount")}</span>
                        <span className="font-medium text-emerald-700">-{formatPaymentMoney(Number(paymentQuote.pricing.loyaltyDiscountAmount ?? 0), paymentOfferCurrency)}</span>
                      </div>
                    )}
                    {Number(paymentQuote.pricing.taxAmount ?? 0) > 0 && (
                      <div className="flex items-center justify-between">
                        <span className="text-gray-600">{t("web.messaging.whatsappChat.tax")}</span>
                        <span className="font-medium text-gray-900">{formatPaymentMoney(Number(paymentQuote.pricing.taxAmount ?? 0), paymentOfferCurrency)}</span>
                      </div>
                    )}
                    {Number(paymentQuote.pricing.serviceFeeAmount ?? 0) > 0 && (
                      <div className="flex items-center justify-between">
                        <span className="text-gray-600">{t("web.messaging.whatsappChat.platformFee")}</span>
                        <span className="font-medium text-gray-900">{formatPaymentMoney(Number(paymentQuote.pricing.serviceFeeAmount ?? 0), paymentOfferCurrency)}</span>
                      </div>
                    )}
                    {Number(paymentQuote.pricing.tipAmount ?? 0) > 0 && (
                      <div className="flex items-center justify-between">
                        <span className="text-gray-600">{t("web.messaging.whatsappChat.tip")}</span>
                        <span className="font-medium text-gray-900">{formatPaymentMoney(Number(paymentQuote.pricing.tipAmount ?? 0), paymentOfferCurrency)}</span>
                      </div>
                    )}
                  </div>
                ) : null}
                {/* Pay in Full — always the primary recommended action */}
                <div className="rounded-xl border-2 border-primary bg-primary/5 p-4">
                  <div className="flex items-center justify-between mb-1">
                    <span className="font-semibold text-primary text-sm">{t("web.messaging.whatsappChat.payInFull")}</span>
                    <span className="text-xs bg-primary text-white px-2 py-0.5 rounded-full font-medium">{t("web.messaging.whatsappChat.recommended")}</span>
                  </div>
                  {paymentQuote?.pricing?.totalAmount != null && (
                    <div className="text-2xl font-bold text-gray-900 mb-1">
                      {formatPaymentMoney(paymentQuote.pricing.totalAmount, paymentOfferCurrency)}
                    </div>
                  )}
                  <p className="text-xs text-gray-500 mb-3">{t("web.messaging.whatsappChat.payInFullHint")}</p>
                  <Button
                    className="w-full"
                    disabled={isAcceptingOffer}
                    onClick={() => selectedOfferIdForPayment && handleAcceptOffer(selectedOfferIdForPayment, "full")}
                  >
                    {isAcceptingOffer ? <Loader2 className="w-4 h-4 animate-spin me-2" /> : null}
                    {t("web.messaging.whatsappChat.payInFull")}
                  </Button>
                </div>

                {/* Deposit — only show when provider requires it */}
                {paymentQuote?.deposit?.required && (
                  <>
                    <div className="flex items-center gap-2 my-1">
                      <div className="flex-1 h-px bg-gray-200" />
                      <span className="text-xs text-gray-400 whitespace-nowrap">{t("web.messaging.whatsappChat.orPayDeposit")}</span>
                      <div className="flex-1 h-px bg-gray-200" />
                    </div>
                    <div className="rounded-lg border border-gray-200 bg-gray-50 p-3">
                      <div className="flex items-center justify-between mb-1">
                        <span className="font-medium text-sm text-gray-700">
                          {t("web.messaging.whatsappChat.payPercentDeposit", { percent: paymentQuote.deposit.percentage })}
                        </span>
                        {paymentQuote.deposit.deposit_amount != null && (
                          <span className="text-sm font-semibold text-gray-900">
                            {formatPaymentMoney(paymentQuote.deposit.deposit_amount, paymentOfferCurrency)}
                          </span>
                        )}
                      </div>
                      {paymentQuote.deposit.full_total != null && paymentQuote.deposit.deposit_amount != null && (
                        <p className="text-xs text-gray-500 mb-2">
                          {t("web.messaging.whatsappChat.remainingDue", {
                            amount: formatPaymentMoney(
                              paymentQuote.deposit.full_total! - paymentQuote.deposit.deposit_amount!,
                              paymentOfferCurrency,
                            ),
                          })}
                        </p>
                      )}
                      <Button
                        variant="outline"
                        size="sm"
                        className="w-full text-gray-600"
                        disabled={isAcceptingOffer}
                        onClick={() => selectedOfferIdForPayment && handleAcceptOffer(selectedOfferIdForPayment, "deposit")}
                      >
                        {isAcceptingOffer ? <Loader2 className="w-4 h-4 animate-spin me-2" /> : null}
                        {t("web.messaging.whatsappChat.payDepositOnly")}
                      </Button>
                    </div>
                  </>
                )}
              </>
            )}
          </div>
          <DialogFooter>
            <Button variant="ghost" size="sm" disabled={isAcceptingOffer} onClick={() => setPaymentOptionOpen(false)}>
              {t("web.messaging.whatsappChat.cancel")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Offer Detail Sheet */}
      <Dialog open={offerDetailOpen} onOpenChange={setOfferDetailOpen}>
        <DialogContent className="max-w-md max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{t("web.messaging.whatsappChat.offerDetailsTitle")}</DialogTitle>
          </DialogHeader>
          {offerDetailLoading ? (
            <div className="flex items-center justify-center py-12">
              <Loader2 className="w-6 h-6 animate-spin text-primary" />
            </div>
          ) : offerDetailData ? (() => {
            const d = offerDetailData;
            const req = d.request ?? d;
            const rawStatus: string = String(d.status ?? "pending").toLowerCase();
            const pastExpiration = !!d.expiration_at && new Date(d.expiration_at).getTime() <= Date.now();
            const isPaidDetail = rawStatus === "paid" || (rawStatus === "accepted" && !!d.booking_id);
            const isWithdrawnDetail = rawStatus === "withdrawn";
            const isDeclinedDetail = rawStatus === "declined";
            const isFinalizeFailedDetail = rawStatus === "finalize_failed" || (rawStatus === "accepted" && !d.booking_id);
            const isExpiredDetail =
              rawStatus === "expired" ||
              (pastExpiration && !isPaidDetail && !isFinalizeFailedDetail && !isWithdrawnDetail && !isDeclinedDetail);
            const isChangesRequestedDetail = rawStatus === "changes_requested" && !isExpiredDetail;
            const isPaymentPendingDetail = rawStatus === "payment_pending" && !isExpiredDetail;
            const statusLabel = isPaidDetail
              ? t("web.messaging.whatsappChat.statusBooked")
              : isFinalizeFailedDetail
                ? t("web.messaging.whatsappChat.statusNeedsSupport", { defaultValue: "Needs support" })
              : isWithdrawnDetail
                ? t("web.messaging.whatsappChat.statusWithdrawn")
                : isDeclinedDetail
                  ? t("web.messaging.whatsappChat.statusDeclined")
                  : isExpiredDetail
                    ? t("web.messaging.whatsappChat.statusExpired")
                    : isPaymentPendingDetail
                      ? t("web.messaging.whatsappChat.statusPaymentInProgress")
                      : isChangesRequestedDetail
                        ? t("web.messaging.whatsappChat.statusChangesRequested")
                      : t("web.messaging.whatsappChat.statusPending");
            const statusClass = isPaidDetail
              ? "bg-emerald-100 text-emerald-700"
              : isWithdrawnDetail
                ? "bg-slate-100 text-slate-600"
                : isDeclinedDetail
                  ? "bg-rose-100 text-rose-700"
                  : isExpiredDetail
                    ? "bg-amber-100 text-amber-700"
                    : isPaymentPendingDetail
                      ? "bg-yellow-100 text-yellow-700"
                      : isChangesRequestedDetail
                        ? "bg-indigo-100 text-indigo-700"
                      : "bg-blue-100 text-blue-700";
            return (
              <div className="space-y-4 pb-2">
                {/* Status badge */}
                <div className="flex items-center gap-2">
                  <span className={cn("text-xs font-semibold px-2.5 py-1 rounded-full", statusClass)}>
                    {statusLabel}
                  </span>
                  {isPaymentPendingDetail && <Loader2 className="w-3.5 h-3.5 animate-spin text-yellow-600" />}
                </div>

                {/* Service */}
                {(req.service_name || req.description) && (
                  <div>
                    <div className="text-xs text-gray-500 font-medium uppercase tracking-wider mb-1">{t("web.messaging.whatsappChat.service")}</div>
                    <div className="font-semibold text-gray-900">{req.service_name || req.description}</div>
                  </div>
                )}

                {/* Price */}
                <div className="flex gap-6">
                  <div>
                    <div className="text-xs text-gray-500 font-medium uppercase tracking-wider mb-1">{t("web.messaging.whatsappChat.price")}</div>
                    <div className="font-bold text-lg text-gray-900">{d.currency} {d.price}</div>
                    {d.travel_fee ? <div className="text-xs text-gray-500">{t("web.messaging.whatsappChat.travelFeeExtra", { currency: d.currency, amount: d.travel_fee })}</div> : null}
                  </div>
                  {d.duration_minutes && (
                    <div>
                      <div className="text-xs text-gray-500 font-medium uppercase tracking-wider mb-1">{t("web.messaging.whatsappChat.duration")}</div>
                      <div className="font-semibold text-gray-900">{t("web.messaging.whatsappChat.durationMins", { minutes: d.duration_minutes })}</div>
                    </div>
                  )}
                </div>

                {/* Preferred time */}
                {(d.scheduled_at ?? req.preferred_start_at) && (
                  <div>
                    <div className="text-xs text-gray-500 font-medium uppercase tracking-wider mb-1 flex items-center gap-1">
                      <Clock className="w-3 h-3" /> {t("web.messaging.whatsappChat.preferredTime")}
                    </div>
                    <div className="text-sm text-gray-800">
                      {clientMounted
                        ? format(new Date(d.scheduled_at ?? req.preferred_start_at), "EEE, d MMM yyyy · HH:mm")
                        : "–"}
                    </div>
                  </div>
                )}

                {/* Location */}
                {(req.location_type || d.location?.name) && (
                  <div>
                    <div className="text-xs text-gray-500 font-medium uppercase tracking-wider mb-1 flex items-center gap-1">
                      <MapPin className="w-3 h-3" /> {t("web.messaging.whatsappChat.location")}
                    </div>
                    <div className="text-sm text-gray-800 capitalize">
                      {req.location_type === "at_home"
                        ? t("web.messaging.whatsappChat.atYourHome")
                        : d.location?.name || (req.location_type === "at_salon" ? t("web.messaging.whatsappChat.atTheSalon") : req.location_type || "–")}
                    </div>
                    {req.location_type === "at_home" && req.address_line1 && (
                      <div className="text-xs text-gray-500 mt-0.5">
                        {[req.address_line1, req.address_line2, req.address_city, req.address_country].filter(Boolean).join(", ")}
                      </div>
                    )}
                  </div>
                )}

                {/* Expiry */}
                {d.expiration_at && (
                  <div>
                    <div className="text-xs text-gray-500 font-medium uppercase tracking-wider mb-1">{t("web.messaging.whatsappChat.offerExpires")}</div>
                    <div className={cn("text-sm", isExpiredDetail ? "text-amber-600 font-medium" : "text-gray-800")}>
                      {clientMounted ? format(new Date(d.expiration_at), "EEE, d MMM yyyy · HH:mm") : "–"}
                      {isExpiredDetail && t("web.messaging.whatsappChat.expiredSuffix")}
                    </div>
                  </div>
                )}

                {/* Notes */}
                {d.notes && (
                  <div>
                    <div className="text-xs text-gray-500 font-medium uppercase tracking-wider mb-1 flex items-center gap-1">
                      <FileText className="w-3 h-3" /> {t("web.messaging.whatsappChat.notes")}
                    </div>
                    <div className="text-sm text-gray-800 bg-gray-50 rounded-lg p-2.5">{d.notes}</div>
                  </div>
                )}

                {isChangesRequestedDetail && d.change_request_note && (
                  <div className="text-sm text-indigo-800 bg-indigo-50 border border-indigo-200 rounded-lg p-3">
                    {t("web.messaging.whatsappChat.requestedChanges", { note: d.change_request_note })}
                  </div>
                )}

                {/* Expired hint */}
                {isExpiredDetail && (
                  <div className="text-sm text-amber-700 bg-amber-50 border border-amber-200 rounded-lg p-3">
                    {t("web.messaging.whatsappChat.expiredHint")}
                  </div>
                )}

                {/* Withdrawn hint */}
                {isWithdrawnDetail && (
                  <div className="text-sm text-gray-600 bg-gray-50 border border-gray-200 rounded-lg p-3">
                    {t("web.messaging.whatsappChat.withdrawnHint")}
                  </div>
                )}

                {isDeclinedDetail && (
                  <div className="text-sm text-rose-700 bg-rose-50 border border-rose-200 rounded-lg p-3">
                    {t("web.messaging.whatsappChat.declinedHint")}
                  </div>
                )}

                {/* Actions */}
                <div className="flex flex-col gap-2 pt-2 border-t border-gray-100">
                  {/* Customer: Accept & Pay */}
                  {!isProviderChat &&
                    !isPaidDetail &&
                    !isWithdrawnDetail &&
                    !isExpiredDetail &&
                    !isDeclinedDetail &&
                    !isPaymentPendingDetail &&
                    !isFinalizeFailedDetail &&
                    !isChangesRequestedDetail &&
                    d.id && (
                    <>
                    <Button
                      className="w-full"
                      disabled={isAcceptingOffer}
                      onClick={() => {
                        setOfferDetailOpen(false);
                        void openPaymentDialog(d.id, d.currency);
                      }}
                    >
                      {t("web.messaging.whatsappChat.acceptAndPay")}
                    </Button>
                    {rawStatus === "pending" && (
                      <Button
                        variant="outline"
                        className="w-full"
                        onClick={() => {
                          setOfferDetailOpen(false);
                          void handleRequestChanges(d.id);
                        }}
                      >
                        {t("web.messaging.whatsappChat.requestChanges")}
                      </Button>
                    )}
                    </>
                  )}
                  {!isProviderChat &&
                    !isPaidDetail &&
                    !isWithdrawnDetail &&
                    !isExpiredDetail &&
                    !isDeclinedDetail &&
                    !isPaymentPendingDetail &&
                    !isFinalizeFailedDetail &&
                    d.id && (
                      <Button
                        variant="outline"
                        className="w-full"
                        disabled={decliningOfferId === d.id}
                        onClick={() => void handleDeclineOffer(d.id)}
                      >
                        {decliningOfferId === d.id ? (
                          <Loader2 className="w-4 h-4 animate-spin" />
                        ) : (
                          t("web.messaging.whatsappChat.declineOffer")
                        )}
                      </Button>
                    )}
                  {!isProviderChat && isPaymentPendingDetail && d.id && (
                    <Button
                      className="w-full"
                      disabled={isAcceptingOffer}
                      onClick={() => {
                        setOfferDetailOpen(false);
                        void openPaymentDialog(d.id, d.currency);
                      }}
                    >
                      {t("web.messaging.whatsappChat.resumePayment", { defaultValue: "Resume payment" })}
                    </Button>
                  )}
                  {!isProviderChat && isPaidDetail && d.booking_id && (
                    <Button
                      variant="outline"
                      className="w-full"
                      onClick={() => {
                        window.location.href = `/account-settings/bookings/${d.booking_id}`;
                      }}
                    >
                      <ExternalLink className="w-4 h-4 me-2" />
                      {t("web.messaging.whatsappChat.viewBooking")}
                    </Button>
                  )}
                  {/* Provider: Withdraw offer */}
                  {isProviderChat && !isPaidDetail && !isWithdrawnDetail && !isExpiredDetail && !isDeclinedDetail && d.id && (
                    <>
                    {(rawStatus === "pending" || isChangesRequestedDetail) && (
                      <Button
                        className="w-full"
                        onClick={() => {
                          setOfferDetailOpen(false);
                          setEditOfferId(d.id);
                          setShowCustomOfferModal(true);
                        }}
                      >
                        {t("web.messaging.whatsappChat.editOffer")}
                      </Button>
                    )}
                    <Button
                      variant="outline"
                      className="w-full border-amber-300 text-amber-700 hover:bg-amber-50"
                      onClick={async () => {
                        if (!confirm(t("web.messaging.whatsappChat.withdrawOfferConfirm"))) return;
                        try {
                          await fetcher.post(`/api/provider/custom-offers/${d.id}/retract`, {});
                          toast.success(t("web.messaging.whatsappChat.offerWithdrawn"));
                          setOfferDetailOpen(false);
                          loadMessages();
                          onConversationUpdate?.();
                        } catch {
                          toast.error(t("web.messaging.whatsappChat.withdrawOfferFailed"));
                        }
                      }}
                    >
                      <Undo2 className="w-4 h-4 me-2" />
                      {t("web.messaging.whatsappChat.withdrawOffer")}
                    </Button>
                    </>
                  )}
                </div>
              </div>
            );
          })() : (
            <div className="text-sm text-gray-500 py-4 text-center">{t("web.messaging.whatsappChat.couldNotLoadOfferDetails")}</div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
