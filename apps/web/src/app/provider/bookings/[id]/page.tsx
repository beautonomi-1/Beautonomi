"use client";

import React, { Suspense, useState, useEffect, useCallback, useRef, useMemo } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import RoleGuard from "@/components/auth/RoleGuard";
import { ShareReceiptButton } from "@/components/receipts/ShareReceiptButton";
import { formatBookingDateInTimeZone, formatBookingTimeInTimeZone, resolveBookingDisplayTimeZone } from "@/lib/bookings/display-datetime";
import { fromBusinessTime } from "@/lib/dates/provider-tz";
import { formatInTimeZone } from "date-fns-tz";
import { isChargeOutstanding } from "@/lib/bookings/charge-outstanding";
import { computeBookingOutstandingDisplay } from "@/lib/bookings/display-invariants";
import { isStandardVatRatePercent, normalizeTaxRatePercent } from "@/lib/tax/tax-rate-display";
import { Button } from "@/components/ui/button";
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
import { VerifiedBadge } from "@/components/ui/verified-badge";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  Calendar,
  Clock,
  User,
  MapPin,
  Phone,
  Mail,
  DollarSign,
  CheckCircle2,
  XCircle,
  Navigation,
  Star,
  Link2,
  CreditCard,
} from "lucide-react";
import { fetcher, FetchError, FetchTimeoutError } from "@/lib/http/fetcher";
import { getSupabaseClient } from "@/lib/supabase/client";
import { BookingReferencePanel } from "@/components/bookings/BookingReferencePanel";
import { ClientMemoryPanel } from "@/components/provider/booking/ClientMemoryPanel";
import type { ProviderClientMemory } from "@/lib/provider/provider-client-memory";
import LoadingTimeout from "@/components/ui/loading-timeout";
import EmptyState from "@/components/ui/empty-state";
import type { Booking, AdditionalCharge } from "@/types/beautonomi";

/** Booking as returned from provider API (includes expanded customer, totals, etc.) */
type ProviderBookingDetail = Booking & {
  total_paid?: number;
  total_refunded?: number;
  customer_name?: string;
  customers?: { full_name?: string; rating_average?: number; review_count?: number };
  customer_phone?: string;
  customer_email?: string;
  travel_fee?: number;
  service_fee_amount?: number;
  tax_amount?: number;
  tax_rate?: number;
  location_name?: string;
  staff_name?: string;
  provider_points_earned?: number;
  arrival_otp_verified?: boolean;
  qr_code_verified?: boolean;
  arrival_otp_pending?: boolean;
  qr_arrival_pending?: boolean;
  display_time_zone?: string | null;
  db_status?: string | null;
  client_memory?: ProviderClientMemory | null;
  product_orders?: Array<{ id?: string; status?: string | null; fulfillment_type?: string | null }>;
  statement?: import("@/components/receipts/BookingStatementPanel").WebBookingStatement;
  booking_statement_v1?: boolean;
  has_open_dispute?: boolean;
};
import { BookingStatementPanel } from "@/components/receipts/BookingStatementPanel";
import { StatusPill } from "@/components/booking/StatusPill";
import { toast } from "sonner";
import Link from "next/link";
import { BookingAuditLog } from "@/components/provider/BookingAuditLog";
import { BookingConflictAlert } from "@/components/provider/BookingConflictAlert";
import { SafetyPanicButton } from "@/components/safety/SafetyPanicButton";
import ProviderLocationTracker from "@/components/provider/ProviderLocationTracker";
import { QRCodeDisplay } from "@/components/provider-portal/QRCodeDisplay";
import ResourceAssignmentPanel from "@/components/provider-portal/ResourceAssignmentPanel";
import { BookingDetailProductOrders } from "@/components/provider/booking/BookingDetailProductOrders";
import { ArrivalQrScanDialog } from "@/components/provider/ArrivalQrScanDialog";
import type { QRCodeData } from "@/lib/qr/generator";
import {
  ARRIVAL_PIN_LENGTH_HINT,
  ARRIVAL_PIN_PLACEHOLDER,
  ARRIVAL_PIN_PROVIDER_HEADING,
  ARRIVAL_PIN_PROVIDER_SUBTEXT,
  ARRIVAL_PIN_TOAST_PROVIDER_INCOMPLETE,
  getBookingPaymentDisplay,
  addMoney,
  manualCardCollectOptionLabel,
  MANUAL_CARD_METHOD_HELPER,
  multiplyMoney,
  roundCurrency,
  subtractMoney,
  bookingAddonLineLabel,
  bookingProductLineLabel,
  collectBookingAddonLines,
  collectBookingProductLines,
  isAwaitingDeposit,
} from "@beautonomi/utils";
import { BookingDepositHoldBanner } from "@/components/provider/booking/view/BookingDepositHoldBanner";
import type { Appointment } from "@/lib/provider-portal/types";
import CustomerRatingButton from "@/components/reviews/customer-rating-button";
import { PostCompletionSheet } from "@/components/provider/booking/PostCompletionSheet";
import { RebookOfferCard } from "@/components/provider/booking/RebookOfferCard";
import {
  BookingCompleteConfirmDialog,
  type BookingCompleteConfirmReason,
  type CompletionHandoverActionId,
  completionHandoverPrimaryAction,
} from "@/components/provider/booking/view/BookingCompleteConfirmDialog";
import {
  buildBookingCompletionChecklist,
  firstProductHandoverBlocker,
  type CompletionBlocker,
} from "@beautonomi/provider-booking";
import { runCompletionHandoverAction } from "@/lib/provider-booking/completion-handover-actions";
import { fetchBookingCompletionChecklist } from "@/lib/provider-booking/booking-completion-handover-gate";
import { openProductOrderView } from "@/stores/appointment-sidebar-store";
import { EtaPicker } from "@/components/provider/booking/EtaPicker";
import { useProviderMoneyFormat } from "@/hooks/use-provider-money-format";
import dynamic from "next/dynamic";

const CardMachineCollectDialog = dynamic(
  () =>
    import("@/components/provider-portal/CardMachineCollectDialog").then((m) => ({
      default: m.CardMachineCollectDialog,
    })),
  { ssr: false },
);
import { PaycloudCollectButton } from "@/components/provider-portal/PaycloudCollectButton";
import { inferBookingCollectContext, formatPaycloudCollectLabel } from "@/lib/payments/paycloud-collect-cta";
import { computePaycloudBookingChargeAmount, paycloudTipIncludedInChargeAmount } from "@/lib/payments/paycloud-booking-charge";
import { usePaycloudCollectReady } from "@/hooks/usePaycloudCollectReady";
import { providerApi } from "@/lib/provider-portal/api";
import type { YocoPayment } from "@/lib/provider-portal/types";
import { buildSaleItemsFromBookingDetail } from "@/lib/provider-booking/build-sale-items-from-booking-detail";
import {
  HouseCallExcellenceNote,
  OnPlatformPaymentNote,
} from "@/components/provider/ProviderBookingExcellenceInline";
import {
  buildProviderBookingActionModel,
  type ProviderBookingAction,
} from "@/lib/provider-booking/action-policy";
import { useFeatureFlag } from "@/providers/ConfigBundleProvider";
import { usePermissions } from "@/hooks/usePermissions";
import { useTranslation } from "@beautonomi/i18n";

const PROVIDER_COMPLETION_MODAL_STORAGE_KEY = "provider_booking_completion_modal_seen_";

/** Aligned with provider mobile + POST /mark-paid */
const PAYMENT_METHODS_MAIN_BASE = [
  { label: "Cash", labelKey: "cash" as const, value: "cash" as const },
  { label: manualCardCollectOptionLabel(), value: "card" as const, helper: MANUAL_CARD_METHOD_HELPER },
  { label: "EFT", labelKey: "eft" as const, value: "bank_transfer" as const },
  { label: "Other", labelKey: "other" as const, value: "other" as const },
];

/** Aligned with POST .../additional-charges/[chargeId]/mark-paid */
const PAYMENT_METHODS_CHARGE_BASE = [
  { label: "Cash", labelKey: "cash" as const, value: "cash" as const },
  { label: manualCardCollectOptionLabel(), value: "card" as const, helper: MANUAL_CARD_METHOD_HELPER },
  { label: "Mobile", labelKey: "mobile" as const, value: "mobile" as const },
  { label: "EFT", labelKey: "eft" as const, value: "bank_transfer" as const },
  { label: "Other", labelKey: "other" as const, value: "other" as const },
];

type PaymentMethodMain =
  | (typeof PAYMENT_METHODS_MAIN_BASE)[number]["value"]
  | "paystack_terminal"
  | "paycloud_terminal";
type PaymentMethodCharge =
  | (typeof PAYMENT_METHODS_CHARGE_BASE)[number]["value"]
  | "paycloud_terminal";

const SEND_LINK_OPTIONS = [
  { value: "email" as const },
  { value: "sms" as const },
  { value: "both" as const },
];

type SendLinkDelivery = (typeof SEND_LINK_OPTIONS)[number]["value"];

function heldWalletGift(bookingLike: unknown): number {
  return Math.max(
    0,
    Number((bookingLike as { pending_wallet_gift_amount?: number } | null)?.pending_wallet_gift_amount ?? 0),
  );
}

function ProviderBookingDetail() {
  const { t } = useTranslation();
  const { format: formatMoney } = useProviderMoneyFormat();
  const yocoEnabled = useFeatureFlag("payment_yoco");
  const paycloudEnabled = useFeatureFlag("payment_paycloud");
  const paymentLinkEnabled = useFeatureFlag("payment_link");
  const manualCardEnabled = useFeatureFlag("payment_manual_card");
  const { hasPermission, isOwner, isManager } = usePermissions();
  const [completeBlock, setCompleteBlock] = useState<{
    reason: BookingCompleteConfirmReason;
    message: string;
    blockers?: CompletionBlocker[];
  } | null>(null);
  const [handoverBusy, setHandoverBusy] = useState(false);
  const canEditAppointments = isOwner || hasPermission("edit_appointments");
  const canCancelAppointments =
    isOwner || hasPermission("cancel_appointments") || canEditAppointments;
  const canProcessPayments = isOwner || hasPermission("process_payments");
  const canIssueRefunds = isOwner || hasPermission("issue_refunds");
  const params = useParams();
  const router = useRouter();
  const searchParams = useSearchParams();
  const bookingId = params.id as string;
  const {
    ready: paycloudReady,
    loading: paycloudReadinessLoading,
    terminals: paycloudTerminals,
  } = usePaycloudCollectReady();
  const paycloudCollectEnabled =
    paycloudReady || (paycloudTerminals?.inFlight ?? 0) > 0;
  const postCreateCollectHandledRef = useRef(false);
  const pushConfirmHandledRef = useRef(false);

  const [booking, setBooking] = useState<ProviderBookingDetail | null>(null);
  const [additionalCharges, setAdditionalCharges] = useState<AdditionalCharge[]>([]);
  const [settlementPlan, setSettlementPlan] = useState<{
    recommendedAction: string;
    availableActions: string[];
    cardOnFileRequiresApproval: boolean;
  } | null>(null);
  const [sendingChargeNotify, setSendingChargeNotify] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isUpdating, setIsUpdating] = useState(false);
  const [chargeDescription, setChargeDescription] = useState("");
  const [chargeAmount, setChargeAmount] = useState<string>("");
  const [isRequestingCharge, setIsRequestingCharge] = useState(false);
  const [conflictError, setConflictError] = useState<string | null>(null);
  const [showCancelDialog, setShowCancelDialog] = useState(false);
  const [cancelRefundRail, setCancelRefundRail] = useState<"wallet" | "terminal">("wallet");
  const [cancellationReason, setCancellationReason] = useState("");
  const [showNoShowDialog, setShowNoShowDialog] = useState(false);
  const [noShowFeeEnabled, setNoShowFeeEnabled] = useState(false);
  const [noShowFeeAmount, setNoShowFeeAmount] = useState(0);

  // Reschedule state
  const [showReschedule, setShowReschedule] = useState(false);
  const [rescheduleDate, setRescheduleDate] = useState("");
  const [rescheduleTime, setRescheduleTime] = useState("");
  const [isRescheduling, setIsRescheduling] = useState(false);
  const [notifyCustomerOnReschedule, setNotifyCustomerOnReschedule] = useState(true);

  // Mark paid state
  const [showMarkPaid, setShowMarkPaid] = useState(false);
  const [markPaidMethod, setMarkPaidMethod] = useState<PaymentMethodMain>("cash");
  const [isMarkingPaid, setIsMarkingPaid] = useState(false);

  // Send payment link (main booking)
  const [showSendPaymentLink, setShowSendPaymentLink] = useState(false);
  const [confirmDespiteDepositLoading, setConfirmDespiteDepositLoading] = useState(false);
  const [sendPaymentLinkMethod, setSendPaymentLinkMethod] = useState<SendLinkDelivery>("email");
  const [sendingPaymentLink, setSendingPaymentLink] = useState(false);

  // Mark additional charge paid
  const [chargeMarkPaidId, setChargeMarkPaidId] = useState<string | null>(null);
  const [chargeMarkPaidMethod, setChargeMarkPaidMethod] = useState<PaymentMethodCharge>("card");
  const [markingChargePaid, setMarkingChargePaid] = useState(false);

  // Refund state
  const [showRefund, setShowRefund] = useState(false);
  const [refundAmount, setRefundAmount] = useState("");
  const [refundReason, setRefundReason] = useState("");
  const [refundMethod, setRefundMethod] = useState<"cash" | "store_credit" | "original">("store_credit");
  const [isRefunding, setIsRefunding] = useState(false);
  const [yocoRefundPendingRecord, setYocoRefundPendingRecord] = useState(false);
  const [refundCaps, setRefundCaps] = useState<{
    maxRefundable: number;
    onlineCap: number;
    cashCap: number;
    terminalCap: number;
    hasCustomerAccount: boolean;
    suggestedMethod: "store_credit" | "cash" | "original";
  } | null>(null);
  const [refundOptionsLoading, setRefundOptionsLoading] = useState(false);
  const [refundConfirmOpen, setRefundConfirmOpen] = useState(false);

  // Yoco (parity with provider app: pending sale → terminal → sale PATCH + mark-paid)
  const [cardMachineOpen, setCardMachineOpen] = useState(false);
  const [cardMachineAmount, setCardMachineAmount] = useState(0);
  const [yocoIntegrationEnabled, setYocoIntegrationEnabled] = useState(false);
  const [preparingYocoSale, setPreparingYocoSale] = useState(false);
  const [yocoBookingSaleId, setYocoBookingSaleId] = useState<string | null>(null);
  const yocoBookingSaleIdRef = useRef<string | null>(null);
  const yocoPendingChargeAmountRef = useRef<number | null>(null);
  const yocoPendingSaleOutstandingSnapshotRef = useRef<number | null>(null);

  const [paycloudEntityType, setPaycloudEntityType] = useState<
    "booking" | "additional_charge"
  >("booking");
  const [paycloudEntityId, setPaycloudEntityId] = useState(bookingId);

  // Paystack Terminal (platform-held in-person QR/link collection)
  const [paystackTerminalReady, setPaystackTerminalReady] = useState(false);
  const [paystackTerminalCode, setPaystackTerminalCode] = useState<string | null>(null);
  const [paystackTerminalReference, setPaystackTerminalReference] = useState<string | null>(null);
  const [paystackTerminalLink, setPaystackTerminalLink] = useState<string | null>(null);
  const [paystackTerminalQr, setPaystackTerminalQr] = useState<string | null>(null);
  const [showPaystackTerminal, setShowPaystackTerminal] = useState(false);
  const [preparingPaystackTerminal, setPreparingPaystackTerminal] = useState(false);

  // Notes state
  const [editingNotes, setEditingNotes] = useState(false);
  const [notesText, setNotesText] = useState("");
  const [isSavingNotes, setIsSavingNotes] = useState(false);

  // Provider forms (for labelling form responses)
  const [providerForms, setProviderForms] = useState<Array<{ id: string; title: string; form_type?: string; fields: Array<{ id: string; name: string }> }>>([]);
  const [uploadingConsentFormId, setUploadingConsentFormId] = useState<string | null>(null);

  // At-home journey / arrival
  const [isStartingJourney, setIsStartingJourney] = useState(false);
  const [journeyEtaMinutes, setJourneyEtaMinutes] = useState<number | null>(15);
  const [updateEtaMinutes, setUpdateEtaMinutes] = useState<number | null>(15);
  const [isUpdatingEta, setIsUpdatingEta] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [isMarkingArrived, setIsMarkingArrived] = useState(false);
  const [arrivalPinInput, setArrivalPinInput] = useState("");
  const [isVerifyingArrival, setIsVerifyingArrival] = useState(false);
  const [isResendingArrivalOtp, setIsResendingArrivalOtp] = useState(false);
  const [isOverridingArrival, setIsOverridingArrival] = useState(false);
  // P8 (audit 2026-04): tracks in-flight manual notification sends from
  // the provider detail page (see `handleResendNotification` /
  // `handleSendCancellationNotice`).
  const [isNotifying, setIsNotifying] = useState(false);
  const [backupArrivalQr, setBackupArrivalQr] = useState<QRCodeData | null>(null);
  const [qrArrivalCodeInput, setQrArrivalCodeInput] = useState("");
  const [qrPasteJson, setQrPasteJson] = useState("");
  const [isVerifyingQrArrival, setIsVerifyingQrArrival] = useState(false);
  const [qrScanDialogOpen, setQrScanDialogOpen] = useState(false);

  // Post-completion modal: once per booking when opening a completed booking
  const [showProviderCompletionModal, setShowProviderCompletionModal] = useState(false);
  const completionSeenRef = useRef(false);

  const loadBooking = useCallback(async (opts?: { silent?: boolean }) => {
    try {
      if (!opts?.silent) setIsLoading(true);
      setError(null);
      const response = await fetcher.get<{ data: ProviderBookingDetail }>(
        `/api/provider/bookings/${bookingId}`
      );
      setBooking(response.data);
    } catch (err) {
      const errorMessage =
        err instanceof FetchTimeoutError
          ? t("web.provider.common.requestTimeout")
          : err instanceof FetchError
          ? err.message
          : t("web.provider.bookings.detail.loadFailed");
      setError(errorMessage);
      console.error("Error loading booking:", err);
    } finally {
      if (!opts?.silent) setIsLoading(false);
    }
  }, [bookingId]);

  const loadAdditionalCharges = useCallback(async () => {
    try {
      const response = await fetcher.get<{ data: { charges: AdditionalCharge[]; settlementPlan?: { recommendedAction: string; availableActions: string[]; cardOnFileRequiresApproval: boolean } } }>(
        `/api/provider/bookings/${bookingId}/additional-charges`
      );
      setAdditionalCharges(response.data.charges || []);
      if (response.data.settlementPlan) {
        setSettlementPlan(response.data.settlementPlan);
      }
    } catch (err) {
      console.error("Error loading additional charges:", err);
    }
  }, [bookingId]);

  useEffect(() => {
    loadBooking();
    loadAdditionalCharges();
  }, [loadBooking, loadAdditionalCharges]);

  useEffect(() => {
    if (!bookingId) return;
    const supabase = getSupabaseClient();
    if (!supabase) return;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleReload = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        void loadBooking({ silent: true });
        void loadAdditionalCharges();
      }, 400);
    };
    const channel = supabase
      .channel(`provider-booking-detail-${bookingId}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "bookings", filter: `id=eq.${bookingId}` },
        scheduleReload,
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "additional_charges", filter: `booking_id=eq.${bookingId}` },
        scheduleReload,
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "booking_refunds", filter: `booking_id=eq.${bookingId}` },
        scheduleReload,
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "booking_payments", filter: `booking_id=eq.${bookingId}` },
        scheduleReload,
      )
      .subscribe();
    return () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      void supabase.removeChannel(channel);
    };
  }, [bookingId, loadBooking, loadAdditionalCharges]);

  useEffect(() => {
    const tick = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(tick);
  }, []);

  useEffect(() => {
    yocoBookingSaleIdRef.current = yocoBookingSaleId;
  }, [yocoBookingSaleId]);

  useEffect(() => {
    let cancelled = false;
    providerApi
      .getYocoIntegration()
      .then((i) => {
        if (!cancelled) setYocoIntegrationEnabled(!!i.is_enabled);
      })
      .catch(() => {
        if (!cancelled) setYocoIntegrationEnabled(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);


  useEffect(() => {
    let cancelled = false;
    fetcher
      .get<{
        data?: {
          noShowFeeEnabled?: boolean;
          noShowFeeAmount?: number;
          paystackTerminal?: {
            isEnabled?: boolean;
            activeTerminalCount?: number;
            selectable?: boolean;
          };
        };
      }>("/api/provider/settings/payments")
      .then((response) => {
        const terminal = response.data?.paystackTerminal;
        // `selectable` is the single source of truth (accepted + active + usable link);
        // fall back to the legacy shape for older API responses.
        const ready =
          terminal?.selectable ??
          Boolean(terminal?.isEnabled && (terminal.activeTerminalCount ?? 0) > 0);
        if (!cancelled) {
          setPaystackTerminalReady(ready);
          setNoShowFeeEnabled(Boolean(response.data?.noShowFeeEnabled));
          setNoShowFeeAmount(Number(response.data?.noShowFeeAmount ?? 0));
        }
      })
      .catch(() => {
        if (!cancelled) {
          setPaystackTerminalReady(false);
          setNoShowFeeEnabled(false);
          setNoShowFeeAmount(0);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    yocoBookingSaleIdRef.current = null;
    setYocoBookingSaleId(null);
    yocoPendingChargeAmountRef.current = null;
    yocoPendingSaleOutstandingSnapshotRef.current = null;
  }, [bookingId]);

  // Show provider post-completion modal once per booking
  useEffect(() => {
    if (!bookingId || typeof bookingId !== "string" || !booking?.id || booking.status !== "completed") return;
    if (typeof window === "undefined") return;
    if (completionSeenRef.current) return;
    try {
      const key = PROVIDER_COMPLETION_MODAL_STORAGE_KEY + bookingId;
      const seen = window.localStorage.getItem(key);
      if (!seen) setShowProviderCompletionModal(true);
    } catch {
      // ignore storage errors
    }
  }, [bookingId, booking?.id, booking?.status]);

  useEffect(() => {
    if (booking?.arrival_otp_verified || booking?.qr_code_verified) {
      setBackupArrivalQr(null);
    }
  }, [booking?.arrival_otp_verified, booking?.qr_code_verified]);

  const dismissProviderCompletionModal = (markSeen: boolean) => {
    completionSeenRef.current = true;
    setShowProviderCompletionModal(false);
    if (markSeen && bookingId && typeof bookingId === "string" && typeof window !== "undefined") {
      try {
        window.localStorage.setItem(PROVIDER_COMPLETION_MODAL_STORAGE_KEY + bookingId, "1");
      } catch {
        // ignore
      }
    }
  };

  useEffect(() => {
    if (!booking?.provider_form_responses || Object.keys(booking.provider_form_responses).length === 0) return;
    fetcher.get<{ data: Array<{ id: string; title: string; form_type?: string; fields?: Array<{ id: string; name: string }> }> }>("/api/provider/forms")
      .then((res) => {
        const list = (res as { data?: Array<{ id: string; title: string; form_type?: string; fields?: Array<{ id: string; name: string }> }> })?.data ?? [];
        setProviderForms(list.map((f) => ({ id: f.id, title: f.title, form_type: f.form_type, fields: f.fields ?? [] })));
      })
      .catch((err) => {
        if (process.env.NODE_ENV === "development") console.warn("[Provider booking] Failed to load forms list", err);
      });
  }, [booking?.provider_form_responses]);

  const handleStatusChange = async (
    newStatus: string,
    completeBody: { allow_unpaid?: boolean; unpaid_reason?: string; handoverConfirmed?: boolean } = {},
  ) => {
    if (!booking) return;

    try {
      setIsUpdating(true);
      setConflictError(null);

      if (newStatus === "started") {
        const res = await fetcher.post<{ booking: ProviderBookingDetail }>(`/api/provider/bookings/${bookingId}/start-service`, {});
        setBooking({ ...booking, status: "in_progress" as Booking["status"], ...res.booking });
        toast.success(t("web.provider.bookings.detail.toast.serviceStarted"));
        loadBooking();
        return;
      }

      if (newStatus === "completed") {
        const ps = (booking.payment_status ?? "").toLowerCase();
        if (ps === "refunded") {
          setCompleteBlock({
            reason: "refunded",
            message: t("web.provider.bookings.statusActions.refundedCompleteHint"),
          });
          return;
        }
        if (!completeBody.allow_unpaid && !completeBody.handoverConfirmed && !completionChecklist.allDone) {
          setCompleteBlock({
            reason: "checklist",
            message: t("web.provider.bookings.statusActions.checklistCompleteHint", {
              labels: completionChecklist.blockingLabels.join(" · "),
            }),
            blockers: completionChecklist.blockers,
          });
          return;
        }
        const res = await fetcher.post<{
          data?: { booking?: ProviderBookingDetail };
          booking?: ProviderBookingDetail;
        }>(
          `/api/provider/bookings/${bookingId}/complete-service`,
          completeBody.allow_unpaid
            ? { allow_unpaid: true, unpaid_reason: completeBody.unpaid_reason }
            : {},
        );
        const completedBooking = res.booking ?? res.data?.booking;
        setCompleteBlock(null);
        setBooking({
          ...booking,
          status: "completed" as Booking["status"],
          ...(completedBooking ?? {}),
        });
        toast.success(t("web.provider.bookings.detail.toast.serviceCompleted"));
        loadBooking();
        setShowProviderCompletionModal(true);
        return;
      }

      if (newStatus === "cancelled") {
        setCancelRefundRail("wallet");
        setShowCancelDialog(true);
        return;
      }

      if (newStatus === "no_show") {
        setShowNoShowDialog(true);
        return;
      }

      const response = await fetcher.patch<{ booking: ProviderBookingDetail; conflict?: boolean }>(
        `/api/provider/bookings/${bookingId}`,
        {
          status: newStatus,
          version: booking.version,
        }
      );
      
      if (response.conflict) {
        setConflictError(t("web.provider.bookings.detail.toast.bookingChanged"));
        toast.error(t("web.provider.bookings.detail.toast.bookingChanged"));
        return;
      }
      
      setBooking({ ...booking, status: newStatus as Booking["status"], ...response.booking });
      toast.success(t("web.provider.bookings.detail.toast.statusUpdated"));
      loadBooking();
    } catch (error) {
      const completionCode =
        newStatus === "completed" && error instanceof FetchError ? error.code : undefined;
      if (completionCode === "BALANCE_DUE" && !completeBody.allow_unpaid) {
        setCompleteBlock({
          reason: "outstanding",
          message: t("web.provider.bookings.statusActions.outstandingCompleteHint"),
        });
      } else if (completionCode === "FULLY_REFUNDED") {
        setCompleteBlock({ reason: "refunded", message: (error as FetchError).message });
      } else if (
        completionCode === "TERMINAL_IN_FLIGHT" ||
        completionCode === "BALANCE_DUE" ||
        completionCode === "BALANCE_DUE_REASON_REQUIRED" ||
        completionCode === "FORBIDDEN"
      ) {
        toast.error((error as FetchError).message);
      } else if (error instanceof FetchError && error.status === 409) {
        setConflictError(t("web.provider.bookings.detail.toast.bookingChanged"));
        toast.error(t("web.provider.bookings.detail.toast.bookingChanged"));
      } else {
        const msg = error instanceof Error ? error.message : t("web.provider.bookings.detail.toast.statusUpdateFailed");
        toast.error(msg);
      }
    } finally {
      setIsUpdating(false);
    }
  };

  useEffect(() => {
    if (pushConfirmHandledRef.current) return;
    if (searchParams.get("action") !== "confirm") return;
    if (!booking || isLoading) return;
    const status = String(
      (booking as { db_status?: string }).db_status ?? booking.status ?? "",
    ).toLowerCase();
    pushConfirmHandledRef.current = true;
    const nextParams = new URLSearchParams(searchParams.toString());
    nextParams.delete("action");
    const qs = nextParams.toString();
    router.replace(
      qs ? `/provider/bookings/${bookingId}?${qs}` : `/provider/bookings/${bookingId}`,
      { scroll: false },
    );
    if (status === "pending" || status === "pending_payment") {
      void handleStatusChange("confirmed");
    }
  }, [booking, bookingId, handleStatusChange, isLoading, router, searchParams]);

  // `?charge_id=` (notification / App Link): scroll to and highlight that charge row once.
  const focusChargeId = searchParams.get("charge_id")?.trim() ?? "";
  const chargeFocusHandledRef = useRef<string | null>(null);
  const [highlightedChargeId, setHighlightedChargeId] = useState<string | null>(null);

  useEffect(() => {
    if (!focusChargeId || !booking || isLoading) return;
    const key = `${bookingId}:${focusChargeId}`;
    if (chargeFocusHandledRef.current === key) return;
    if (!additionalCharges.some((c) => c.id === focusChargeId)) return;
    chargeFocusHandledRef.current = key;
    setHighlightedChargeId(focusChargeId);
  }, [additionalCharges, booking, bookingId, focusChargeId, isLoading]);

  useEffect(() => {
    if (!highlightedChargeId) return;
    const scrollTimer = setTimeout(() => {
      const el =
        document.getElementById(`additional-charge-${highlightedChargeId}`) ??
        document.getElementById("additional-charges");
      el?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 150);
    const clearTimer = setTimeout(() => setHighlightedChargeId(null), 4000);
    return () => {
      clearTimeout(scrollTimer);
      clearTimeout(clearTimer);
    };
  }, [highlightedChargeId]);

  const handleConfirmNoShow = async () => {
    if (!booking) return;
    try {
      setIsUpdating(true);
      setConflictError(null);
      const response = await fetcher.patch<{ booking: ProviderBookingDetail; conflict?: boolean }>(
        `/api/provider/bookings/${bookingId}`,
        {
          status: "no_show",
          version: booking.version,
        }
      );
      if (response.conflict) {
        setConflictError(t("web.provider.bookings.detail.toast.bookingChanged"));
        toast.error(t("web.provider.bookings.detail.toast.bookingChanged"));
        return;
      }
      setBooking({ ...booking, status: "no_show" as Booking["status"], ...response.booking });
      toast.success(t("web.provider.bookings.detail.toast.markedNoShow"));
      setShowNoShowDialog(false);
      loadBooking();
    } catch (error) {
      if (error instanceof FetchError && error.status === 409) {
        setConflictError(t("web.provider.bookings.detail.toast.bookingChanged"));
        toast.error(t("web.provider.bookings.detail.toast.bookingChanged"));
      } else {
        const msg = error instanceof Error ? error.message : t("web.provider.bookings.detail.toast.noShowFailed");
        toast.error(msg);
      }
    } finally {
      setIsUpdating(false);
    }
  };

  const noShowPreviewFee = useMemo(() => {
    if (!booking || !noShowFeeEnabled) return 0;
    const collected = Math.max(
      0,
      subtractMoney(Math.max(Number(booking.total_paid ?? 0), 0), Number(booking.total_refunded ?? 0)),
    );
    return Math.min(noShowFeeAmount, Number(booking.total_amount ?? 0), collected);
  }, [booking, noShowFeeEnabled, noShowFeeAmount]);

  const handleConfirmCancel = async () => {
    if (!booking) return;
    try {
      setIsUpdating(true);
      setConflictError(null);
      const collectedForCancel = Math.max(
        0,
        subtractMoney(Number(booking.total_paid ?? 0), Number(booking.total_refunded ?? 0)),
      );
      const offerTerminalRail = (yocoEnabled || paycloudEnabled) && collectedForCancel > 0.01;
      const response = await fetcher.patch<{
        booking: ProviderBookingDetail;
        conflict?: boolean;
        card_machine_refund_due?: { amount: number; provider: "yoco" | "paycloud"; action_required: boolean };
      }>(
        `/api/provider/bookings/${bookingId}`,
        {
          status: "cancelled",
          cancellation_reason: cancellationReason || t("web.provider.bookings.detail.toast.noReasonProvided"),
          version: booking.version,
          ...(offerTerminalRail ? { refund_rail: cancelRefundRail } : {}),
        }
      );
      if (response.conflict) {
        setConflictError(t("web.provider.bookings.detail.toast.bookingChanged"));
        toast.error(t("web.provider.bookings.detail.toast.bookingChanged"));
        return;
      }
      setBooking({ ...booking, status: "cancelled" as Booking["status"], ...response.booking });
      toast.success(t("web.provider.bookings.detail.toast.cancelled"));
      setShowCancelDialog(false);
      setCancellationReason("");
      const due = response.card_machine_refund_due;
      if (due && due.amount > 0.01) {
        if (due.action_required) {
          // Yoco: no refund API — walk staff through refunding on the machine, then recording it.
          setRefundAmount((Number(due.amount) || 0).toFixed(2));
          setRefundReason(cancellationReason || t("web.provider.bookings.detail.toast.noReasonProvided"));
          setRefundMethod("original");
          setYocoRefundPendingRecord(true);
          setShowRefund(true);
        } else {
          toast.success(t("web.provider.bookings.detail.refund.sentToCardMachine"));
        }
      }
      loadBooking();
    } catch (error) {
      if (error instanceof FetchError && error.status === 409) {
        setConflictError(t("web.provider.bookings.detail.toast.bookingChanged"));
        toast.error(t("web.provider.bookings.detail.toast.bookingChanged"));
      } else {
        const msg = error instanceof Error ? error.message : t("web.provider.bookings.detail.toast.cancelFailed");
        toast.error(msg);
      }
    } finally {
      setIsUpdating(false);
    }
  };

  const handleRequestAdditionalCharge = async () => {
    if (!chargeDescription.trim()) {
      toast.error(t("web.provider.bookings.detail.toast.enterDescription"));
      return;
    }
    const amountNum = Number(chargeAmount);
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      toast.error(t("web.provider.bookings.detail.toast.enterValidAmount"));
      return;
    }

    try {
      setIsRequestingCharge(true);
      await fetcher.post(`/api/provider/bookings/${bookingId}/request-payment`, {
        description: chargeDescription.trim(),
        amount: amountNum,
      });
      toast.success(t("web.provider.bookings.detail.toast.chargeSent"));
      setChargeDescription("");
      setChargeAmount("");
      loadAdditionalCharges();
    } catch (err) {
      toast.error(err instanceof FetchError ? err.message : t("web.provider.bookings.detail.toast.chargeSendFailed"));
    } finally {
      setIsRequestingCharge(false);
    }
  };

  const handleSendChargeToClient = async (chargeId: string) => {
    try {
      setSendingChargeNotify(chargeId);
      await fetcher.post(
        `/api/provider/bookings/${bookingId}/additional-charges/${chargeId}/notify`,
        {}
      );
      toast.success(t("web.provider.bookings.detail.toast.reminderSent"));
    } catch (err) {
      toast.error(err instanceof FetchError ? err.message : t("web.provider.bookings.detail.toast.reminderFailed"));
    } finally {
      setSendingChargeNotify(null);
    }
  };

  const handleReschedule = async () => {
    if (!booking) return;
    if (!rescheduleDate || !rescheduleTime) {
      toast.error(t("web.provider.bookings.detail.toast.selectDateTime"));
      return;
    }
    try {
      setIsRescheduling(true);
      const tz = resolveBookingDisplayTimeZone(booking.display_time_zone);
      const [year, month, day] = rescheduleDate.split("-").map(Number);
      const [hour, minute] = rescheduleTime.split(":").map(Number);
      const wall = new Date(year, (month || 1) - 1, day || 1, hour || 0, minute || 0, 0, 0);
      await fetcher.patch(`/api/provider/bookings/${bookingId}`, {
        scheduled_at: fromBusinessTime(wall, tz).toISOString(),
        version: booking.version,
        notify_customer: notifyCustomerOnReschedule,
      });
      toast.success(t("web.provider.bookings.detail.toast.rescheduled"));
      setShowReschedule(false);
      loadBooking();
    } catch (err) {
      if (err instanceof FetchError && err.status === 409) {
        setConflictError(t("web.provider.bookings.detail.toast.bookingChanged"));
        toast.error(t("web.provider.bookings.detail.toast.bookingChanged"));
      } else {
        toast.error(t("web.provider.bookings.detail.toast.rescheduleFailed"));
      }
    } finally {
      setIsRescheduling(false);
    }
  };

  const handleMarkPaid = async (confirmRecollect = false) => {
    if (!booking) return;
    if (markPaidMethod === "paystack_terminal") {
      setShowMarkPaid(false);
      void openPaystackTerminalCollection();
      return;
    }
    if (markPaidMethod === "paycloud_terminal") {
      setShowMarkPaid(false);
      openPaycloudCheckout();
      return;
    }
    const tp = booking.total_paid ?? 0;
    const tr = booking.total_refunded ?? 0;
    const ta = booking.total_amount ?? 0;
    const walletAmt = Number((booking as unknown as Record<string, unknown>).wallet_amount ?? 0);
    const giftCardAmt = Number((booking as unknown as Record<string, unknown>).gift_card_amount ?? 0);
    const outstandingAmt = computeBookingOutstandingDisplay({
      totalAmount: ta, totalPaid: tp, totalRefunded: tr,
      walletAmount: walletAmt, giftCardAmount: giftCardAmt,
      unpaidAdditionalCharges: unpaidChargesTotal, paymentStatus: booking.payment_status,
      pendingWalletGiftAmount: heldWalletGift(booking),
    });
    const paymentAmount = roundCurrency(outstandingAmt);
    if (paymentAmount <= 0) {
      toast.error(
        outstandingAmt < 0
          ? t("web.provider.bookings.detail.toast.noBalanceOverpaid")
          : t("web.provider.bookings.detail.toast.noBalance")
      );
      return;
    }
    const requiresRecollectConfirm =
      String(booking.payment_status ?? "").toLowerCase() === "refunded";
    if (requiresRecollectConfirm && !confirmRecollect) {
      const ok = window.confirm(
        `${t("provider.mobile.screens.bookingDetail.bookingWasRefundedTitle")}\n\n${t("provider.mobile.screens.bookingDetail.bookingWasRefundedBody")}`,
      );
      if (!ok) return;
      return void handleMarkPaid(true);
    }
    try {
      setIsMarkingPaid(true);
      await fetcher.post(`/api/provider/bookings/${bookingId}/mark-paid`, {
        payment_method: markPaidMethod,
        amount: paymentAmount,
        settle_additional_charges: true,
        idempotency_key: `manual:${bookingId}:${markPaidMethod}:${paymentAmount}:${roundCurrency(Number(tp))}`,
        ...(confirmRecollect ? { confirm_recollect: true } : {}),
      });
      toast.success(t("web.provider.bookings.detail.toast.markedPaid"));
      setShowMarkPaid(false);
      await Promise.all([loadBooking(), loadAdditionalCharges()]);
    } catch (err) {
      if (
        err instanceof FetchError &&
        err.status === 409 &&
        (err.code === "REFUNDED_BOOKING" || err.message.includes("refunded"))
      ) {
        const ok = window.confirm(
          `${t("provider.mobile.screens.bookingDetail.bookingWasRefundedTitle")}\n\n${t("provider.mobile.screens.bookingDetail.bookingWasRefundedBody")}`,
        );
        if (ok) {
          setIsMarkingPaid(false);
          return void handleMarkPaid(true);
        }
      } else {
        toast.error(err instanceof FetchError ? err.message : t("web.provider.bookings.detail.toast.markPaidFailed"));
      }
    } finally {
      setIsMarkingPaid(false);
    }
  };

  const handleSendPaymentLink = async () => {
    if (!booking) return;
    if (
      (sendPaymentLinkMethod === "email" || sendPaymentLinkMethod === "both") &&
      !booking.customer_email
    ) {
      toast.error(t("web.provider.bookings.detail.toast.emailRequired"));
      return;
    }
    if (
      (sendPaymentLinkMethod === "sms" || sendPaymentLinkMethod === "both") &&
      !booking.customer_phone
    ) {
      toast.error(t("web.provider.bookings.detail.toast.phoneRequired"));
      return;
    }
    try {
      setSendingPaymentLink(true);
      await fetcher.post(`/api/provider/bookings/${bookingId}/send-payment-link`, {
        delivery_method: sendPaymentLinkMethod,
      });
      toast.success(
        sendPaymentLinkMethod === "both"
          ? t("web.provider.bookings.detail.sendLink.sentBoth")
          : t("web.provider.bookings.detail.sendLink.sentVia", { method: sendPaymentLinkMethod === "email" ? t("web.provider.bookings.detail.sendLink.email").toLowerCase() : t("web.provider.bookings.detail.sendLink.sms") })
      );
      setShowSendPaymentLink(false);
      loadBooking();
    } catch (err) {
      toast.error(err instanceof FetchError ? err.message : t("web.provider.bookings.detail.toast.chargeSendFailed"));
    } finally {
      setSendingPaymentLink(false);
    }
  };

  const handleChargeMarkPaid = async () => {
    if (!chargeMarkPaidId) return;
    if (chargeMarkPaidMethod === "paycloud_terminal") {
      const c = additionalCharges.find((x) => x.id === chargeMarkPaidId);
      if (!c) return;
      setChargeMarkPaidId(null);
      openPaycloudAdditionalCharge(c.id, Number(c.amount_due ?? c.amount ?? 0));
      return;
    }
    try {
      setMarkingChargePaid(true);
      await fetcher.post(
        `/api/provider/bookings/${bookingId}/additional-charges/${chargeMarkPaidId}/mark-paid`,
        {
          payment_method: chargeMarkPaidMethod,
          notes: t("web.provider.bookings.detail.toast.chargeMarkedPaidNote", {
            method: chargeMarkPaidMethod,
          }),
        }
      );
      toast.success(t("web.provider.bookings.detail.toast.chargeMarkedPaid"));
      setChargeMarkPaidId(null);
      await Promise.all([loadAdditionalCharges(), loadBooking()]);
    } catch (err) {
      toast.error(err instanceof FetchError ? err.message : t("web.provider.bookings.detail.toast.markPaidFailed"));
    } finally {
      setMarkingChargePaid(false);
    }
  };

  useEffect(() => {
    if (!showRefund || !bookingId || !canIssueRefunds) return;
    let cancelled = false;
    setRefundOptionsLoading(true);
    void (async () => {
      try {
        const res = await fetcher.get<{
          data?: {
            caps?: {
              maxRefundable: number;
              onlineCap: number;
              cashCap: number;
              terminalCap: number;
              hasCustomerAccount: boolean;
              suggestedMethod: "store_credit" | "cash" | "original";
            };
          };
        }>(`/api/provider/bookings/${bookingId}/refund-options`);
        if (cancelled) return;
        const caps = res?.data?.caps;
        if (caps) {
          setRefundCaps(caps);
          setRefundMethod(caps.suggestedMethod);
        }
      } catch {
        if (!cancelled) setRefundCaps(null);
      } finally {
        if (!cancelled) setRefundOptionsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [showRefund, bookingId, canIssueRefunds]);

  const handleRefund = async (options?: { recordOnly?: boolean }) => {
    if (!booking) return;
    const amount = parseFloat(refundAmount);
    if (!Number.isFinite(amount) || amount <= 0) {
      toast.error(t("web.provider.bookings.detail.toast.enterValidAmount"));
      return;
    }
    if (amount > maxRefundable + 0.0001) {
      toast.error(t("web.provider.bookings.detail.toast.refundExceeds", { amount: formatMoney(maxRefundable) }));
      return;
    }
    const reason = refundReason.trim();
    if (!reason) {
      toast.error(t("web.provider.bookings.detail.toast.enterRefundReason"));
      return;
    }
    try {
      setIsRefunding(true);
      const res = await fetcher.post<{ data?: { pending_terminal?: boolean } }>(
        `/api/provider/bookings/${bookingId}/refund`,
        {
          amount,
          reason,
          refund_method: options?.recordOnly ? "original" : refundMethod,
          ...(options?.recordOnly ? { record_only: true } : {}),
        },
      );
      if (options?.recordOnly) {
        toast.success(t("web.provider.bookings.detail.refund.yocoRecorded"));
      } else if (res?.data?.pending_terminal) {
        toast.success(t("web.provider.bookings.detail.refund.sentToCardMachine"));
      } else {
        toast.success(
          refundMethod === "cash" ? t("web.provider.bookings.detail.toast.refundCash") : t("web.provider.bookings.detail.toast.refundWallet"),
        );
      }
      setYocoRefundPendingRecord(false);
      setRefundConfirmOpen(false);
      setShowRefund(false);
      setRefundAmount("");
      setRefundReason("");
      setRefundCaps(null);
      loadBooking();
    } catch (err) {
      if (err instanceof FetchError && err.code === "YOCO_REFUND_ON_MACHINE") {
        setYocoRefundPendingRecord(true);
        return;
      }
      if (err instanceof FetchError && err.code === "WALLET_REFUND_CAP_EXCEEDED") {
        toast.error(t("provider.mobile.screens.groupBookings.refundWalletCapExceeded"));
        return;
      }
      toast.error(err instanceof FetchError ? err.message : t("web.provider.bookings.detail.toast.refundFailed"));
    } finally {
      setIsRefunding(false);
    }
  };

  const openYocoCheckout = useCallback(async () => {
    const b = booking;
    if (!b) return;
    const totalPaidLocal = b.total_paid ?? 0;
    const totalRefundedLocal = b.total_refunded ?? 0;
    const totalAmountLocal = b.total_amount ?? 0;
    const walletLocal = Number((b as unknown as Record<string, unknown>).wallet_amount ?? 0);
    const giftLocal = Number((b as unknown as Record<string, unknown>).gift_card_amount ?? 0);
    const outstandingLocal = computeBookingOutstandingDisplay({
      totalAmount: totalAmountLocal, totalPaid: totalPaidLocal, totalRefunded: totalRefundedLocal,
      walletAmount: walletLocal, giftCardAmount: giftLocal,
      unpaidAdditionalCharges: unpaidChargesTotal, paymentStatus: b.payment_status,
      pendingWalletGiftAmount: heldWalletGift(b),
    });
    const chargeAmount = roundCurrency(outstandingLocal);
    const isStartedLocal = ["started", "in_progress"].includes(b.status);
    const canMarkPaidLocal = chargeAmount > 0 && (b.status === "completed" || isStartedLocal);

    if (chargeAmount <= 0) {
      toast.error(t("web.provider.bookings.detail.toast.noBalance"));
      return;
    }
    if (!canMarkPaidLocal) {
      toast.error(t("web.provider.bookings.detail.toast.startBeforeCard"));
      return;
    }

    let saleId = yocoBookingSaleIdRef.current ?? yocoBookingSaleId;
    const snap = yocoPendingSaleOutstandingSnapshotRef.current;
    if (
      saleId &&
      snap != null &&
      Number.isFinite(snap) &&
      Math.abs(snap - chargeAmount) > 0.02
    ) {
      yocoBookingSaleIdRef.current = null;
      setYocoBookingSaleId(null);
      yocoPendingSaleOutstandingSnapshotRef.current = null;
      saleId = null;
    }

    if (!saleId) {
      const builtItems = buildSaleItemsFromBookingDetail(b);
      if (builtItems.length === 0) {
        toast.error(t("web.provider.bookings.detail.toast.cannotCharge"));
        return;
      }
      let items = builtItems;
      let subtotal =
        typeof b.subtotal === "number" && b.subtotal > 0
          ? b.subtotal
          : builtItems.reduce((s, i) => addMoney(s, multiplyMoney(i.unit_price, i.quantity)), 0);
      let taxAmount = typeof b.tax_amount === "number" ? b.tax_amount : 0;
      let discountAmount = typeof b.discount_amount === "number" ? b.discount_amount : 0;
      const bookingTotal =
        typeof b.total_amount === "number" ? b.total_amount : subtractMoney(addMoney(subtotal, taxAmount), discountAmount);

      if (Math.abs(chargeAmount - bookingTotal) > 0.01) {
        items = [
          {
            item_id: null,
            product_variant_id: null,
            type: "service",
            name: t("web.provider.bookings.detail.paymentMethods.bookingBalanceDue"),
            quantity: 1,
            unit_price: chargeAmount,
          },
        ];
        subtotal = chargeAmount;
        taxAmount = 0;
        discountAmount = 0;
      }

      const trRaw = typeof b.tax_rate === "number" ? b.tax_rate : 0;
      const taxRate = trRaw > 1 ? trRaw / 100 : trRaw;
      const staffId = b.services?.[0]?.staff_id ?? null;

      setPreparingYocoSale(true);
      try {
        const res = await fetcher.post<{ data: { id: string } }>("/api/provider/sales", {
          customer_id: b.customer_id,
          location_id: b.location_id ?? null,
          staff_id: staffId,
          sale_date: b.scheduled_at,
          items: items.map((i) => ({
            item_id: i.item_id,
            product_variant_id: i.product_variant_id ?? null,
            type: i.type,
            name: i.name,
            quantity: i.quantity,
            unit_price: i.unit_price,
          })),
          subtotal,
          tax_rate: taxRate,
          tax_amount: taxAmount,
          discount_amount: discountAmount,
          total_amount: chargeAmount,
          payment_method: "yoco",
          payment_status: "pending",
          notes: `booking_collection:${bookingId}`,
        });
        const newId = res.data?.id;
        if (!newId) {
          toast.error(t("web.provider.bookings.detail.toast.cardPaymentFailed"));
          return;
        }
        saleId = newId;
        yocoBookingSaleIdRef.current = saleId;
        setYocoBookingSaleId(saleId);
        yocoPendingSaleOutstandingSnapshotRef.current = chargeAmount;
      } catch (err) {
        toast.error(err instanceof FetchError ? err.message : t("web.provider.bookings.detail.toast.cardPaymentFailed"));
        return;
      } finally {
        setPreparingYocoSale(false);
      }
    }

    yocoPendingChargeAmountRef.current = chargeAmount;
    setCardMachineAmount(chargeAmount);
    setCardMachineOpen(true);
  }, [booking, bookingId, yocoBookingSaleId]);

  const openPaycloudCheckout = useCallback(() => {
    const b = booking;
    if (!b) return;
    const unpaidChargesTotal = Array.isArray((b as any).additional_charges)
      ? (b as any).additional_charges
          .filter((c: any) => isChargeOutstanding(c?.status))
          .reduce((s: number, c: any) => addMoney(s, Number(c?.amount || 0)), 0)
      : Number((b as any).unpaid_additional_charges || 0);
    const outstanding = computeBookingOutstandingDisplay({
      totalAmount: Number(b.total_amount ?? 0),
      totalPaid: Number(b.total_paid ?? 0),
      totalRefunded: Number(b.total_refunded ?? 0),
      walletAmount: Number((b as any).wallet_amount ?? 0),
      giftCardAmount: Number((b as any).gift_card_amount ?? 0),
      unpaidAdditionalCharges: unpaidChargesTotal,
      paymentStatus: b.payment_status,
      pendingWalletGiftAmount: heldWalletGift(b),
    });
    const { chargeAmount } = computePaycloudBookingChargeAmount({
      outstanding,
      depositRequired: Boolean((b as { deposit_required?: boolean }).deposit_required),
      depositAmount: Number((b as { deposit_amount?: number }).deposit_amount ?? 0),
      totalPaid: Number(b.total_paid ?? 0),
      unpaidAdditionalCharges: unpaidChargesTotal,
      pendingWalletGiftAmount: heldWalletGift(b),
    });
    const rounded = roundCurrency(chargeAmount);
    if (rounded <= 0) {
      toast.error(t("web.provider.bookings.detail.toast.noBalanceCollect"));
      return;
    }
    setPaycloudEntityType("booking");
    setPaycloudEntityId(bookingId);
    setCardMachineAmount(rounded);
    setCardMachineOpen(true);
  }, [booking, bookingId]);

  const openPaycloudAdditionalCharge = useCallback(
    (chargeId: string, chargeAmount: number) => {
      if (chargeAmount <= 0) {
        toast.error(t("web.provider.bookings.detail.toast.noBalanceCollect"));
        return;
      }
      setPaycloudEntityType("additional_charge");
      setPaycloudEntityId(chargeId);
      setCardMachineAmount(chargeAmount);
      setCardMachineOpen(true);
    },
    [],
  );

  useEffect(() => {
    postCreateCollectHandledRef.current = false;
  }, [bookingId]);

  useEffect(() => {
    if (postCreateCollectHandledRef.current) return;
    const b = booking;
    if (!b || isLoading || paycloudReadinessLoading) return;

    const collectPaycloud = searchParams.get("collectPaycloud");
    const collectYoco = searchParams.get("collectYoco");
    if (collectPaycloud !== "1" && collectYoco !== "1") return;

    const lifecycle = String(b.status ?? "");
    const cancelled = lifecycle === "cancelled" || lifecycle === "canceled" || lifecycle === "no_show";
    if (cancelled) return;

    const unpaidCharges = additionalCharges
      .filter((ac) => isChargeOutstanding(ac.status))
      .reduce((sum, ac) => addMoney(sum, Number(ac.amount ?? 0)), 0);
    const outstandingAmt = computeBookingOutstandingDisplay({
      totalAmount: Number(b.total_amount ?? 0),
      totalPaid: Number(b.total_paid ?? 0),
      totalRefunded: Number(b.total_refunded ?? 0),
      walletAmount: Number((b as unknown as Record<string, unknown>).wallet_amount ?? 0),
      giftCardAmount: Number((b as unknown as Record<string, unknown>).gift_card_amount ?? 0),
      unpaidAdditionalCharges: unpaidCharges,
      paymentStatus: b.payment_status,
      pendingWalletGiftAmount: heldWalletGift(b),
    });
    if (outstandingAmt <= 0 || !canProcessPayments) return;

    if (collectPaycloud === "1") {
      if (!paycloudEnabled || !paycloudCollectEnabled) return;
      postCreateCollectHandledRef.current = true;
      const nextParams = new URLSearchParams(searchParams.toString());
      nextParams.delete("collectPaycloud");
      const qs = nextParams.toString();
      router.replace(
        qs ? `/provider/bookings/${bookingId}?${qs}` : `/provider/bookings/${bookingId}`,
        { scroll: false },
      );
      openPaycloudCheckout();
      return;
    }

    if (
      collectYoco === "1" &&
      yocoEnabled &&
      yocoIntegrationEnabled
    ) {
      postCreateCollectHandledRef.current = true;
      const nextParams = new URLSearchParams(searchParams.toString());
      nextParams.delete("collectYoco");
      const qs = nextParams.toString();
      router.replace(
        qs ? `/provider/bookings/${bookingId}?${qs}` : `/provider/bookings/${bookingId}`,
        { scroll: false },
      );
      void openYocoCheckout();
    }
  }, [
    additionalCharges,
    booking,
    bookingId,
    canProcessPayments,
    isLoading,
    openPaycloudCheckout,
    openYocoCheckout,
    paycloudCollectEnabled,
    paycloudEnabled,
    paycloudReadinessLoading,
    router,
    searchParams,
    yocoEnabled,
    yocoIntegrationEnabled,
  ]);

  const openPaystackTerminalCollection = useCallback(async () => {
    const b = booking as ProviderBookingDetail | null;
    if (!b) return;
    const totalAmountLocal = Number((b as any).total_amount ?? 0);
    const totalPaidLocal = Number((b as any).total_paid ?? 0);
    const totalRefundedLocal = Number((b as any).total_refunded ?? 0);
    const walletLocal = Number((b as any).wallet_amount ?? 0);
    const giftLocal = Number((b as any).gift_card_amount ?? 0);
    const unpaidChargesTotal = Array.isArray((b as any).additional_charges)
      ? (b as any).additional_charges
          .filter((charge: any) => isChargeOutstanding(charge?.status))
          .reduce((sum: number, charge: any) => addMoney(sum, Number(charge?.amount || 0)), 0)
      : 0;
    const outstandingLocal = computeBookingOutstandingDisplay({
      totalAmount: totalAmountLocal,
      totalPaid: totalPaidLocal,
      totalRefunded: totalRefundedLocal,
      walletAmount: walletLocal,
      giftCardAmount: giftLocal,
      unpaidAdditionalCharges: unpaidChargesTotal,
      paymentStatus: b.payment_status,
      pendingWalletGiftAmount: heldWalletGift(b),
    });
    const expectedAmount = roundCurrency(outstandingLocal);
    if (expectedAmount <= 0) {
      toast.error(t("web.provider.bookings.detail.toast.noBalanceCollect"));
      return;
    }

    try {
      setPreparingPaystackTerminal(true);
      const response = await fetcher.post<{
        data?: {
          terminal?: {
            terminal_code?: string;
            payment_link?: string | null;
            terminal_url?: string | null;
            qr_url?: string | null;
          };
          customerReference?: string | null;
          expectedAmount?: number;
        };
      }>("/api/provider/paystack/terminal-payments", {
        entity_type: "booking",
        entity_id: bookingId,
        expected_amount: expectedAmount,
        customer_reference: (b as any).booking_number ?? bookingId,
      });
      const code = response.data?.terminal?.terminal_code;
      if (!code) {
        toast.error(t("web.provider.bookings.detail.toast.noPaystackTerminal"));
        return;
      }
      setPaystackTerminalCode(code);
      setPaystackTerminalReference(
        response.data?.customerReference ?? (b as any).booking_number ?? bookingId,
      );
      setPaystackTerminalLink(
        response.data?.terminal?.payment_link ?? response.data?.terminal?.terminal_url ?? null,
      );
      setPaystackTerminalQr(response.data?.terminal?.qr_url ?? null);
      setShowPaystackTerminal(true);
    } catch (err) {
      toast.error(err instanceof FetchError ? err.message : t("web.provider.bookings.detail.toast.paystackPrepareFailed"));
    } finally {
      setPreparingPaystackTerminal(false);
    }
  }, [booking, bookingId]);

  const finalizeYocoBookingPayment = useCallback(
    async (payment: YocoPayment) => {
      const reference = payment.yoco_payment_id;
      if (!reference) {
        toast.error(t("web.provider.bookings.detail.toast.missingReference"));
        return;
      }
      const saleId = yocoBookingSaleIdRef.current ?? yocoBookingSaleId;
      if (!saleId) {
        toast.error(t("web.provider.bookings.detail.toast.missingSaleRecord"));
        return;
      }
      const b = booking;
      if (!b) return;
      const tp = b.total_paid ?? 0;
      const tr = b.total_refunded ?? 0;
      const ta = b.total_amount ?? 0;
      const walletCalc = Number((b as unknown as Record<string, unknown>).wallet_amount ?? 0);
      const giftCalc = Number((b as unknown as Record<string, unknown>).gift_card_amount ?? 0);
      const outstandingCalc = computeBookingOutstandingDisplay({
        totalAmount: ta, totalPaid: tp, totalRefunded: tr,
        walletAmount: walletCalc, giftCardAmount: giftCalc,
        unpaidAdditionalCharges: unpaidChargesTotal, paymentStatus: b.payment_status,
        pendingWalletGiftAmount: heldWalletGift(b),
      });

      try {
        await providerApi.updateSale(saleId, {
          payment_status: "completed",
          payment_provider: "yoco",
          payment_provider_id: reference,
        });
      } catch {
        toast.error(
          t("web.provider.bookings.detail.toast.terminalFinalizeFailed")
        );
        return;
      }

      const chargeForBooking = yocoPendingChargeAmountRef.current ?? outstandingCalc;
      try {
        // §Yoco-audit 2026-05: pass `payment_provider: "yoco"` so the
        // mark-paid route stores the row with `payment_provider = 'yoco'`
        // and the partial unique index (migration 536) actually enforces
        // idempotency on the Yoco reference. Without this the row landed as
        // `payment_provider = 'other'` and the yoco-reconciliation report
        // could not match the booking_payments row to provider_yoco_payments.
        await fetcher.post(`/api/provider/bookings/${bookingId}/mark-paid`, {
          payment_method: "card",
          payment_provider: "yoco",
          reference,
          amount: roundCurrency(chargeForBooking),
          settle_additional_charges: true,
        });
      } catch (err) {
        toast.error(
          err instanceof FetchError
            ? t("web.provider.bookings.detail.toast.saleSavedBookingFailed", { error: err.message })
            : t("web.provider.bookings.detail.toast.saleSavedBookingFailed")
        );
        await loadBooking();
        return;
      }

      yocoBookingSaleIdRef.current = null;
      setYocoBookingSaleId(null);
      yocoPendingChargeAmountRef.current = null;
      yocoPendingSaleOutstandingSnapshotRef.current = null;
      setCardMachineOpen(false);
      toast.success(t("web.provider.bookings.detail.toast.paymentRecorded"));
      await Promise.all([loadBooking(), loadAdditionalCharges()]);
    },
    [booking, bookingId, loadBooking, yocoBookingSaleId]
  );

  const handleSaveNotes = async () => {
    if (!booking) return;
    try {
      setIsSavingNotes(true);
      await fetcher.patch(`/api/provider/bookings/${bookingId}`, {
        special_requests: notesText,
        version: booking.version,
      });
      toast.success(t("web.provider.bookings.detail.toast.notesSaved"));
      setEditingNotes(false);
      loadBooking();
    } catch {
      toast.error(t("web.provider.bookings.detail.toast.notesSaveFailed"));
    } finally {
      setIsSavingNotes(false);
    }
  };

  const handleStartJourney = async (etaMinutes?: number | null) => {
    try {
      setIsStartingJourney(true);
      const payload =
        etaMinutes != null && etaMinutes > 0 ? { eta_minutes: etaMinutes } : {};
      await fetcher.post(`/api/provider/bookings/${bookingId}/start-journey`, payload);
      toast.success(
        etaMinutes != null && etaMinutes > 0
          ? t("web.provider.bookings.detail.toast.journeyStartedEta", { minutes: etaMinutes })
          : t("web.provider.bookings.detail.toast.journeyStarted"),
      );
      loadBooking();
    } catch (err) {
      toast.error(err instanceof FetchError ? err.message : t("web.provider.bookings.detail.toast.journeyFailed"));
    } finally {
      setIsStartingJourney(false);
    }
  };

  const handleUpdateEta = async (etaMinutes: number | null) => {
    if (etaMinutes == null || etaMinutes < 1) {
      toast.error(t("web.provider.bookings.detail.toast.etaRange"));
      return;
    }
    try {
      setIsUpdatingEta(true);
      await fetcher.patch(`/api/provider/bookings/${bookingId}/eta`, {
        eta_minutes: etaMinutes,
      });
      toast.success(t("web.provider.bookings.detail.toast.etaUpdated", { minutes: etaMinutes }));
      loadBooking();
    } catch (err) {
      toast.error(err instanceof FetchError ? err.message : t("web.provider.bookings.detail.toast.etaFailed"));
    } finally {
      setIsUpdatingEta(false);
    }
  };

  const handleMarkArrived = async () => {
    try {
      setIsMarkingArrived(true);
      let latitude: number | undefined;
      let longitude: number | undefined;
      if (typeof navigator !== "undefined" && navigator.geolocation) {
        const pos = await new Promise<GeolocationPosition>((resolve, reject) => {
          navigator.geolocation.getCurrentPosition(resolve, reject, {
            enableHighAccuracy: true,
            timeout: 10000,
            maximumAge: 5000,
          });
        });
        latitude = pos.coords.latitude;
        longitude = pos.coords.longitude;
      }
      const arriveRes = await fetcher.post<{ data: { qr_code?: QRCodeData | null } }>(
        `/api/provider/bookings/${bookingId}/arrive`,
        {
          ...(latitude != null && { latitude }),
          ...(longitude != null && { longitude }),
        }
      );
      const qr = arriveRes.data?.qr_code;
      setBackupArrivalQr(qr && typeof qr === "object" && "verification_code" in qr ? qr : null);
      toast.success(t("web.provider.bookings.detail.toast.markedArrived"));
      loadBooking();
    } catch (err) {
      toast.error(err instanceof FetchError ? err.message : t("web.provider.bookings.detail.toast.markArrivedFailed"));
    } finally {
      setIsMarkingArrived(false);
    }
  };

  const handleVerifyArrival = async () => {
    const code = arrivalPinInput.replace(/\D/g, "");
    if (code.length !== 4 && code.length !== 6) {
      toast.error(ARRIVAL_PIN_TOAST_PROVIDER_INCOMPLETE);
      return;
    }
    setIsVerifyingArrival(true);
    try {
      await fetcher.post(`/api/provider/bookings/${bookingId}/verify-arrival`, { otp: code });
      toast.success(t("web.provider.bookings.detail.toast.verifiedCanStart"));
      setArrivalPinInput("");
      loadBooking();
    } catch (err) {
      toast.error(err instanceof FetchError ? err.message : t("web.provider.bookings.detail.toast.verifyFailed"));
    } finally {
      setIsVerifyingArrival(false);
    }
  };

  const handleResendArrivalOtp = async () => {
    setIsResendingArrivalOtp(true);
    try {
      await fetcher.post(`/api/provider/bookings/${bookingId}/resend-arrival-otp`, {});
      toast.success(t("web.provider.bookings.detail.toast.codeSent"));
      loadBooking();
    } catch (err) {
      toast.error(err instanceof FetchError ? err.message : t("web.provider.bookings.detail.toast.resendFailed"));
    } finally {
      setIsResendingArrivalOtp(false);
    }
  };

  const handleOverrideArrivalVerification = async () => {
    const reasonText = prompt(
      t("web.provider.bookings.detail.toast.overridePrompt"),
    );
    if (!reasonText?.trim()) return;
    setIsOverridingArrival(true);
    try {
      await fetcher.post(`/api/provider/bookings/${bookingId}/override-arrival-verification`, {
        reason_code: "other",
        reason_text: reasonText.trim(),
      });
      toast.success(t("web.provider.bookings.detail.toast.overrideSuccess"));
      loadBooking();
    } catch (err) {
      toast.error(err instanceof FetchError ? err.message : t("web.provider.bookings.detail.toast.overrideFailed"));
    } finally {
      setIsOverridingArrival(false);
    }
  };

  /**
   * P8 (audit 2026-04): manually fire provider → customer notifications
   * via the existing REST routes. These were previously only callable from
   * the WaitingRoom server actions; the detail page had no UI.
   */
  const handleResendNotification = async (
    type: "confirmation" | "reminder",
  ) => {
    setIsNotifying(true);
    try {
      const res = await fetcher.post(
        `/api/provider/bookings/${bookingId}/notify-resend`,
        { type },
      );
      const r = (res ?? {}) as { sent?: boolean; error?: string };
      if (r.sent) {
        toast.success(
          type === "confirmation"
            ? t("web.provider.bookings.detail.toast.confirmationResent")
            : t("web.provider.bookings.detail.toast.reminderSentCustomer"),
        );
      } else {
        toast.error(r.error || t("web.provider.bookings.detail.toast.notificationFailed"));
      }
    } catch (err) {
      toast.error(
        err instanceof FetchError
          ? err.message
          : t("web.provider.bookings.detail.toast.notificationSendFailed"),
      );
    } finally {
      setIsNotifying(false);
    }
  };

  const handleSendCancellationNotice = async () => {
    setIsNotifying(true);
    try {
      // Infer the cancellation_type the server expects. `no_show` and
      // `late_cancel` are meaningful for refund/fee accounting — we route
      // the detail page's generic button to `normal` unless the booking is
      // already marked `no_show`, matching the validator contract.
      const cancellation_type = isNoShow ? "no_show" : "normal";
      const res = await fetcher.post(
        `/api/provider/bookings/${bookingId}/notify-cancellation`,
        { cancellation_type },
      );
      const r = (res ?? {}) as { sent?: boolean; error?: string };
      if (r.sent) {
        toast.success(t("web.provider.bookings.detail.toast.cancellationNoticeSent"));
      } else {
        toast.error(r.error || t("web.provider.bookings.detail.toast.cancellationNoticeFailed"));
      }
    } catch (err) {
      toast.error(
        err instanceof FetchError
          ? err.message
          : t("web.provider.bookings.detail.toast.cancellationNoticeSendFailed"),
      );
    } finally {
      setIsNotifying(false);
    }
  };

  const submitVerifyQrBody = async (body: {
    verification_code?: string;
    qr_data?: string;
  }): Promise<boolean> => {
    setIsVerifyingQrArrival(true);
    try {
      await fetcher.post(`/api/provider/bookings/${bookingId}/verify-qr`, body);
      toast.success(t("web.provider.bookings.detail.toast.verifiedCanStart"));
      setQrArrivalCodeInput("");
      setQrPasteJson("");
      loadBooking();
      return true;
    } catch (err) {
      toast.error(err instanceof FetchError ? err.message : t("web.provider.bookings.detail.toast.verifyQrFailed"));
      return false;
    } finally {
      setIsVerifyingQrArrival(false);
    }
  };

  const handleVerifyQrArrival = async () => {
    const trimmedPaste = qrPasteJson.trim();
    const code = qrArrivalCodeInput.replace(/\s/g, "").toUpperCase();
    const body: { verification_code?: string; qr_data?: string } = {};
    if (trimmedPaste.startsWith("{")) {
      body.qr_data = trimmedPaste;
    } else if (code.length >= 8) {
      body.verification_code = code;
    } else {
      toast.error(
        t("web.provider.bookings.detail.toast.verifyQrHint")
      );
      return;
    }
    await submitVerifyQrBody(body);
  };

  const unpaidChargesTotal = useMemo(
    () =>
      additionalCharges
        .filter((ac) => isChargeOutstanding(ac.status))
        .reduce((sum, ac) => addMoney(sum, Number(ac.amount ?? 0)), 0),
    [additionalCharges],
  );

  const completionChecklist = useMemo(() => {
    if (!booking) {
      return buildBookingCompletionChecklist({
        status: null,
        paymentStatus: null,
        outstanding: 0,
        unpaidAdditionalCharges: 0,
        productOrders: [],
        hasProductsOnBooking: false,
      });
    }
    const productLines = collectBookingProductLines(booking);
    const out = computeBookingOutstandingDisplay({
      totalAmount: Number(booking.total_amount ?? 0),
      totalPaid: Number(booking.total_paid ?? 0),
      totalRefunded: Number(booking.total_refunded ?? 0),
      walletAmount: Number((booking as { wallet_amount?: number }).wallet_amount ?? 0),
      giftCardAmount: Number((booking as { gift_card_amount?: number }).gift_card_amount ?? 0),
      unpaidAdditionalCharges: unpaidChargesTotal,
      paymentStatus: booking.payment_status,
      pendingWalletGiftAmount: heldWalletGift(booking),
    });
    return buildBookingCompletionChecklist({
      status: booking.status,
      paymentStatus: booking.payment_status,
      outstanding: out,
      unpaidAdditionalCharges: unpaidChargesTotal,
      productOrders: booking.product_orders ?? [],
      hasProductsOnBooking: productLines.length > 0,
    });
  }, [booking, unpaidChargesTotal]);

  const primaryProductBlocker = useMemo(
    () => firstProductHandoverBlocker(completionChecklist.blockers),
    [completionChecklist.blockers],
  );

  const handleDetailHandoverAction = useCallback(
    async (blocker: CompletionBlocker, actionId: CompletionHandoverActionId) => {
      if (actionId === "collect_payment") {
        setCompleteBlock(null);
        setShowMarkPaid(true);
        return;
      }
      if (actionId === "view_charges") {
        setCompleteBlock(null);
        const el = document.getElementById("additional-charges");
        el?.scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }
      if (actionId === "manage_delivery" && blocker.orderId) {
        setCompleteBlock(null);
        openProductOrderView(blocker.orderId);
        return;
      }
      setHandoverBusy(true);
      try {
        await runCompletionHandoverAction(bookingId, blocker, actionId);
        toast.success(t("web.provider.bookings.statusActions.statusUpdated"));
        await loadBooking();
        const fresh = await fetchBookingCompletionChecklist(bookingId);
        if (fresh.allDone) {
          setCompleteBlock(null);
        } else {
          setCompleteBlock({
            reason: "checklist",
            blockers: fresh.blockers,
            message: t("web.provider.bookings.statusActions.checklistCompleteHint", {
              labels: fresh.blockingLabels.join(" · "),
            }),
          });
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : t("web.provider.bookings.statusActions.completeFailed"));
      } finally {
        setHandoverBusy(false);
      }
    },
    [bookingId, loadBooking, t],
  );

  const markPaidPaymentMethods = useMemo(() => {
    const bookingCurrency = (booking as { currency?: string } | null)?.currency ?? "ZAR";
    const outstandingForLabel = computeBookingOutstandingDisplay({
      totalAmount: Number(booking?.total_amount ?? 0),
      totalPaid: Number(booking?.total_paid ?? 0),
      totalRefunded: Number(booking?.total_refunded ?? 0),
      walletAmount: Number((booking as { wallet_amount?: number } | null)?.wallet_amount ?? 0),
      giftCardAmount: Number((booking as { gift_card_amount?: number } | null)?.gift_card_amount ?? 0),
      unpaidAdditionalCharges: unpaidChargesTotal,
      paymentStatus: booking?.payment_status,
      pendingWalletGiftAmount: heldWalletGift(booking),
    });
    const paycloudCollectContext = inferBookingCollectContext({
      totalAmount: Number(booking?.total_amount ?? 0),
      totalPaid: Number(booking?.total_paid ?? 0),
      unpaidAdditionalCharges: unpaidChargesTotal,
      outstanding: outstandingForLabel,
    });
    const methods: { label: string; value: PaymentMethodMain; helper?: string }[] =
      PAYMENT_METHODS_MAIN_BASE.filter((m) => m.value !== "card" || manualCardEnabled).map((m) => ({
        ...m,
        label: "labelKey" in m && m.labelKey
          ? t(`web.provider.bookings.detail.paymentMethods.${m.labelKey}`)
          : m.label,
      }));
    if (paystackTerminalReady) {
      methods.splice(2, 0, { label: t("web.provider.bookings.detail.paymentActions.paystackTerminal"), value: "paystack_terminal" });
    }
    if (paycloudEnabled && paycloudCollectEnabled) {
      methods.splice(2, 0, {
        label: formatPaycloudCollectLabel({
          context: paycloudCollectContext,
          amount: 0,
          currency: bookingCurrency,
        }),
        value: "paycloud_terminal",
      });
    }
    return methods;
  }, [
    booking,
    manualCardEnabled,
    paycloudCollectEnabled,
    paycloudEnabled,
    paystackTerminalReady,
    t,
    unpaidChargesTotal,
  ]);

  const chargePaymentMethods = useMemo(
    () =>
      [
        ...PAYMENT_METHODS_CHARGE_BASE.filter((m) => m.value !== "card" || manualCardEnabled).map((m) => ({
          ...m,
          label: "labelKey" in m && m.labelKey
            ? t(`web.provider.bookings.detail.paymentMethods.${m.labelKey}`)
            : m.label,
        })),
        ...(paycloudEnabled && paycloudCollectEnabled
          ? [{ label: t("web.provider.bookings.detail.paymentMethods.cardMachine"), value: "paycloud_terminal" as const }]
          : []),
      ],
    [manualCardEnabled, paycloudCollectEnabled, paycloudEnabled, t],
  );

  const actionModel = useMemo(
    () =>
      buildProviderBookingActionModel({
        id: bookingId,
        status: booking?.status,
        db_status: booking?.db_status,
        payment_status: booking?.payment_status,
        scheduled_at: booking?.scheduled_at,
        location_type: booking?.location_type,
        location_id: booking?.location_id,
        current_stage: booking?.current_stage,
        arrival_otp_verified: booking?.arrival_otp_verified,
        qr_code_verified: booking?.qr_code_verified,
        arrival_otp_pending: booking?.arrival_otp_pending,
        qr_arrival_pending: booking?.qr_arrival_pending,
        display_time_zone: booking?.display_time_zone,
      }),
    [booking, bookingId],
  );

  if (isLoading) {
    return (
      <div className="container mx-auto px-4 py-8">
        <LoadingTimeout loadingMessage={t("web.provider.bookings.detail.loading")} />
      </div>
    );
  }

  if (error || !booking) {
    return (
      <div className="container mx-auto px-4 py-8">
        <EmptyState
          title={t("web.provider.bookings.detail.notFoundTitle")}
          description={error || t("web.provider.bookings.detail.notFoundDescription")}
          action={{
            label: t("web.provider.bookings.detail.goBack"),
            onClick: () => router.push("/provider/bookings"),
          }}
        />
      </div>
    );
  }

  const b = booking;
  /** Snapshot avoids TS narrowing `status` after `.includes()` checks below (TS 5.x). */
  const bookingLifecycleStatus = b.status as Booking["status"];

  const isActive = ["pending", "booked", "confirmed", "waiting", "checked_in"].includes(bookingLifecycleStatus);
  const isStarted = ["started", "in_progress"].includes(bookingLifecycleStatus);
  const isCancelled = bookingLifecycleStatus === "cancelled";
  const isNoShow = bookingLifecycleStatus === "no_show";
  // "confirmed" means provider has actually confirmed the booking (not just pending/awaiting).
  const isConfirmedOrLater = ["booked", "confirmed", "waiting", "checked_in", "started", "in_progress"].includes(bookingLifecycleStatus);
  const isAtHome = b.location_type === "at_home";
  const bookingDbStatus = ((b as { db_status?: string | null }).db_status ?? "").toLowerCase();
  const customOfferPreferredDiffers = (() => {
    const offer = (b as { custom_offer?: { request?: { preferred_start_at?: string | null } | null } | null })
      .custom_offer;
    const preferred = offer?.request?.preferred_start_at;
    if (!preferred || !b.scheduled_at) return false;
    const a = new Date(preferred).getTime();
    const scheduledMs = new Date(b.scheduled_at).getTime();
    return Number.isFinite(a) && Number.isFinite(scheduledMs) && Math.abs(a - scheduledMs) > 60_000;
  })();
  const customOfferPreferredLabel =
    customOfferPreferredDiffers &&
    (b as { custom_offer?: { request?: { preferred_start_at?: string | null } | null } | null }).custom_offer
      ?.request?.preferred_start_at
      ? t("web.provider.bookings.detail.services.customerRequestedTime", {
          datetime: `${formatBookingDateInTimeZone(
            (b as { custom_offer?: { request?: { preferred_start_at?: string } | null } | null }).custom_offer!
              .request!.preferred_start_at!,
            b.display_time_zone,
          )} ${formatBookingTimeInTimeZone(
            (b as { custom_offer?: { request?: { preferred_start_at?: string } | null } | null }).custom_offer!
              .request!.preferred_start_at!,
            b.display_time_zone,
          )}`,
        })
      : null;
  const canStartJourney =
    canEditAppointments &&
    isAtHome &&
    (bookingDbStatus === "confirmed" ||
      (!bookingDbStatus && (bookingLifecycleStatus === "confirmed" || bookingLifecycleStatus === "booked"))) &&
    (b.current_stage == null || b.current_stage === "confirmed");
  const canMarkArrived =
    canEditAppointments && isAtHome && b.current_stage === "provider_on_way";
  const isEnRoute = isAtHome && b.current_stage === "provider_on_way";
  const isArrived = isAtHome && b.current_stage === "provider_arrived";
  const estimatedArrivalMs = b.estimated_arrival ? new Date(b.estimated_arrival).getTime() : NaN;
  const isRunningLate =
    isEnRoute && Number.isFinite(estimatedArrivalMs) && estimatedArrivalMs < nowMs;
  const arrivalVerified =
    b.arrival_otp_verified === true || b.qr_code_verified === true;
  const arrivalOtpPending = b.arrival_otp_pending === true;
  const qrArrivalPending = b.qr_arrival_pending === true;
  /**
   * Mirrors `filterInProgressWhenAtHomeVerificationPending` in the provider app so we do not
   * offer {t("web.provider.bookings.detail.atHome.startService")} while PIN/QR is still pending (POST start-service would reject with
   * VERIFICATION_NOT_COMPLETE when a verification method exists).
   */
  const atHomeHouseCallReadyForServiceStart =
    isAtHome &&
    b.current_stage === "provider_arrived" &&
    !(!arrivalVerified && (arrivalOtpPending || qrArrivalPending));
  /** Same lifecycle gate as provider mobile `allowedStatusTargets` / PATCH policy. */
  const canStartService =
    canEditAppointments &&
    ["confirmed", "booked", "checked_in", "waiting"].includes(bookingLifecycleStatus) &&
    (!isAtHome || atHomeHouseCallReadyForServiceStart);
  const canStartServiceInJourney = canStartService && isArrived;
  const totalPaid = Number(b.total_paid ?? 0) || 0;
  const totalRefunded = Number(b.total_refunded ?? 0) || 0;
  const totalAmount = Number(b.total_amount ?? 0) || 0;
  const walletAmountApplied = Number((b as unknown as Record<string, unknown>).wallet_amount ?? 0);
  const giftCardAmountApplied = Number((b as unknown as Record<string, unknown>).gift_card_amount ?? 0);
  const outstanding = computeBookingOutstandingDisplay({
    totalAmount,
    totalPaid,
    totalRefunded,
    walletAmount: walletAmountApplied,
    giftCardAmount: giftCardAmountApplied,
    unpaidAdditionalCharges: unpaidChargesTotal,
    paymentStatus: b.payment_status,
    pendingWalletGiftAmount: heldWalletGift(b),
  });
  const paymentDisplay = getBookingPaymentDisplay({
    paymentStatus: b.payment_status,
    outstandingBalance: outstanding,
    paymentOption: (b as unknown as Record<string, unknown>).payment_option as string | null | undefined,
    depositRequired: (b as unknown as Record<string, unknown>).deposit_required as boolean | null | undefined,
  });
  const netPaidAfterRefunds = subtractMoney(totalPaid, totalRefunded);
  const fallbackMaxRefundable = Math.max(0, netPaidAfterRefunds);
  const maxRefundable = refundCaps?.maxRefundable ?? fallbackMaxRefundable;
  const canMarkPaid =
    canProcessPayments &&
    outstanding > 0 &&
    (bookingLifecycleStatus === "completed" || isStarted);
  const markPaidPrimary =
    outstanding > 0 &&
    (b.current_stage === "service_completed" || bookingLifecycleStatus === "completed");
  const canRefund = canIssueRefunds && maxRefundable > 0.01;
  const refundShowWalletMethod =
    (refundCaps?.onlineCap ?? 0) > 0.01 && refundCaps?.hasCustomerAccount === true;
  const refundShowOriginalMethod =
    (refundCaps?.terminalCap ?? 0) > 0.01 && (yocoEnabled || paycloudEnabled);
  const refundShowCashMethod = (refundCaps?.cashCap ?? maxRefundable) > 0.01 || !refundCaps;
  const awaitingMachineRefunds =
    (b as unknown as { awaiting_machine_refunds?: Array<{ id: string; amount: number }> })
      .awaiting_machine_refunds ?? [];
  const awaitingMachineTotal = awaitingMachineRefunds.reduce((s, r) => addMoney(s, Number(r.amount ?? 0)), 0);
  const pendingCashRefunds =
    (b as unknown as { pending_cash_refunds?: Array<{ id: string; amount: number }> })
      .pending_cash_refunds ?? [];
  const pendingCashTotal = pendingCashRefunds.reduce((s, r) => addMoney(s, Number(r.amount ?? 0)), 0);
  /** Matches provider app + POST /send-payment-link (API rejects if already paid; needs email/SMS contact) */
  const canSendPaymentLink =
    canProcessPayments &&
    paymentLinkEnabled &&
    outstanding > 0 &&
    bookingLifecycleStatus !== "cancelled" &&
    b.payment_status !== "paid" &&
    !!(b.customer_email || b.customer_phone);
  const showYocoPayButton = yocoEnabled && yocoIntegrationEnabled && canMarkPaid;
  const showPaycloudPayButton = paycloudEnabled && canMarkPaid;
  const bookingCurrency = (b as { currency?: string }).currency ?? "ZAR";
  const paycloudCollectContext = inferBookingCollectContext({
    totalAmount,
    totalPaid,
    unpaidAdditionalCharges: unpaidChargesTotal,
    outstanding,
  });
  const showPaystackTerminalButton = paystackTerminalReady && canMarkPaid;

  const actionAllowedByPermission = (action: ProviderBookingAction) => {
    if (action.id === "cancel" || action.id === "mark_no_show") return canCancelAppointments;
    return canEditAppointments;
  };

  const permittedPrimaryAction =
    actionModel.primaryAction && actionAllowedByPermission(actionModel.primaryAction)
      ? actionModel.primaryAction
      : null;

  const runBookingAction = (action: ProviderBookingAction) => {
    if (!actionAllowedByPermission(action)) {
      toast.error(t("web.provider.bookings.detail.toast.noPermission"));
      return;
    }
    if (action.id === "start_journey") return void handleStartJourney(journeyEtaMinutes);
    if (action.id === "mark_arrived") return void handleMarkArrived();
    if (action.id === "start_service") return void handleStatusChange("started");
    if (action.id === "complete_service") return void handleStatusChange("completed");
    if (action.id === "cancel") return void handleStatusChange("cancelled");
    if (action.id === "mark_no_show") return void handleStatusChange("no_show");
    if (action.id === "check_in") return void handleStatusChange("checked_in");
    return void handleStatusChange(action.dbTarget);
  };

  return (
    <RoleGuard allowedRoles={["provider_owner", "provider_staff"]}>
      <div className="container mx-auto px-4 py-8 max-w-4xl">
        <div className="mb-6 flex items-center justify-between flex-wrap gap-2">
          <Link
            href="/provider/bookings"
            className="text-sm text-gray-600 hover:text-gray-900"
          >
            {t("web.provider.bookings.detail.backToBookings")}
          </Link>
          <div className="flex items-center gap-2">
            <SafetyPanicButton bookingId={bookingId} variant="outline" size="sm" />
            <BookingAuditLog bookingId={bookingId} />
          </div>
        </div>

        {/* Conflict Alert */}
        {conflictError && (
          <BookingConflictAlert
            conflictMessage={conflictError}
            onRefresh={() => {
              setConflictError(null);
              loadBooking();
            }}
            onDismiss={() => setConflictError(null)}
          />
        )}

        <div className="flex items-center justify-between mb-6">
          <div>
            <h1 className="text-3xl font-semibold mb-2">
              {booking.booking_number ? t("web.provider.bookings.detail.bookingNumber", { number: booking.booking_number }) : t("web.provider.bookings.detail.bookingTitle")}
            </h1>
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`inline-block px-3 py-1 rounded-full text-sm font-medium ${
                  bookingDbStatus === "checked_in"
                    ? "bg-indigo-100 text-indigo-800"
                    : bookingDbStatus === "waiting"
                    ? "bg-amber-100 text-amber-800"
                    : booking.status === "confirmed" || booking.status === "booked"
                    ? "bg-green-100 text-green-800"
                    : booking.status === "pending"
                    ? "bg-yellow-100 text-yellow-800"
                    : booking.status === "cancelled"
                    ? "bg-red-100 text-red-800"
                    : booking.status === "started" || booking.status === "in_progress"
                    ? "bg-blue-100 text-blue-800"
                    : booking.status === "completed"
                    ? "bg-emerald-100 text-emerald-800"
                    : booking.status === "no_show"
                    ? "bg-amber-100 text-amber-800"
                    : "bg-gray-100 text-gray-800"
                }`}
              >
                {bookingDbStatus === "checked_in"
                  ? t("web.provider.common.status.checkedIn")
                  : bookingDbStatus === "waiting"
                  ? t("web.provider.common.status.waiting")
                  : isAwaitingDeposit({
                      status: bookingDbStatus || String(booking.status ?? ""),
                      deposit_due_at: (booking as { deposit_due_at?: string | null }).deposit_due_at,
                    })
                  ? t("web.provider.appointmentStatusBadge.awaitingDeposit")
                  : booking.status === "booked"
                  ? t("web.provider.common.status.confirmed")
                  : booking.status === "started"
                  ? t("web.provider.common.status.inProgress")
                  : booking.status === "in_progress"
                  ? t("web.provider.common.status.inProgress")
                  : booking.status === "no_show"
                  ? t("web.provider.common.status.noShow")
                  : booking.status.charAt(0).toUpperCase() + booking.status.slice(1).replace(/_/g, " ")}
              </span>
              {(booking as any).booking_source === "walk_in" && (
                <span className="inline-block px-2 py-0.5 rounded-full text-xs font-medium bg-gray-100 text-gray-700">{t("web.provider.bookings.detail.badges.walkIn")}</span>
              )}
              {(booking as any).group_booking_ref && (
                <span className="inline-block px-2 py-0.5 rounded-full text-xs font-medium bg-indigo-100 text-indigo-700">{t("web.provider.bookings.detail.badges.group")}</span>
              )}
              {(booking as { custom_offer_id?: string | null }).custom_offer_id ? (
                <span className="inline-block px-2 py-0.5 rounded-full text-xs font-medium bg-pink-100 text-pink-800">
                  {t("web.provider.bookings.detail.badges.customOffer")}
                </span>
              ) : null}
              {(booking as { referral_source_name?: string | null }).referral_source_name ? (
                <span className="inline-block px-2 py-0.5 rounded-full text-xs font-medium bg-amber-100 text-amber-800">
                  {t("web.provider.bookings.detail.badges.foundVia", { source: (booking as { referral_source_name?: string | null }).referral_source_name })}
                </span>
              ) : null}
            </div>
          </div>
          <div className="flex flex-col items-end gap-2 sm:flex-row sm:items-center">
            <ShareReceiptButton kind="provider-booking" subjectId={bookingId} />
            <a
              href={`/api/provider/bookings/${bookingId}/receipt/pdf`}
              target="_blank"
              rel="noopener noreferrer"
              className="text-sm text-indigo-600 hover:text-indigo-800 hover:underline"
            >
              {t("web.provider.bookings.detail.viewReceiptPdf")}
            </a>
          </div>
        </div>

        <BookingReferencePanel
          bookingId={bookingId}
          bookingNumber={booking.booking_number}
          status={booking.status}
          paymentStatus={booking.payment_status}
          outstandingBalance={(booking as { outstanding_balance?: number }).outstanding_balance}
          audience="provider"
          supportPath="/provider/support-tickets/new"
          reportHref={`/account-settings/safety/report-user?bookingId=${encodeURIComponent(bookingId)}`}
        />

        <div className="mb-6">
          <BookingDepositHoldBanner
            appointment={booking as unknown as Appointment}
            outstanding={outstanding}
            confirmAnywayLoading={confirmDespiteDepositLoading}
            onResendLink={() => setShowSendPaymentLink(true)}
            onCollectPayment={() => {
              document.getElementById("provider-booking-collect")?.scrollIntoView({ behavior: "smooth", block: "center" });
            }}
            onConfirmAnyway={async () => {
              setConfirmDespiteDepositLoading(true);
              try {
                await handleStatusChange("confirmed");
              } finally {
                setConfirmDespiteDepositLoading(false);
              }
            }}
          />
        </div>

        {booking.status === "cancelled" && (
          <div className="mb-6 rounded-lg border border-red-200 bg-red-50 p-4">
            <h3 className="text-sm font-semibold text-red-800 mb-1">{t("web.provider.bookings.detail.cancelledBanner.title")}</h3>
            {(booking as any).cancellation_reason && (
              <p className="text-sm text-red-700">
                <span className="font-medium">{t("web.provider.bookings.detail.cancelledBanner.reason")}</span> {(booking as any).cancellation_reason}
              </p>
            )}
            {(booking as any).cancelled_at && (
              <p className="text-xs text-red-500 mt-1">
                Cancelled on {new Date((booking as any).cancelled_at).toLocaleString()}
              </p>
            )}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6 mb-6">
          {/* Customer Info */}
          <div className="bg-white border rounded-lg p-6">
            <h2 className="text-xl font-semibold mb-4">{t("web.provider.bookings.detail.customer.title")}</h2>
            <div className="space-y-4">
              <div>
                <p className="text-sm text-gray-600">{t("web.provider.bookings.detail.customer.name")}</p>
                <p className="font-medium flex items-center gap-2">
                  <span>{booking.customer_name || booking.customers?.full_name || t("web.provider.bookings.detail.customer.guest")}</span>
                  {(booking.customers as { identity_verified?: boolean | null } | null)
                    ?.identity_verified ? (
                    <VerifiedBadge verified />
                  ) : null}
                </p>
              </div>
              {booking.customers?.rating_average != null && Number(booking.customers?.rating_average) > 0 && (
                <div className="flex items-center gap-2">
                  <Star className="w-4 h-4 text-yellow-400 fill-yellow-400" />
                  <span className="text-sm font-semibold text-gray-800">
                    {Number(booking.customers?.rating_average).toFixed(1)}
                  </span>
                  <span className="text-sm text-gray-500">
                    ({Number(booking.customers?.review_count ?? 0)} {booking.customers?.review_count === 1 ? t("web.provider.bookings.detail.customer.review") : t("web.provider.bookings.detail.customer.reviews")})
                  </span>
                </div>
              )}
              {booking.customer_phone && (
                <div className="flex items-center gap-2">
                  <Phone className="w-4 h-4 text-gray-400" />
                  <a
                    href={`tel:${booking.customer_phone}`}
                    className="text-blue-600 hover:underline"
                  >
                    {booking.customer_phone}
                  </a>
                </div>
              )}
              {booking.customer_email && (
                <div className="flex items-center gap-2">
                  <Mail className="w-4 h-4 text-gray-400" />
                  <a
                    href={`mailto:${booking.customer_email}`}
                    className="text-blue-600 hover:underline"
                  >
                    {booking.customer_email}
                  </a>
                </div>
              )}
              {booking.customer_id && booking.client_memory ? (
                <ClientMemoryPanel
                  customerId={booking.customer_id}
                  memory={booking.client_memory}
                  onUpdated={() => loadBooking()}
                />
              ) : null}
              {booking.status === "completed" && bookingId ? (
                <RebookOfferCard bookingId={String(bookingId)} />
              ) : null}
              {(booking.status === "completed" || booking.status === "no_show") && bookingId && (
                <div className="pt-2 border-t">
                  <CustomerRatingButton
                    bookingId={String(bookingId)}
                    customerId={booking.customer_id ?? ""}
                    customerName={typeof booking.customer_name === "string" ? booking.customer_name : typeof booking.customers?.full_name === "string" ? booking.customers.full_name : t("web.provider.bookings.detail.customer.guest")}
                    bookingStatus={booking.status}
                    onRatingSubmitted={() => loadBooking()}
                  />
                </div>
              )}
            </div>
          </div>

          {/* Booking Details */}
          <div className="bg-white border rounded-lg p-6">
            <h2 className="text-xl font-semibold mb-4">{t("web.provider.bookings.detail.bookingInfo.title")}</h2>
            <div className="space-y-4">
              <div className="flex items-start gap-3">
                <Calendar className="w-5 h-5 text-gray-400 mt-0.5" />
                <div>
                  <p className="text-sm text-gray-600">{t("web.provider.bookings.detail.bookingInfo.date")}</p>
                  <p className="font-medium">
                    {formatBookingDateInTimeZone(booking.scheduled_at, booking.display_time_zone)}
                  </p>
                </div>
              </div>
              <div className="flex items-start gap-3">
                <Clock className="w-5 h-5 text-gray-400 mt-0.5" />
                <div>
                  <p className="text-sm text-gray-600">{t("web.provider.bookings.detail.bookingInfo.time")}</p>
                  <p className="font-medium">
                    {formatBookingTimeInTimeZone(booking.scheduled_at, booking.display_time_zone)}
                  </p>
                </div>
              </div>
              <div className="flex items-start gap-3">
                <MapPin className="w-5 h-5 text-gray-400 mt-0.5" />
                <div className="flex-1">
                  <p className="text-sm text-gray-600">{t("web.provider.bookings.detail.bookingInfo.location")}</p>
                  {booking.location_type === "at_salon" ? (
                    <p className="font-medium">
                      {booking.location_name || t("web.provider.bookings.detail.bookingInfo.atSalon")}
                    </p>
                  ) : booking.address ? (
                    <div className="space-y-1">
                      <p className="font-medium">
                        {booking.address.line1}
                        {booking.address.line2 && `, ${booking.address.line2}`}
                      </p>
                      {booking.address.apartment_unit && (
                        <p className="text-sm text-gray-600">{t("web.provider.bookings.detail.bookingInfo.unit", { value: booking.address.apartment_unit })}</p>
                      )}
                      {booking.address.building_name && (
                        <p className="text-sm text-gray-600">{t("web.provider.bookings.detail.bookingInfo.building", { value: booking.address.building_name })}</p>
                      )}
                      {booking.address.floor_number && (
                        <p className="text-sm text-gray-600">{t("web.provider.bookings.detail.bookingInfo.floor", { value: booking.address.floor_number })}</p>
                      )}
                      <p className="text-sm text-gray-600">
                        {booking.address.city}
                        {booking.address.state && `, ${booking.address.state}`}
                        {booking.address.postal_code && ` ${booking.address.postal_code}`}
                      </p>
                      <p className="text-sm text-gray-600">{booking.address.country}</p>
                      {booking.address.access_codes && (
                        <div className="mt-2 pt-2 border-t border-gray-200 space-y-1">
                          <p className="text-xs font-medium text-gray-700">{t("web.provider.bookings.detail.bookingInfo.accessCodes")}</p>
                          {typeof booking.address.access_codes === 'object' && (
                            <>
                              {booking.address.access_codes.gate && (
                                <p className="text-xs text-gray-600">{t("web.provider.bookings.detail.bookingInfo.gate", { value: booking.address.access_codes.gate })}</p>
                              )}
                              {booking.address.access_codes.buzzer && (
                                <p className="text-xs text-gray-600">{t("web.provider.bookings.detail.bookingInfo.buzzer", { value: booking.address.access_codes.buzzer })}</p>
                              )}
                              {booking.address.access_codes.door && (
                                <p className="text-xs text-gray-600">{t("web.provider.bookings.detail.bookingInfo.door", { value: booking.address.access_codes.door })}</p>
                              )}
                            </>
                          )}
                        </div>
                      )}
                      {booking.address.parking_instructions && (
                        <div className="mt-2 pt-2 border-t border-gray-200">
                          <p className="text-xs font-medium text-gray-700">{t("web.provider.bookings.detail.bookingInfo.parking")}</p>
                          <p className="text-xs text-gray-600">{booking.address.parking_instructions}</p>
                        </div>
                      )}
                      {booking.address.location_landmarks && (
                        <div className="mt-2 pt-2 border-t border-gray-200">
                          <p className="text-xs font-medium text-gray-700">{t("web.provider.bookings.detail.bookingInfo.landmarks")}</p>
                          <p className="text-xs text-gray-600">{booking.address.location_landmarks}</p>
                        </div>
                      )}
                      {booking.address.latitude && booking.address.longitude && (
                        <a
                          href={`https://www.mapbox.com/directions/?destination=${booking.address.longitude},${booking.address.latitude}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-xs text-blue-600 hover:underline mt-1 inline-block"
                        >
                          {t("web.provider.bookings.detail.bookingInfo.viewOnMap")}
                        </a>
                      )}
                    </div>
                  ) : (
                    <p className="font-medium">{t("web.provider.bookings.detail.bookingInfo.atCustomerLocation")}</p>
                  )}
                </div>
              </div>
              {booking.staff_name && (
                <div className="flex items-start gap-3">
                  <User className="w-5 h-5 text-gray-400 mt-0.5" />
                  <div>
                    <p className="text-sm text-gray-600">{t("web.provider.bookings.detail.bookingInfo.assignedStaff")}</p>
                    <p className="font-medium">{booking.staff_name}</p>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        {/* At-home visit: Start journey, Mark arrived, location tracker */}
        {isAtHome && (
          <div className="bg-white border rounded-lg p-6 mb-6">
            <h2 className="text-xl font-semibold mb-4">{t("web.provider.bookings.detail.atHome.title")}</h2>
            <HouseCallExcellenceNote />
            <div className="space-y-4">
              {canStartJourney && (
                <div className="space-y-3">
                  <p className="text-sm text-gray-600">
                    {t("web.provider.bookings.detail.atHome.startJourneyHint")}
                  </p>
                  <EtaPicker
                    value={journeyEtaMinutes}
                    onChange={setJourneyEtaMinutes}
                    disabled={isStartingJourney}
                  />
                  <Button
                    onClick={() => handleStartJourney(journeyEtaMinutes)}
                    disabled={isStartingJourney}
                    className="min-h-[44px] bg-primary hover:bg-primary-hover"
                  >
                    <Navigation className="w-4 h-4 me-2" />
                    {isStartingJourney
                      ? t("web.provider.bookings.detail.atHome.starting")
                      : journeyEtaMinutes == null
                        ? t("web.provider.bookings.detail.atHome.startJourneyNoEta")
                        : t("web.provider.bookings.detail.atHome.startJourneyWithEta", { minutes: journeyEtaMinutes })}
                  </Button>
                </div>
              )}
              {isEnRoute && !isArrived && (
                <div className="space-y-3">
                  {isRunningLate ? (
                    <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                      You&apos;re past the estimated arrival. Update your ETA so the client knows you&apos;re running a little late.
                    </div>
                  ) : b.estimated_arrival ? (
                    <p className="text-sm text-gray-600">
                      Estimated arrival{" "}
                      {new Date(b.estimated_arrival).toLocaleTimeString(undefined, {
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </p>
                  ) : (
                    <p className="text-sm text-gray-600">{t("web.provider.bookings.detail.atHome.enRouteAddEta")}</p>
                  )}
                  <EtaPicker
                    value={updateEtaMinutes}
                    onChange={setUpdateEtaMinutes}
                    disabled={isUpdatingEta}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => void handleUpdateEta(updateEtaMinutes)}
                    disabled={isUpdatingEta || updateEtaMinutes == null}
                    className="min-h-[44px]"
                  >
                    {isUpdatingEta ? t("web.provider.bookings.detail.atHome.updatingEta") : t("web.provider.bookings.detail.atHome.updateEta")}
                  </Button>
                </div>
              )}
              {canMarkArrived && (
                <div>
                  <Button
                    onClick={handleMarkArrived}
                    disabled={isMarkingArrived}
                    className="min-h-[44px] bg-green-600 hover:bg-green-700"
                  >
                    <MapPin className="w-4 h-4 me-2" />
                    {isMarkingArrived ? t("web.provider.bookings.detail.atHome.markingArrived") : t("web.provider.bookings.detail.atHome.markArrived")}
                  </Button>
                </div>
              )}
              {isArrived && (
                <div className="space-y-3">
                  <p
                    className={`text-sm font-medium rounded-lg border py-2 px-3 ${
                      arrivalVerified
                        ? "text-green-800 bg-green-50 border-green-200"
                        : "text-amber-900 bg-amber-50 border-amber-200"
                    }`}
                  >
                    {arrivalVerified
                      ? t("web.provider.bookings.detail.atHome.verifiedCanStart")
                      : t("web.provider.bookings.detail.atHome.arrivedVerifyHint")}
                  </p>
                  {canStartServiceInJourney && (
                    <div className="space-y-2">
                      <Button
                        type="button"
                        onClick={() => handleStatusChange("started")}
                        disabled={isUpdating}
                        className="min-h-[44px] bg-blue-600 hover:bg-blue-700"
                      >
                        {t("web.provider.bookings.detail.atHome.startService")}
                      </Button>
                      <p className="text-xs text-gray-500">
                        {t("web.provider.bookings.detail.atHome.startServiceHint")}
                      </p>
                    </div>
                  )}
                  {!arrivalVerified && (
                    <>
                      {arrivalOtpPending && (
                        <div className="rounded-lg bg-blue-50 border border-blue-200 p-4 space-y-3">
                          <p className="text-sm font-medium text-blue-900">{ARRIVAL_PIN_PROVIDER_HEADING}</p>
                          <p className="text-xs text-blue-800/90">{ARRIVAL_PIN_PROVIDER_SUBTEXT}</p>
                          <p className="text-xs text-blue-800/90">{ARRIVAL_PIN_LENGTH_HINT}</p>
                          <input
                            type="text"
                            inputMode="numeric"
                            maxLength={6}
                            value={arrivalPinInput}
                            onChange={(e) => setArrivalPinInput(e.target.value.replace(/\D/g, "").slice(0, 6))}
                            placeholder={ARRIVAL_PIN_PLACEHOLDER}
                            className="w-full max-w-[140px] border border-gray-300 rounded-lg px-3 py-2 text-lg tracking-widest"
                            aria-label={ARRIVAL_PIN_PROVIDER_HEADING}
                          />
                          <div className="flex flex-wrap gap-2">
                            <Button
                              onClick={handleVerifyArrival}
                              disabled={
                                isVerifyingArrival ||
                                ![4, 6].includes(arrivalPinInput.replace(/\D/g, "").length)
                              }
                              className="min-h-[44px]"
                            >
                              {isVerifyingArrival ? t("web.provider.bookings.detail.atHome.verifying") : t("web.provider.bookings.detail.atHome.verify")}
                            </Button>
                            <Button
                              variant="outline"
                              onClick={handleResendArrivalOtp}
                              disabled={isResendingArrivalOtp}
                              className="min-h-[44px]"
                            >
                              {isResendingArrivalOtp ? t("web.provider.bookings.detail.atHome.sending") : t("web.provider.bookings.detail.atHome.resendCodeQr")}
                            </Button>
                            <Button
                              variant="ghost"
                              onClick={handleOverrideArrivalVerification}
                              disabled={isOverridingArrival}
                              className="min-h-[44px] text-amber-800"
                            >
                              {isOverridingArrival ? t("web.provider.bookings.detail.atHome.saving") : t("web.provider.bookings.detail.atHome.customerCantVerify")}
                            </Button>
                          </div>
                        </div>
                      )}
                      {qrArrivalPending && (
                        <div className="rounded-lg bg-violet-50 border border-violet-200 p-4 space-y-3">
                          <p className="text-sm font-medium text-violet-950">{t("web.provider.bookings.detail.atHome.scanQrTitle")}</p>
                          <p className="text-xs text-violet-800">
                            {arrivalOtpPending
                              ? t("web.provider.bookings.detail.atHome.scanQrHintWithPin")
                              : t("web.provider.bookings.detail.atHome.scanQrHintNoPin")}
                          </p>
                          {!arrivalOtpPending && (
                            <Button
                              type="button"
                              variant="outline"
                              onClick={handleResendArrivalOtp}
                              disabled={isResendingArrivalOtp}
                              className="min-h-[44px] w-full border-violet-300 text-violet-900"
                            >
                              {isResendingArrivalOtp ? t("web.provider.bookings.detail.atHome.sending") : t("web.provider.bookings.detail.atHome.resendQrCode")}
                            </Button>
                          )}
                          <input
                            type="text"
                            value={qrArrivalCodeInput}
                            onChange={(e) =>
                              setQrArrivalCodeInput(
                                e.target.value.replace(/\s/g, "").toUpperCase().slice(0, 12)
                              )
                            }
                            placeholder={t("web.provider.bookings.detail.atHome.qrCodePlaceholder")}
                            autoCapitalize="characters"
                            autoCorrect="off"
                            spellCheck={false}
                            className="w-full max-w-xs border border-gray-300 rounded-lg px-3 py-2 font-mono text-base"
                            aria-label={t("web.provider.bookings.detail.atHome.qrCodeAria")}
                          />
                          <label className="block text-xs font-medium text-violet-900">{t("web.provider.bookings.detail.atHome.pasteJsonLabel")}</label>
                          <textarea
                            value={qrPasteJson}
                            onChange={(e) => setQrPasteJson(e.target.value)}
                            placeholder='{"booking_id":"…"'
                            rows={3}
                            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm font-mono"
                            aria-label={t("web.provider.bookings.detail.atHome.pasteJsonAria")}
                          />
                          <Button
                            type="button"
                            variant="outline"
                            onClick={() => setQrScanDialogOpen(true)}
                            disabled={isVerifyingQrArrival}
                            className="min-h-[44px] w-full border-violet-600 text-violet-900 mb-2"
                          >
                            {t("web.provider.bookings.detail.atHome.scanWithCamera")}
                          </Button>
                          <Button
                            type="button"
                            onClick={() => void handleVerifyQrArrival()}
                            disabled={
                              isVerifyingQrArrival ||
                              (qrPasteJson.trim().length === 0 &&
                                qrArrivalCodeInput.replace(/\s/g, "").length < 8)
                            }
                            className="min-h-[44px] bg-violet-700 hover:bg-violet-800"
                          >
                            {isVerifyingQrArrival ? t("web.provider.bookings.detail.atHome.verifying") : t("web.provider.bookings.detail.atHome.verifyQr")}
                          </Button>
                        </div>
                      )}
                      {backupArrivalQr && (
                        <div className="rounded-lg border border-dashed border-gray-300 p-3 bg-gray-50/80">
                          <p className="text-xs text-gray-600 mb-2">
                            {t("web.provider.bookings.detail.atHome.backupQrHint")}
                          </p>
                          <QRCodeDisplay
                            qrData={backupArrivalQr}
                            onRefresh={() => loadBooking()}
                            title={t("web.provider.bookings.detail.atHome.backupQrTitle")}
                            description={t("web.provider.bookings.detail.atHome.backupQrDescription")}
                          />
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
              {canEditAppointments && isEnRoute && (
                <ProviderLocationTracker
                  bookingId={bookingId}
                  destination={
                    booking?.address?.latitude != null && booking?.address?.longitude != null
                      ? {
                          latitude: booking.address.latitude,
                          longitude: booking.address.longitude,
                        }
                      : undefined
                  }
                  autoStart={true}
                />
              )}
            </div>
          </div>
        )}

        {/* Services */}
        <div className="bg-white border rounded-lg p-6 mb-6">
          <h2 className="text-xl font-semibold mb-4">{t("web.provider.bookings.detail.services.title")}</h2>
          <div className="space-y-3">
            {(Array.isArray(booking.services) ? booking.services : []).map((service, index) => (
              <div
                key={index}
                className="flex justify-between items-center py-3 border-b last:border-0"
              >
                <div>
                  <p className="font-medium">{service.offering_name || t("web.provider.bookings.detail.services.fallback")}</p>
                  {(service.duration_minutes != null || service.scheduled_start_at) && (
                    <p className="text-sm text-gray-600">
                      {[
                        service.scheduled_start_at
                          ? formatBookingTimeInTimeZone(service.scheduled_start_at, booking.display_time_zone)
                          : null,
                        service.duration_minutes != null
                          ? t("web.provider.bookings.detail.services.durationMins", { minutes: service.duration_minutes })
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </p>
                  )}
                </div>
                {service.price != null && (
                  <p className="font-medium">
                    {formatMoney(Number(service.price))}
                  </p>
                )}
              </div>
            ))}
            {(!booking.services || booking.services.length === 0) && (
              <p className="text-sm text-gray-500">{t("web.provider.bookings.detail.services.empty")}</p>
            )}
          </div>
          {(booking as ProviderBookingDetail & { custom_offer?: { notes?: string | null; request?: { description?: string | null } | null } | null }).custom_offer &&
           ((booking as any).custom_offer?.request?.description || (booking as any).custom_offer?.notes || customOfferPreferredLabel) ? (
            <div className="mt-4 rounded-lg border border-violet-200 bg-violet-50 p-4">
              <p className="text-xs font-bold text-violet-700 uppercase tracking-wider mb-2 flex items-center gap-1">
                ✦ Custom Order
              </p>
              {(booking as any).custom_offer?.request?.description ? (
                <div className="mb-2">
                  <p className="text-xs font-semibold text-violet-600 uppercase tracking-wide mb-1">{t("web.provider.bookings.detail.services.clientRequest")}</p>
                  <p className="text-sm text-violet-900 leading-relaxed">{(booking as any).custom_offer.request.description}</p>
                </div>
              ) : null}
              {customOfferPreferredLabel ? (
                <p className="text-sm text-violet-800 mb-2">{customOfferPreferredLabel}</p>
              ) : null}
              {(booking as any).custom_offer?.notes ? (
                <div>
                  <p className="text-xs font-semibold text-violet-600 uppercase tracking-wide mb-1">{t("web.provider.bookings.detail.services.yourNotes")}</p>
                  <p className="text-sm text-violet-900 leading-relaxed">{(booking as any).custom_offer.notes}</p>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        {/* Products */}
        {collectBookingProductLines(booking).length > 0 && (
          <div
            id={`booking-product-orders-${bookingId}`}
            className="bg-white border rounded-lg p-6 mb-6"
          >
            <h2 className="text-xl font-semibold mb-4">{t("web.provider.bookings.detail.products.title")}</h2>
            <div className="mb-4">
              <BookingDetailProductOrders bookingId={bookingId} hasLineItems />
            </div>
            <div className="space-y-3">
              {collectBookingProductLines(booking).map((line) => (
                <div
                  key={line.id}
                  className="flex justify-between items-center py-3 border-b last:border-0"
                >
                  <div>
                    <p className="font-medium">{line.name === "Product" ? t("web.provider.bookings.detail.products.fallback") : bookingProductLineLabel(line)}</p>
                    <p className="text-sm text-gray-600">{t("web.provider.bookings.detail.products.quantity", { count: line.quantity })}</p>
                  </div>
                  <p className="font-medium">
                    {formatMoney(Number(line.totalPrice) || 0)}
                  </p>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Special Requests & House Call Instructions */}
        {(booking.special_requests || booking.house_call_instructions) && (
          <div className="bg-white border rounded-lg p-6 mb-6">
            <h2 className="text-xl font-semibold mb-4">{t("web.provider.bookings.detail.specialInstructions.title")}</h2>
            <div className="space-y-4">
              {booking.special_requests && (
                <div>
                  <p className="text-sm font-medium text-gray-700 mb-1">{t("web.provider.bookings.detail.specialInstructions.generalRequests")}</p>
                  <p className="text-sm text-gray-600 whitespace-pre-wrap">{booking.special_requests}</p>
                </div>
              )}
              {booking.house_call_instructions && (
                <div className="pt-3 border-t border-gray-200">
                  <p className="text-sm font-medium text-gray-700 mb-1">{t("web.provider.bookings.detail.specialInstructions.houseCallInstructions")}</p>
                  <p className="text-sm text-gray-600 whitespace-pre-wrap">{booking.house_call_instructions}</p>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Provider form responses (intake/consent/waiver filled at checkout) */}
        {booking.provider_form_responses && Object.keys(booking.provider_form_responses).length > 0 && (
          <div className="bg-white border border-gray-200 rounded-xl shadow-sm p-6 mb-6">
            <h2 className="text-xl font-semibold mb-4">{t("web.provider.bookings.detail.forms.title")}</h2>
            <div className="space-y-4">
              {Object.entries(booking.provider_form_responses).map(([formId, fields]) => {
                const formMeta = providerForms.find((f) => f.id === formId);
                const formTitle = formMeta?.title ?? t("web.provider.bookings.detail.forms.formFallback", { id: formId.slice(0, 8) });
                const formType = formMeta?.form_type ?? "";
                const isConsentOrWaiver = formType === "consent" || formType === "waiver";
                const consentUrl = typeof fields === "object" && fields !== null && (fields as Record<string, unknown>)._consent_document_url as string | undefined;
                const getFieldName = (fieldId: string) => formMeta?.fields?.find((f) => f.id === fieldId)?.name ?? fieldId.slice(0, 8);
                const visibleEntries = typeof fields === "object" && fields !== null
                  ? Object.entries(fields).filter(([k]) => k !== "_consent_document_url")
                  : [];
                return (
                  <div key={formId} className="rounded-xl border border-gray-200 bg-gray-50/50 p-4">
                    <p className="text-sm font-semibold text-gray-800 mb-2">{formTitle}</p>
                    <dl className="space-y-2">
                      {visibleEntries.map(([fieldKey, value]) => (
                        <div key={fieldKey} className="flex justify-between gap-2 text-sm">
                          <dt className="text-gray-600">{getFieldName(fieldKey)}</dt>
                          <dd className="text-gray-900 font-medium text-end break-all">
                            {value === null || value === undefined ? "—" : String(value)}
                          </dd>
                        </div>
                      ))}
                    </dl>
                    {isConsentOrWaiver && (
                      <div className="mt-3 flex flex-wrap items-center gap-2">
                        {consentUrl && (
                          <a
                            href={consentUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-sm font-medium text-primary hover:underline"
                          >
                            {t("web.provider.bookings.detail.forms.viewConsent")}
                          </a>
                        )}
                        <label className="inline-flex items-center gap-1 text-sm font-medium text-gray-600 cursor-pointer hover:text-gray-900">
                          <input
                            type="file"
                            accept=".pdf,image/jpeg,image/png,image/webp,image/gif"
                            className="sr-only"
                            disabled={!!uploadingConsentFormId}
                            onChange={async (e) => {
                              const f = e.target.files?.[0];
                              if (!f || !bookingId) return;
                              setUploadingConsentFormId(formId);
                              try {
                                const body = new FormData();
                                body.set("form_id", formId);
                                body.set("file", f);
                                await fetcher.post(`/api/provider/bookings/${bookingId}/consent-document`, body);
                                toast.success(t("web.provider.bookings.detail.toast.documentUploaded"));
                                await loadBooking();
                              } catch (err) {
                                toast.error(err instanceof Error ? err.message : t("web.provider.bookings.detail.toast.uploadFailed"));
                              } finally {
                                setUploadingConsentFormId(null);
                                e.target.value = "";
                              }
                            }}
                          />
                          {consentUrl ? t("web.provider.bookings.detail.forms.replaceDocument") : t("web.provider.bookings.detail.forms.uploadConsent")}
                        </label>
                        {uploadingConsentFormId === formId && <span className="text-xs text-gray-500">{t("web.provider.bookings.detail.forms.uploading")}</span>}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Additional details (platform booking custom fields) */}
        {booking.custom_field_values && Object.keys(booking.custom_field_values).length > 0 && (
          <div className="bg-white border border-gray-200 rounded-xl shadow-sm p-6 mb-6">
            <h2 className="text-xl font-semibold mb-4">{t("web.provider.bookings.detail.additionalDetails.title")}</h2>
            <dl className="space-y-2">
              {Object.entries(booking.custom_field_values).map(([name, value]) => (
                <div key={name} className="flex justify-between gap-2 text-sm">
                  <dt className="text-gray-600">{name}</dt>
                  <dd className="text-gray-900 font-medium text-end break-all">
                    {value === null || value === undefined ? "—" : String(value)}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        )}

        {/* Resource Assignments */}
        {bookingId && (
          <div className="bg-white border border-gray-200 rounded-xl shadow-sm p-6 mb-6">
            <ResourceAssignmentPanel
              bookingId={bookingId}
              bookingStatus={booking.status}
              bookingDate={booking.scheduled_at ? new Date(booking.scheduled_at) : new Date()}
              bookingTime={booking.scheduled_at ? new Date(booking.scheduled_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : ""}
              locationType={booking.location_type}
              onUpdate={loadBooking}
            />
          </div>
        )}

        {/* Payment Summary */}
        <div className="bg-white border border-gray-200 rounded-xl shadow-sm p-6 mb-6">
          <h2 className="text-xl font-semibold mb-4">{t("web.provider.bookings.detail.paymentSummary.title")}</h2>
          <OnPlatformPaymentNote
            bookingId={bookingId}
            show={outstanding > 0 && booking.status !== "cancelled"}
          />
          {booking.booking_statement_v1 !== false && booking.statement?.totals ? (
            <BookingStatementPanel statement={booking.statement} audience="provider" />
          ) : (
          <div className="space-y-2">
            {collectBookingAddonLines(booking).map((line) => (
              <div key={line.id} className="flex justify-between">
                <span className="text-gray-600">{bookingAddonLineLabel(line)}</span>
                <span className="font-medium">
                  {formatMoney(Number(line.totalPrice) || 0)}
                </span>
              </div>
            ))}
            {collectBookingProductLines(booking).map((line) => (
              <div key={line.id} className="flex justify-between">
                <span className="text-gray-600">{bookingProductLineLabel(line)}</span>
                <span className="font-medium">
                  {formatMoney(Number(line.totalPrice) || 0)}
                </span>
              </div>
            ))}
            <div className="flex justify-between">
              <span className="text-gray-600">{t("web.provider.bookings.detail.paymentSummary.subtotal")}</span>
              <span className="font-medium">
                {formatMoney(Number(booking.subtotal) || 0)}
              </span>
            </div>
            {Number((booking as any).discount_amount ?? 0) > 0 && (
              <div className="flex justify-between">
                <span className="text-gray-600">{t("web.provider.bookings.detail.paymentSummary.discount")}</span>
                <span className="font-medium text-green-600">
                  −{formatMoney(Number((booking as any).discount_amount))}
                </span>
              </div>
            )}
            {Number((booking as any).promotion_discount_amount ?? 0) > 0 && (
              <div className="flex justify-between">
                <span className="text-gray-600">{t("web.provider.bookings.detail.paymentSummary.promotion")}</span>
                <span className="font-medium text-green-600">
                  −{formatMoney(Number((booking as any).promotion_discount_amount))}
                </span>
              </div>
            )}
            {Number((booking as any).membership_discount_amount ?? 0) > 0 && (
              <div className="flex justify-between">
                <span className="text-gray-600">{t("web.provider.bookings.detail.paymentSummary.membership")}</span>
                <span className="font-medium text-green-600">
                  −{formatMoney(Number((booking as any).membership_discount_amount))}
                </span>
              </div>
            )}
            {Number((booking as any).loyalty_discount_amount ?? 0) > 0 && (
              <div className="flex justify-between">
                <span className="text-gray-600">{t("web.provider.bookings.detail.paymentSummary.loyalty")}</span>
                <span className="font-medium text-green-600">
                  −{formatMoney(Number((booking as any).loyalty_discount_amount))}
                </span>
              </div>
            )}
            {booking.travel_fee != null && booking.travel_fee > 0 && (
              <div className="flex justify-between">
                <span className="text-gray-600">{t("web.provider.bookings.detail.paymentSummary.travelFee")}</span>
                <span className="font-medium">
                  {formatMoney(Number(booking.travel_fee))}
                </span>
              </div>
            )}
            {Number((booking as { travel_fee_quoted?: number | null }).travel_fee_quoted ?? 0) > 0 &&
            Number((booking as { travel_fee_quoted?: number | null }).travel_fee_quoted) !== Number(booking.travel_fee ?? 0) ? (
              <div className="flex justify-between">
                <span className="text-gray-600">{t("web.provider.bookings.detail.paymentDetails.travelQuoted")}</span>
                <span className="font-medium">
                  {formatMoney(Number((booking as { travel_fee_quoted?: number | null }).travel_fee_quoted))}
                </span>
              </div>
            ) : null}
            {(booking as { service_area_override?: boolean | null }).service_area_override ? (
              <div className="flex justify-between gap-3">
                <span className="text-gray-600">{t("web.provider.bookings.detail.paymentDetails.serviceAreaOverride")}</span>
                <span className="font-medium text-end">
                  {(booking as { service_area_override_reason?: string | null }).service_area_override_reason ||
                    t("web.provider.bookings.detail.paymentDetails.serviceAreaOverrideYes")}
                </span>
              </div>
            ) : null}
            {booking.service_fee_amount != null && booking.service_fee_amount > 0 && (
              <div className="flex justify-between">
                <span className="text-gray-600">{t("web.provider.bookings.detail.paymentSummary.platformFee")}</span>
                <span className="font-medium">
                  {formatMoney(Number(booking.service_fee_amount))}
                </span>
              </div>
            )}
            {booking.tax_amount != null && booking.tax_amount > 0 && (
              <div className="flex justify-between">
                <span className="text-gray-600">
                  {booking.tax_rate != null && booking.tax_rate > 0
                    ? t("web.provider.bookings.detail.paymentSummary.vat", {
                        rate: normalizeTaxRatePercent(booking.tax_rate).toFixed(1),
                      })
                    : t("web.provider.bookings.detail.paymentSummary.tax")}
                </span>
                <span className="font-medium text-blue-600">
                  {formatMoney(Number(booking.tax_amount))}
                </span>
              </div>
            )}
            {booking.tip_amount != null && booking.tip_amount > 0 && (
              <div className="flex justify-between">
                <span className="text-gray-600">{t("web.provider.bookings.detail.paymentSummary.tip")}</span>
                <span className="font-medium">
                  {formatMoney(Number(booking.tip_amount))}
                </span>
              </div>
            )}
            <div className="border-t pt-2 mt-2">
              <div className="flex justify-between">
                <span className="font-semibold">{t("web.provider.bookings.detail.paymentSummary.total")}</span>
                <span className="font-semibold text-lg">
                  {formatMoney(Number(booking.total_amount || 0))}
                </span>
              </div>
            </div>
            {totalPaid > 0 ? (
              <div className="flex justify-between text-sm mt-2">
                <span className="text-gray-600">{t("web.provider.bookings.detail.paymentActions.paid")}</span>
                <span className="font-medium text-green-600">{formatMoney(totalPaid)}</span>
              </div>
            ) : null}
            {outstanding > 0 ? (
              <div className="flex justify-between text-sm mt-1">
                <span className="text-gray-700 font-medium">{t("web.provider.bookings.detail.paymentDetails.outstanding")}</span>
                <span className="font-bold text-amber-600">{formatMoney(outstanding)}</span>
              </div>
            ) : null}
            {booking.tax_amount != null && booking.tax_amount > 0 && (
              <div className="mt-2 pt-2 border-t">
                <p className="text-xs text-gray-500">
                  {booking.tax_rate != null && booking.tax_rate > 0
                    ? t("web.provider.bookings.detail.paymentSummary.vatAmount", {
                        rate: normalizeTaxRatePercent(booking.tax_rate).toFixed(1),
                      })
                    : t("web.provider.bookings.detail.paymentSummary.taxAmount")}
                  {formatMoney(Number(booking.tax_amount))}.
                  {booking.tax_rate != null && isStandardVatRatePercent(booking.tax_rate)
                    ? t("web.provider.bookings.detail.paymentSummary.sarsRemit")
                    : ""}
                </p>
              </div>
            )}
            <div className="flex justify-between text-sm text-gray-600 mt-2">
              <span>{t("web.provider.bookings.detail.paymentSummary.paymentStatus")}</span>
              <StatusPill tone={paymentDisplay.tone} className="px-2 py-0.5">
                {paymentDisplay.label}
              </StatusPill>
            </div>
          </div>
          )}
        </div>

        {/* Additional Charges */}
        <div id="additional-charges" className="bg-white border rounded-lg p-6 mb-6">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-xl font-semibold">{t("web.provider.bookings.detail.charges.title")}</h2>
            <Button variant="outline" onClick={loadAdditionalCharges}>
              {t("common.refresh")}
            </Button>
          </div>

          {settlementPlan && (
            <div className="mb-4 p-3 bg-blue-50 border border-blue-200 rounded-lg text-sm text-blue-800">
              <span className="font-medium">{t("web.provider.bookings.detail.charges.recommended")}</span>
              {settlementPlan.recommendedAction === "charge_card_on_file"
                ? t("web.provider.bookings.detail.charges.chargeCardOnFile")
                : settlementPlan.recommendedAction === "customer_pay"
                ? t("web.provider.bookings.detail.charges.customerPay")
                : t("web.provider.bookings.detail.charges.collectInPerson")}
            </div>
          )}

          {additionalCharges.length === 0 ? (
            <p className="text-sm text-gray-600">{t("web.provider.bookings.detail.charges.empty")}</p>
          ) : (
            <div className="space-y-3">
              {additionalCharges.map((c) => (
                <div
                  key={c.id}
                  id={`additional-charge-${c.id}`}
                  className={`p-4 border rounded-lg scroll-mt-24 transition-shadow ${
                    c.status === 'paid'
                      ? 'bg-green-50 border-green-200'
                      : c.status === 'pending' || c.status === 'approved'
                      ? 'bg-yellow-50 border-yellow-200'
                      : 'bg-gray-50 border-gray-200'
                  }${highlightedChargeId === c.id ? ' ring-2 ring-amber-400' : ''}`}
                >
                  <div className="flex flex-wrap justify-between items-start gap-2 mb-2">
                    <div className="flex-1 min-w-0">
                      <p className="font-medium">{c.description}</p>
                      <p className="text-sm text-gray-600 mt-1">
                        {formatMoney(Number(c.amount))}
                      </p>
                      <p className="text-xs text-gray-500 mt-1">
                        Requested: {c.requested_at ? new Date(c.requested_at).toLocaleString() : "N/A"}
                      </p>
                      {c.paid_at && (
                        <p className="text-xs text-green-600 mt-1">
                          Paid: {new Date(c.paid_at).toLocaleString()}
                        </p>
                      )}
                    </div>
                    <span
                      className={`px-2 py-1 rounded text-xs font-medium ${
                        c.status === 'paid'
                          ? 'bg-green-100 text-green-800'
                          : c.status === 'pending' || c.status === 'approved'
                          ? 'bg-yellow-100 text-yellow-800'
                          : c.status === 'rejected'
                          ? 'bg-red-100 text-red-800'
                          : 'bg-gray-100 text-gray-800'
                      }`}
                    >
                      {c.status === "approved"
                        ? t("web.provider.bookings.detail.charges.approvedAwaiting")
                        : c.status === "paid"
                          ? t("web.provider.bookings.detail.charges.paidStatus")
                          : c.status === "pending"
                            ? t("web.provider.bookings.detail.charges.pendingStatus")
                            : c.status === "rejected"
                              ? t("web.provider.bookings.detail.charges.declinedStatus")
                              : c.status === "refunded"
                                ? t("web.provider.bookings.detail.charges.refundedStatus")
                                : c.status === "partially_refunded"
                                  ? t("web.provider.bookings.detail.charges.partiallyRefundedStatus")
                                  : t("web.provider.bookings.detail.charges.extraChargeStatus")}
                    </span>
                  </div>
                  {(c.status === 'pending' || c.status === 'approved') && (
                    <div className="mt-3 pt-3 border-t border-gray-200">
                      <p className="text-xs text-gray-600 mb-2">
                        {t("web.provider.bookings.detail.charges.reminderHint")}
                      </p>
                      <div className="flex gap-2 flex-wrap">
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => handleSendChargeToClient(c.id)}
                          disabled={sendingChargeNotify === c.id}
                        >
                          {sendingChargeNotify === c.id ? t("web.provider.bookings.detail.charges.sending") : t("web.provider.bookings.detail.charges.sendToClient")}
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setChargeMarkPaidId(c.id);
                            setChargeMarkPaidMethod("card");
                          }}
                          disabled={markingChargePaid}
                        >
                          {t("web.provider.bookings.detail.charges.markPaidWalkIn")}
                        </Button>
                        {paycloudEnabled && (
                          <PaycloudCollectButton
                            amount={Number(c.amount_due ?? c.amount ?? 0)}
                            currency={bookingCurrency}
                            context="additional_charge"
                            onClick={() =>
                              openPaycloudAdditionalCharge(c.id, Number(c.amount_due ?? c.amount ?? 0))
                            }
                          />
                        )}
                      </div>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {["confirmed", "in_progress", "completed"].includes(booking.status) && (
            <div className="mt-6 border-t pt-4">
              <h3 className="font-semibold mb-2">{t("web.provider.bookings.detail.charges.sendCharge")}</h3>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <Input
                  placeholder={t("web.provider.bookings.detail.charges.descriptionPlaceholder")}
                  value={chargeDescription}
                  onChange={(e) => setChargeDescription(e.target.value)}
                  className="md:col-span-2"
                />
                <Input
                  placeholder={t("web.provider.bookings.detail.charges.amountPlaceholder")}
                  inputMode="decimal"
                  value={chargeAmount}
                  onChange={(e) => setChargeAmount(e.target.value)}
                />
              </div>
              <Button
                className="mt-3"
                onClick={handleRequestAdditionalCharge}
                disabled={isRequestingCharge}
              >
                {isRequestingCharge ? t("web.provider.bookings.detail.charges.sending") : t("web.provider.bookings.detail.charges.sendCharge")}
              </Button>
            </div>
          )}
        </div>

        {/* Payment Summary */}
        {(booking.status !== "pending" ||
          Boolean((booking as { deposit_due_at?: string | null }).deposit_due_at)) && (
          <div className="rounded-lg border p-4 space-y-2">
            <h3 className="text-sm font-semibold text-gray-900">{t("web.provider.bookings.detail.paymentDetails.title")}</h3>
            <div className="flex justify-between text-sm">
              <span className="text-gray-600">{t("web.provider.bookings.detail.paymentSummary.total")}</span>
              <span className="font-medium">{formatMoney(totalAmount)}</span>
            </div>
            {Number((booking as any).discount_amount ?? 0) > 0 && (
              <div className="flex justify-between text-sm">
                <span className="text-gray-600">
                  {(booking as any).discount_code
                    ? t("web.provider.bookings.detail.paymentDetails.discountWithCode", { code: (booking as any).discount_code })
                    : t("web.provider.bookings.detail.paymentSummary.discount")}
                </span>
                <span className="font-medium text-green-600">−{formatMoney(Number((booking as any).discount_amount))}</span>
              </div>
            )}
            {Number((booking as any).promotion_discount_amount ?? 0) > 0 && (
              <div className="flex justify-between text-sm">
                <span className="text-gray-600">{t("web.provider.bookings.detail.paymentSummary.promotion")}</span>
                <span className="font-medium text-green-600">
                  −{formatMoney(Number((booking as any).promotion_discount_amount))}
                </span>
              </div>
            )}
            {Number((booking as any).membership_discount_amount ?? 0) > 0 && (
              <div className="flex justify-between text-sm">
                <span className="text-gray-600">{t("web.provider.bookings.detail.paymentSummary.membership")}</span>
                <span className="font-medium text-green-600">
                  −{formatMoney(Number((booking as any).membership_discount_amount))}
                </span>
              </div>
            )}
            {Number((booking as any).loyalty_discount_amount ?? 0) > 0 && (
              <div className="flex justify-between text-sm">
                <span className="text-gray-600">{t("web.provider.bookings.detail.paymentSummary.loyalty")}</span>
                <span className="font-medium text-green-600">
                  −{formatMoney(Number((booking as any).loyalty_discount_amount))}
                </span>
              </div>
            )}
            {Number((booking as any).travel_fee ?? (booking as any).travel_fee_amount ?? 0) > 0 && (
              <div className="flex justify-between text-sm">
                <span className="text-gray-600">{t("web.provider.bookings.detail.paymentDetails.travelFee")}</span>
                <span className="font-medium">{formatMoney(Number((booking as any).travel_fee ?? (booking as any).travel_fee_amount ?? 0))}</span>
              </div>
            )}
            {(booking as any).deposit_required && (booking as any).payment_option === "deposit" && (
              <div className="flex justify-between text-sm">
                <span className="text-gray-600">{t("web.provider.bookings.detail.paymentDetails.depositRequired")}</span>
                <span className="font-medium">{formatMoney(Number((booking as any).deposit_amount ?? 0))}</span>
              </div>
            )}
            {walletAmountApplied > 0 && (
              <div className="flex justify-between text-sm">
                <span className="text-gray-600">{t("web.provider.bookings.detail.paymentDetails.walletApplied")}</span>
                <span className="font-medium text-gray-900">{formatMoney(walletAmountApplied)}</span>
              </div>
            )}
            {giftCardAmountApplied > 0 && (
              <div className="flex justify-between text-sm">
                <span className="text-gray-600">{t("web.provider.bookings.detail.paymentDetails.giftCardApplied")}</span>
                <span className="font-medium text-gray-900">{formatMoney(giftCardAmountApplied)}</span>
              </div>
            )}
            {totalPaid > 0 && (
              <div className="flex justify-between text-sm">
                <span className="text-gray-600">{t("web.provider.bookings.detail.paymentDetails.paymentsRecorded")}</span>
                <span className="font-medium text-green-600">{formatMoney(totalPaid)}</span>
              </div>
            )}
            {totalRefunded > 0 && (
              <div className="flex justify-between text-sm">
                <span className="text-gray-600">{t("web.provider.bookings.detail.paymentDetails.refunded")}</span>
                <span className="font-medium text-red-600">−{formatMoney(totalRefunded)}</span>
              </div>
            )}
            {outstanding > 0 && (
              <div className="flex justify-between text-sm border-t pt-2">
                <span className="text-gray-700 font-medium">{t("web.provider.bookings.detail.paymentDetails.outstanding")}</span>
                <span className="font-bold text-amber-600">{formatMoney(outstanding)}</span>
              </div>
            )}
          </div>
        )}

        {/* Guided status flow */}
        <div className="rounded-lg border bg-white p-4">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
            <div className="min-w-0">
              <p className="text-xs font-semibold uppercase tracking-wide text-gray-500">
                {t("web.provider.bookings.detail.statusFlow.nextStep")}
              </p>
              <h3 className="mt-1 text-lg font-semibold text-gray-900">
                {actionModel.stepTitle}
              </h3>
              <p className="mt-1 text-sm text-gray-600">
                {actionModel.stepDescription}
              </p>
            </div>
            <div className="flex flex-col gap-2 sm:flex-row sm:shrink-0">
              {permittedPrimaryAction && (
                <Button
                  onClick={() => runBookingAction(permittedPrimaryAction)}
                  disabled={isUpdating || isStartingJourney || isMarkingArrived}
                  className="min-h-[44px] shrink-0 bg-blue-600 hover:bg-blue-700"
                >
                  <CheckCircle2 className="w-4 h-4 me-2" />
                  {permittedPrimaryAction.label}
                </Button>
              )}
              {permittedPrimaryAction?.id === "complete_service" && primaryProductBlocker ? (
                <Button
                  type="button"
                  variant="outline"
                  disabled={isUpdating || handoverBusy}
                  className="min-h-[44px] shrink-0"
                  onClick={() => {
                    const action = completionHandoverPrimaryAction(primaryProductBlocker);
                    if (action) void handleDetailHandoverAction(primaryProductBlocker, action);
                  }}
                >
                  {(() => {
                    const action = completionHandoverPrimaryAction(primaryProductBlocker);
                    const p = "web.provider.bookings.detail.completion";
                    if (action === "mark_collected") return t(`${p}.markCollected`);
                    if (action === "manage_delivery") return t(`${p}.manageDelivery`);
                    if (action === "set_pickup") return t(`${p}.setPickup`);
                    if (action === "prepare_order") return t(`${p}.prepareOrder`);
                    return t(`${p}.handoverIntro`);
                  })()}
                </Button>
              ) : null}
            </div>
          </div>

          <div className="mt-4 flex flex-wrap gap-2">
            {actionModel.happyPath.map((label, idx) => (
              <span
                key={label}
                className={`rounded-full px-3 py-1 text-xs font-medium ${
                  idx <= actionModel.activeStepIndex
                    ? "bg-blue-100 text-blue-800"
                    : "bg-gray-100 text-gray-500"
                }`}
              >
                {idx + 1}. {label}
              </span>
            ))}
          </div>

          {actionModel.disabledReasons.length > 0 && (
            <div className="mt-4 rounded-md bg-amber-50 p-3 text-sm text-amber-800">
              {actionModel.disabledReasons[0]}
            </div>
          )}

          <div className="mt-4 flex flex-col gap-3 sm:flex-row">
            {actionModel.actions
              .filter(
                (action) =>
                  actionAllowedByPermission(action) &&
                  action.id !== permittedPrimaryAction?.id &&
                  action.id !== "cancel" &&
                  action.id !== "mark_no_show",
              )
              .map((action) => (
                <Button
                  key={action.id}
                  type="button"
                  variant="outline"
                  onClick={() => runBookingAction(action)}
                  disabled={isUpdating || isStartingJourney || isMarkingArrived}
                  className="flex-1 min-h-[44px]"
                >
                  {action.label}
                </Button>
              ))}
          </div>
        </div>

        {pendingCashRefunds.length > 0 && (
          <div className="rounded-lg border border-amber-300 bg-amber-50 p-4 space-y-2">
            <p className="text-sm font-semibold text-amber-900">
              {t("web.provider.bookings.detail.refund.pendingCashTitle", {
                amount: formatMoney(pendingCashTotal),
              })}
            </p>
            <p className="text-sm text-amber-900">
              {t("web.provider.bookings.detail.refund.pendingCashBody")}
            </p>
          </div>
        )}

        {awaitingMachineRefunds.length > 0 && (
          <div className="rounded-lg border border-amber-300 bg-amber-50 p-4 space-y-2">
            <p className="text-sm font-semibold text-amber-900">
              {t("web.provider.bookings.detail.refund.awaitingYocoTitle", {
                amount: formatMoney(awaitingMachineTotal),
              })}
            </p>
            <p className="text-sm text-amber-900">{t("web.provider.bookings.detail.refund.awaitingYocoBody")}</p>
            {canProcessPayments && (
              <Button
                type="button"
                size="sm"
                className="min-h-[40px] bg-amber-600 hover:bg-amber-700 text-white"
                onClick={() => {
                  setRefundAmount((Number(awaitingMachineRefunds[0].amount) || 0).toFixed(2));
                  setRefundReason(
                    (b as { cancellation_reason?: string | null }).cancellation_reason ||
                      t("web.provider.bookings.detail.toast.noReasonProvided"),
                  );
                  setRefundMethod("original");
                  setYocoRefundPendingRecord(true);
                  setShowRefund(true);
                }}
              >
                {t("web.provider.bookings.detail.refund.yocoRecordCta")}
              </Button>
            )}
          </div>
        )}

        {/* Payment Actions */}
        <div id="provider-booking-collect" className="flex flex-col sm:flex-row gap-3">
          {canMarkPaid && (
            <Button
              onClick={() => setShowMarkPaid(true)}
              disabled={isUpdating}
              variant={markPaidPrimary ? "default" : "outline"}
              className={
                markPaidPrimary
                  ? "flex-1 bg-emerald-600 hover:bg-emerald-700 min-h-[44px]"
                  : "flex-1 min-h-[44px]"
              }
            >
              <DollarSign className="w-4 h-4 me-2" />
              {t("web.provider.bookings.detail.paymentActions.markAsPaid")}
            </Button>
          )}
          {showYocoPayButton && (
            <Button
              type="button"
              variant="outline"
              onClick={() => void openYocoCheckout()}
              disabled={isUpdating || preparingYocoSale}
              className="flex-1 min-h-[44px] border-violet-300 text-violet-900 hover:bg-violet-50"
            >
              <CreditCard className="w-4 h-4 me-2" />
              {preparingYocoSale ? t("web.provider.bookings.detail.paymentActions.preparing") : t("web.provider.bookings.detail.paymentActions.payWithYoco")}
            </Button>
          )}
          {showPaycloudPayButton && (
            <PaycloudCollectButton
              amount={outstanding}
              currency={bookingCurrency}
              context={paycloudCollectContext}
              onClick={openPaycloudCheckout}
              className="flex-1 min-h-[44px] border-slate-300 text-slate-900 hover:bg-slate-50"
              variant="outline"
              size="default"
            />
          )}
          {showPaystackTerminalButton && (
            <Button
              type="button"
              variant="outline"
              onClick={() => void openPaystackTerminalCollection()}
              disabled={isUpdating || preparingPaystackTerminal}
              className="flex-1 min-h-[44px] border-emerald-300 text-emerald-900 hover:bg-emerald-50"
            >
              <Link2 className="w-4 h-4 me-2" />
              {preparingPaystackTerminal ? t("web.provider.bookings.detail.paymentActions.preparing") : t("web.provider.bookings.detail.paymentActions.showPaystackTerminal")}
            </Button>
          )}
          {canSendPaymentLink && (
            <Button
              variant="outline"
              onClick={() => {
                if (booking.customer_email) setSendPaymentLinkMethod("email");
                else if (booking.customer_phone) setSendPaymentLinkMethod("sms");
                setShowSendPaymentLink(true);
              }}
              disabled={isUpdating || sendingPaymentLink}
              className="flex-1 min-h-[44px] border-primary text-primary hover:bg-primary/10"
            >
              <Link2 className="w-4 h-4 me-2" />
              {sendingPaymentLink ? t("web.provider.bookings.detail.paymentActions.sendingLink") : t("web.provider.bookings.detail.paymentActions.sendPaymentLink")}
            </Button>
          )}
          {canRefund && (
            <Button
              variant="outline"
              onClick={() => {
                setRefundAmount("");
                setRefundReason("");
                setRefundCaps(null);
                setYocoRefundPendingRecord(false);
                setShowRefund(true);
              }}
              disabled={isUpdating}
              className="flex-1 min-h-[44px]"
            >
              {t("web.provider.bookings.detail.paymentActions.issueRefund")}
            </Button>
          )}
        </div>

        {/* Secondary Actions */}
        <div className="flex flex-col sm:flex-row gap-3">
          {(isActive || isStarted) && (
            <>
              {canEditAppointments && (
                <Button
                  variant="outline"
                  onClick={() => {
                    if (booking.scheduled_at) {
                      const dt = new Date(booking.scheduled_at);
                      const tz = resolveBookingDisplayTimeZone(booking.display_time_zone);
                      setRescheduleDate(formatInTimeZone(dt, tz, "yyyy-MM-dd"));
                      setRescheduleTime(formatInTimeZone(dt, tz, "HH:mm"));
                    }
                    setShowReschedule(true);
                  }}
                  disabled={isUpdating}
                  className="flex-1 min-h-[44px]"
                >
                  <Calendar className="w-4 h-4 me-2" />
                  {t("web.provider.bookings.detail.secondaryActions.reschedule")}
                </Button>
              )}
              {canCancelAppointments && (
                <Button
                  variant="outline"
                  onClick={() => handleStatusChange("no_show")}
                  disabled={isUpdating}
                  className="flex-1 min-h-[44px] text-amber-700 border-amber-300 hover:bg-amber-50"
                >
                  {t("web.provider.common.status.noShow")}
                </Button>
              )}
              {canCancelAppointments && (
                <Button
                  variant="destructive"
                  onClick={() => handleStatusChange("cancelled")}
                  disabled={isUpdating}
                  className="flex-1 min-h-[44px]"
                >
                  <XCircle className="w-4 h-4 me-2" />
                  {t("common.cancel")}
                </Button>
              )}
            </>
          )}
        </div>

        {/* Customer notifications — only surface actions that make contextual sense.
            Confirmation / reminder require the booking to be confirmed first;
            showing them while awaiting payment or awaiting provider confirmation
            is misleading (no confirmation email has been sent yet). */}
        {(isConfirmedOrLater || isCancelled || isNoShow) && (
          <div className="rounded-lg border p-4">
            <div className="mb-3">
              <h3 className="text-sm font-semibold text-gray-900">
                {t("web.provider.bookings.detail.notifications.title")}
              </h3>
              <p className="text-xs text-gray-600 mt-1">
                {t("web.provider.bookings.detail.notifications.description")}
              </p>
            </div>
            <div className="flex flex-col sm:flex-row gap-3">
              {isConfirmedOrLater && (
                <Button
                  variant="outline"
                  disabled={isNotifying}
                  onClick={() => handleResendNotification("confirmation")}
                  className="flex-1 min-h-[44px]"
                >
                  <Mail className="w-4 h-4 me-2" />
                  {t("web.provider.bookings.detail.notifications.resendConfirmation")}
                </Button>
              )}
              {isConfirmedOrLater && (
                <Button
                  variant="outline"
                  disabled={isNotifying}
                  onClick={() => handleResendNotification("reminder")}
                  className="flex-1 min-h-[44px]"
                >
                  <Clock className="w-4 h-4 me-2" />
                  {t("web.provider.bookings.detail.notifications.sendReminder")}
                </Button>
              )}
              {(isCancelled || isNoShow) && (
                <Button
                  variant="outline"
                  disabled={isNotifying}
                  onClick={() => handleSendCancellationNotice()}
                  className="flex-1 min-h-[44px]"
                >
                  <XCircle className="w-4 h-4 me-2" />
                  {t("web.provider.bookings.detail.notifications.cancellationNotice")}
                </Button>
              )}
            </div>
          </div>
        )}

        {/* Notes */}
        <div className="rounded-lg border p-4">
          <div className="flex items-center justify-between mb-2">
            <h3 className="text-sm font-semibold text-gray-900">{t("web.provider.bookings.detail.notes.title")}</h3>
            {!editingNotes && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setNotesText(booking.special_requests ?? "");
                  setEditingNotes(true);
                }}
              >
                {t("common.edit")}
              </Button>
            )}
          </div>
          {editingNotes ? (
            <div>
              <textarea
                className="w-full rounded-md border px-3 py-2 text-sm min-h-[80px]"
                value={notesText}
                onChange={(e) => setNotesText(e.target.value)}
              />
              <div className="flex gap-2 mt-2">
                <Button size="sm" onClick={handleSaveNotes} disabled={isSavingNotes}>
                  {isSavingNotes ? t("web.provider.bookings.detail.notes.saving") : t("web.provider.bookings.detail.notes.save")}
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setEditingNotes(false)}>
                  {t("common.cancel")}
                </Button>
              </div>
            </div>
          ) : (
            <p className="text-sm text-gray-600">
              {booking.special_requests ?? t("web.provider.bookings.detail.notes.empty")}
            </p>
          )}
        </div>

        {/* Reschedule Dialog */}
        {showReschedule && (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
            <div className="bg-white rounded-lg p-6 max-w-md w-full space-y-4">
              <h3 className="text-lg font-semibold">{t("web.provider.bookings.detail.dialogs.rescheduleTitle")}</h3>
              <div>
                <label className="text-sm font-medium mb-1 block">{t("web.provider.bookings.detail.dialogs.date")}</label>
                <Input type="date" value={rescheduleDate} onChange={(e) => setRescheduleDate(e.target.value)} />
              </div>
              <div>
                <label className="text-sm font-medium mb-1 block">{t("web.provider.bookings.detail.dialogs.time")}</label>
                <Input type="time" value={rescheduleTime} onChange={(e) => setRescheduleTime(e.target.value)} />
              </div>
              <label className="flex items-center gap-2 text-sm text-gray-700">
                <input
                  type="checkbox"
                  checked={notifyCustomerOnReschedule}
                  onChange={(e) => setNotifyCustomerOnReschedule(e.target.checked)}
                />
                {t("web.provider.bookings.detail.dialogs.notifyClient")}
              </label>
              <div className="flex gap-3">
                <Button onClick={handleReschedule} disabled={isRescheduling} className="flex-1">
                  {isRescheduling ? t("web.provider.bookings.detail.dialogs.rescheduling") : t("web.provider.bookings.detail.dialogs.confirmReschedule")}
                </Button>
                <Button variant="outline" onClick={() => setShowReschedule(false)} className="flex-1">
                  {t("web.provider.common.cancel")}
                </Button>
              </div>
            </div>
          </div>
        )}

        {/* Mark Paid Dialog */}
        {showMarkPaid && (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
            <div className="bg-white rounded-lg p-6 max-w-md w-full space-y-4">
              <h3 className="text-lg font-semibold">{t("web.provider.bookings.detail.paymentActions.markAsPaid")}</h3>
              <p className="text-sm text-gray-600">{t("web.provider.bookings.detail.dialogs.outstanding", { amount: formatMoney(outstanding) })}</p>
              <div>
                <label className="text-sm font-medium mb-1 block">{t("web.provider.bookings.detail.dialogs.paymentMethod")}</label>
                <div className="flex flex-wrap gap-2">
                  {markPaidPaymentMethods.map((pm) => (
                    <Button
                      key={pm.value}
                      type="button"
                      variant={markPaidMethod === pm.value ? "default" : "outline"}
                      size="sm"
                      onClick={() => setMarkPaidMethod(pm.value)}
                      className="flex-1 min-w-[7rem] max-w-full text-sm leading-snug h-auto min-h-[2.75rem] py-2 whitespace-normal"
                    >
                      {pm.label}
                    </Button>
                  ))}
                </div>
              </div>
              <div className="flex gap-3">
                <Button
                  onClick={() => void handleMarkPaid()}
                  disabled={isMarkingPaid}
                  className="flex-1 bg-emerald-600 hover:bg-emerald-700"
                >
                  {isMarkingPaid
                    ? t("web.provider.bookings.detail.dialogs.processing")
                    : markPaidMethod === "paycloud_terminal"
                      ? t("web.provider.bookings.detail.dialogs.chargeOnTerminal")
                      : t("web.provider.bookings.detail.dialogs.confirmPayment")}
                </Button>
                <Button variant="outline" onClick={() => setShowMarkPaid(false)} className="flex-1">
                  {t("web.provider.common.cancel")}
                </Button>
              </div>
            </div>
          </div>
        )}

        {/* Cancel Booking Dialog */}
        {showCancelDialog && (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
            <div className="bg-white rounded-lg p-6 max-w-md w-full space-y-4">
              <h3 className="text-lg font-semibold text-red-700">{t("web.provider.bookings.detail.dialogs.cancelTitle")}</h3>
              <p className="text-sm text-gray-600">
                {t("web.provider.bookings.detail.dialogs.cancelBody")}
              </p>
              {(yocoEnabled || paycloudEnabled) &&
              subtractMoney(Number(booking?.total_paid ?? 0), Number(booking?.total_refunded ?? 0)) > 0.01 ? (
                <div>
                  <label className="text-sm font-medium mb-1 block">
                    {t("web.provider.bookings.detail.dialogs.cancelRefundTo")}
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    {(["wallet", "terminal"] as const).map((rail) => (
                      <button
                        key={rail}
                        type="button"
                        onClick={() => setCancelRefundRail(rail)}
                        className={`min-h-[44px] rounded-md border px-3 text-sm font-medium transition ${
                          cancelRefundRail === rail
                            ? "border-primary bg-primary/10 text-primary"
                            : "border-gray-200 text-gray-600 hover:bg-gray-50"
                        }`}
                      >
                        {rail === "wallet"
                          ? t("web.provider.bookings.detail.dialogs.walletCredit")
                          : t("web.provider.bookings.detail.refund.backToCard")}
                      </button>
                    ))}
                  </div>
                  <p className="mt-1.5 text-xs text-gray-500">
                    {cancelRefundRail === "terminal"
                      ? t("web.provider.bookings.detail.dialogs.cancelRefundCardHint")
                      : t("web.provider.bookings.detail.dialogs.cancelRefundNote")}
                  </p>
                </div>
              ) : (
                <p className="text-sm text-emerald-700 bg-emerald-50 border border-emerald-100 rounded-md p-3">
                  {t("web.provider.bookings.detail.dialogs.cancelRefundNote")}
                </p>
              )}
              <div>
                <label className="text-sm font-medium mb-1 block">{t("web.provider.bookings.detail.dialogs.cancellationReason")}</label>
                <textarea
                  className="w-full border rounded-md p-2 text-sm min-h-[80px]"
                  value={cancellationReason}
                  onChange={(e) => setCancellationReason(e.target.value)}
                  placeholder={t("web.provider.bookings.detail.dialogs.cancellationPlaceholder")}
                />
              </div>
              <div className="flex gap-3">
                <Button
                  variant="destructive"
                  onClick={handleConfirmCancel}
                  disabled={isUpdating}
                  className="flex-1"
                >
                  {isUpdating ? t("web.provider.bookings.detail.dialogs.cancelling") : t("web.provider.bookings.detail.dialogs.confirmCancellation")}
                </Button>
                <Button variant="outline" onClick={() => { setShowCancelDialog(false); setCancellationReason(""); }} className="flex-1">
                  {t("web.provider.bookings.detail.dialogs.back")}
                </Button>
              </div>
            </div>
          </div>
        )}

        {/* No-show confirmation */}
        {showNoShowDialog && (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
            <div className="bg-white rounded-lg p-6 max-w-md w-full space-y-4">
              <h3 className="text-lg font-semibold text-amber-700">{t("web.provider.bookings.detail.dialogs.noShowTitle")}</h3>
              <p className="text-sm text-gray-600">
                {t("web.provider.bookings.detail.dialogs.noShowBody", { name: booking?.customer_name || booking?.customers?.full_name || t("web.provider.bookings.detail.dialogs.thisClient") })}
              </p>
              {noShowFeeEnabled && noShowPreviewFee > 0 ? (
                <p className="text-sm text-amber-800 bg-amber-50 border border-amber-100 rounded-md p-3">
                  {t("web.provider.bookings.detail.dialogs.noShowFeeNote", { amount: formatMoney(noShowPreviewFee) })}
                </p>
              ) : (
                <p className="text-sm text-gray-700 bg-gray-50 border border-gray-100 rounded-md p-3">
                  {t("web.provider.bookings.detail.dialogs.noShowNoFeeNote")}
                </p>
              )}
              <div className="flex gap-3">
                <Button
                  onClick={handleConfirmNoShow}
                  disabled={isUpdating}
                  className="flex-1 bg-amber-600 hover:bg-amber-700"
                >
                  {isUpdating ? t("web.provider.common.saving") : t("web.provider.bookings.detail.dialogs.confirmNoShow")}
                </Button>
                <Button
                  variant="outline"
                  onClick={() => setShowNoShowDialog(false)}
                  className="flex-1"
                >
                  {t("web.provider.bookings.detail.dialogs.back")}
                </Button>
              </div>
            </div>
          </div>
        )}

        {/* Send payment link */}
        {showSendPaymentLink && (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
            <div className="bg-white rounded-lg p-6 max-w-md w-full space-y-4">
              <h3 className="text-lg font-semibold">{t("web.provider.bookings.detail.dialogs.sendLinkTitle")}</h3>
              <p className="text-sm text-gray-600">
                {t("web.provider.bookings.detail.dialogs.sendLinkBody", { amount: formatMoney(outstanding) })}
              </p>
              <div>
                <label className="text-sm font-medium mb-1 block">{t("web.provider.bookings.detail.dialogs.sendVia")}</label>
                <div className="flex flex-wrap gap-2">
                  {SEND_LINK_OPTIONS.map((opt) => {
                    const disabled =
                      (opt.value === "email" && !booking.customer_email) ||
                      (opt.value === "sms" && !booking.customer_phone) ||
                      (opt.value === "both" && (!booking.customer_email || !booking.customer_phone));
                    return (
                      <Button
                        key={opt.value}
                        type="button"
                        variant={sendPaymentLinkMethod === opt.value ? "default" : "outline"}
                        size="sm"
                        disabled={disabled}
                        title={disabled ? t("web.provider.bookings.detail.dialogs.addContactHint") : undefined}
                        onClick={() => setSendPaymentLinkMethod(opt.value)}
                        className="flex-1 min-w-[5rem]"
                      >
                        {t(`web.provider.bookings.detail.sendLink.${opt.value}`)}
                      </Button>
                    );
                  })}
                </div>
                {(!booking.customer_email || !booking.customer_phone) && (
                  <p className="text-xs text-amber-700 mt-2">
                    {t("web.provider.bookings.detail.dialogs.contactRequiredHint")}
                  </p>
                )}
              </div>
              <div className="flex gap-3">
                <Button
                  onClick={handleSendPaymentLink}
                  disabled={sendingPaymentLink}
                  className="flex-1 bg-primary hover:bg-primary/90"
                >
                  {sendingPaymentLink ? t("web.provider.bookings.detail.paymentActions.sendingLink") : t("web.provider.bookings.detail.dialogs.sendLink")}
                </Button>
                <Button variant="outline" onClick={() => setShowSendPaymentLink(false)} className="flex-1">
                  {t("web.provider.common.cancel")}
                </Button>
              </div>
            </div>
          </div>
        )}

        {/* Paystack Terminal collection */}
        {showPaystackTerminal && paystackTerminalCode && (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
            <div className="bg-white rounded-lg p-6 max-w-md w-full space-y-4">
              <h3 className="text-lg font-semibold">{t("web.provider.bookings.detail.dialogs.paystackTerminalTitle")}</h3>
              <p className="text-sm text-gray-600">
                {t("web.provider.bookings.detail.dialogs.paystackTerminalBody")}
              </p>
              <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-4 text-center">
                <p className="text-xs uppercase tracking-wide text-emerald-700">{t("web.provider.bookings.detail.dialogs.terminalCode")}</p>
                <p className="mt-2 font-mono text-2xl font-semibold text-emerald-950">
                  {paystackTerminalCode}
                </p>
                <p className="mt-2 text-sm text-emerald-800">{t("web.provider.bookings.detail.dialogs.expected", { amount: formatMoney(outstanding) })}</p>
                {(paystackTerminalQr || paystackTerminalLink) && (
                  <div className="mt-3 flex flex-col items-center gap-2">
                    {paystackTerminalQr ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={paystackTerminalQr}
                        alt={t("web.provider.bookings.detail.paystackCollect.qrAlt")}
                        className="h-40 w-40 rounded-md border border-emerald-200 bg-white object-contain p-1"
                      />
                    ) : paystackTerminalLink ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={`https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=${encodeURIComponent(paystackTerminalLink)}`}
                        alt={t("web.provider.bookings.detail.paystackCollect.qrAlt")}
                        className="h-40 w-40 rounded-md border border-emerald-200 bg-white object-contain p-1"
                      />
                    ) : null}
                    <p className="text-xs text-emerald-700">{t("web.provider.bookings.detail.dialogs.customerScans")}</p>
                  </div>
                )}
              </div>
              <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm">
                <p className="text-xs font-semibold uppercase tracking-wide text-amber-700">
                  {t("web.provider.bookings.detail.dialogs.enterReference")}
                </p>
                <p className="mt-1 font-mono text-base font-semibold text-amber-950">
                  {paystackTerminalReference}
                </p>
                <button
                  type="button"
                  className="mt-2 text-xs font-medium text-amber-800 underline"
                  onClick={async () => {
                    if (!paystackTerminalReference) return;
                    await navigator.clipboard.writeText(paystackTerminalReference);
                    toast.success(t("web.provider.bookings.detail.dialogs.referenceCopied"));
                  }}
                >
                  {t("web.provider.bookings.detail.dialogs.copyReference")}
                </button>
              </div>
              <div className="flex flex-wrap gap-3">
                <Button
                  type="button"
                  className="flex-1"
                  onClick={async () => {
                    await navigator.clipboard.writeText(paystackTerminalCode);
                    toast.success(t("web.provider.bookings.detail.dialogs.codeCopied"));
                  }}
                >
                  {t("web.provider.bookings.detail.dialogs.copyCode")}
                </Button>
                {paystackTerminalLink && (
                  <Button
                    type="button"
                    variant="outline"
                    className="flex-1"
                    onClick={async () => {
                      await navigator.clipboard.writeText(paystackTerminalLink);
                      toast.success(t("web.provider.bookings.detail.dialogs.linkCopied"));
                    }}
                  >
                    {t("web.provider.bookings.detail.dialogs.copyLink")}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="outline"
                  className="flex-1"
                  onClick={() => setShowPaystackTerminal(false)}
                >
                  {t("common.close")}
                </Button>
              </div>
            </div>
          </div>
        )}

        {/* Mark additional charge as paid */}
        {chargeMarkPaidId && (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
            <div className="bg-white rounded-lg p-6 max-w-md w-full space-y-4">
              <h3 className="text-lg font-semibold">{t("web.provider.bookings.detail.dialogs.chargeMarkPaidTitle")}</h3>
              {(() => {
                const c = additionalCharges.find((x) => x.id === chargeMarkPaidId);
                if (!c) {
                  return (
                    <p className="text-sm text-gray-600">{t("web.provider.bookings.detail.refund.chargeNotFound")}</p>
                  );
                }
                return (
                  <>
                    <p className="text-sm text-gray-600">
                      {c.description} · {formatMoney(Number(c.amount))}
                    </p>
                    <div>
                      <label className="text-sm font-medium mb-1 block">{t("web.provider.bookings.detail.dialogs.paymentMethod")}</label>
                      <div className="flex flex-wrap gap-2">
                        {chargePaymentMethods.map((pm) => (
                          <Button
                            key={pm.value}
                            type="button"
                            variant={chargeMarkPaidMethod === pm.value ? "default" : "outline"}
                            size="sm"
                            onClick={() => setChargeMarkPaidMethod(pm.value)}
                            className="flex-1 min-w-[7rem] max-w-full text-sm leading-snug h-auto min-h-[2.75rem] py-2 whitespace-normal"
                          >
                            {pm.label}
                          </Button>
                        ))}
                      </div>
                    </div>
                  </>
                );
              })()}
              <div className="flex gap-3">
                <Button
                  onClick={() => void handleChargeMarkPaid()}
                  disabled={markingChargePaid || !additionalCharges.some((x) => x.id === chargeMarkPaidId)}
                  className="flex-1 bg-emerald-600 hover:bg-emerald-700"
                >
                  {markingChargePaid
                    ? t("web.provider.bookings.detail.refund.processing")
                    : chargeMarkPaidMethod === "paycloud_terminal"
                      ? t("web.provider.bookings.detail.dialogs.chargeOnTerminal")
                      : t("common.confirm")}
                </Button>
                <Button variant="outline" onClick={() => setChargeMarkPaidId(null)} className="flex-1">
                  {t("web.provider.common.cancel")}
                </Button>
              </div>
            </div>
          </div>
        )}

        {/* Refund Dialog */}
        {showRefund && (
          <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
            <div className="bg-white rounded-lg p-6 max-w-md w-full space-y-4">
              <h3 className="text-lg font-semibold">{t("web.provider.bookings.detail.paymentActions.issueRefund")}</h3>
              {refundOptionsLoading ? (
                <p className="text-sm text-gray-500">{t("web.provider.bookings.detail.refund.processing")}</p>
              ) : null}
              {refundCaps && maxRefundable <= 0.01 ? (
                <p className="text-sm text-gray-600">{t("web.provider.bookings.detail.refund.netPaidMaxRefund", { net: formatMoney(netPaidAfterRefunds), max: formatMoney(0) })}</p>
              ) : (
                <p className="text-sm text-gray-600">
                  {t("web.provider.bookings.detail.refund.netPaidMaxRefund", { net: formatMoney(netPaidAfterRefunds), max: formatMoney(maxRefundable) })}
                </p>
              )}
              <div>
                <label className="text-sm font-medium mb-1 block">{t("web.provider.bookings.detail.dialogs.refundAmount")}</label>
                <Input
                  type="number"
                  value={refundAmount}
                  onChange={(e) => setRefundAmount(e.target.value)}
                  placeholder="0.00"
                  min="0"
                  max={maxRefundable}
                  step="0.01"
                />
              </div>
              <div>
                <label className="text-sm font-medium mb-1 block">{t("web.provider.bookings.detail.refund.reasonRequired")}</label>
                <Textarea
                  value={refundReason}
                  onChange={(e) => setRefundReason(e.target.value)}
                  placeholder={t("web.provider.bookings.detail.refund.reasonPlaceholder")}
                  rows={3}
                  className="resize-y min-h-[72px]"
                />
              </div>
              <div>
                <label className="text-sm font-medium mb-1 block">{t("web.provider.bookings.detail.dialogs.refundMethod")}</label>
                <div className="flex flex-wrap gap-2">
                  {refundShowOriginalMethod ? (
                    <Button
                      type="button"
                      size="sm"
                      variant={refundMethod === "original" ? "default" : "outline"}
                      onClick={() => {
                        setYocoRefundPendingRecord(false);
                        setRefundMethod("original");
                      }}
                    >
                      {t("web.provider.bookings.detail.refund.backToCard")}
                    </Button>
                  ) : null}
                  {refundShowWalletMethod ? (
                    <Button
                      type="button"
                      size="sm"
                      variant={refundMethod === "store_credit" ? "default" : "outline"}
                      onClick={() => setRefundMethod("store_credit")}
                    >
                      {t("web.provider.bookings.detail.dialogs.walletCredit")}
                    </Button>
                  ) : null}
                  {refundShowCashMethod ? (
                    <Button
                      type="button"
                      size="sm"
                      variant={refundMethod === "cash" ? "default" : "outline"}
                      onClick={() => setRefundMethod("cash")}
                    >
                      {t("web.provider.bookings.detail.refund.inPersonCash")}
                    </Button>
                  ) : null}
                </div>
                <p className="mt-1.5 text-xs text-gray-500">
                  {refundMethod === "cash"
                    ? t("web.provider.bookings.detail.refund.inPersonHint")
                    : refundMethod === "original"
                      ? t("web.provider.bookings.detail.refund.backToCardHint")
                      : t("web.provider.bookings.detail.refund.walletCreditHint")}
                </p>
              </div>
              {yocoRefundPendingRecord ? (
                <div className="rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
                  <p className="font-medium">{t("web.provider.bookings.detail.refund.yocoOnMachineTitle")}</p>
                  <p className="mt-1">
                    {t("web.provider.bookings.detail.refund.yocoOnMachineBody", {
                      amount: formatMoney(parseFloat(refundAmount) || 0),
                    })}
                  </p>
                  <Button
                    className="mt-3 w-full"
                    variant="outline"
                    disabled={isRefunding}
                    onClick={() => void handleRefund({ recordOnly: true })}
                  >
                    {t("web.provider.bookings.detail.refund.yocoRecordCta")}
                  </Button>
                </div>
              ) : null}
              <div className="flex gap-3">
                <Button
                  variant="destructive"
                  onClick={() => {
                    const amount = parseFloat(refundAmount);
                    if (!Number.isFinite(amount) || amount <= 0) {
                      toast.error(t("web.provider.bookings.detail.toast.enterValidAmount"));
                      return;
                    }
                    if (!refundReason.trim()) {
                      toast.error(t("web.provider.bookings.detail.toast.enterRefundReason"));
                      return;
                    }
                    setRefundConfirmOpen(true);
                  }}
                  disabled={isRefunding || maxRefundable <= 0.01}
                  className="flex-1"
                >
                  {isRefunding ? t("web.provider.bookings.detail.dialogs.processingRefund") : t("web.provider.bookings.detail.dialogs.confirmRefund")}
                </Button>
                <Button
                  variant="outline"
                  onClick={() => {
                    setShowRefund(false);
                    setRefundReason("");
                    setRefundCaps(null);
                  }}
                  className="flex-1"
                >
                  {t("web.provider.common.cancel")}
                </Button>
              </div>
            </div>
          </div>
        )}

        <AlertDialog open={refundConfirmOpen} onOpenChange={setRefundConfirmOpen}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{t("provider.mobile.screens.groupBookings.refundConfirmSummaryTitle")}</AlertDialogTitle>
              <AlertDialogDescription className="whitespace-pre-line">
                {t("provider.mobile.screens.groupBookings.refundConfirmSummaryBody", {
                  amount: formatMoney(parseFloat(refundAmount) || 0),
                  method:
                    refundMethod === "original"
                      ? t("web.provider.bookings.detail.refund.backToCard")
                      : refundMethod === "cash"
                        ? t("web.provider.bookings.detail.refund.inPersonCash")
                        : t("web.provider.bookings.detail.dialogs.walletCredit"),
                  reason: refundReason.trim(),
                })}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>{t("web.provider.common.cancel")}</AlertDialogCancel>
              <AlertDialogAction disabled={isRefunding} onClick={() => void handleRefund()}>
                {t("provider.mobile.screens.groupBookings.refundConfirm")}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>

        {completeBlock ? (
          <BookingCompleteConfirmDialog
            open
            onOpenChange={(open) => {
              if (!open) setCompleteBlock(null);
            }}
            reason={completeBlock.reason}
            message={completeBlock.message}
            blockers={completeBlock.reason === "checklist" ? completeBlock.blockers : undefined}
            handoverBusy={handoverBusy}
            onHandoverAction={(blocker, actionId) => void handleDetailHandoverAction(blocker, actionId)}
            canCompleteWithBalance={isOwner || isManager}
            busy={isUpdating}
            onCollectPayment={
              completeBlock.reason === "outstanding" || completeBlock.reason === "checklist"
                ? () => {
                    setCompleteBlock(null);
                    setShowMarkPaid(true);
                  }
                : undefined
            }
            onCancelBooking={
              completeBlock.reason === "refunded"
                ? () => {
                    setCompleteBlock(null);
                    setShowCancelDialog(true);
                  }
                : undefined
            }
            onCompleteAnyway={(unpaidReason) =>
              void handleStatusChange(
                "completed",
                unpaidReason
                  ? { allow_unpaid: true, unpaid_reason: unpaidReason, handoverConfirmed: true }
                  : { handoverConfirmed: true },
              )
            }
          />
        ) : null}

        {booking && bookingId ? (
          <PostCompletionSheet
            open={showProviderCompletionModal}
            bookingId={String(bookingId)}
            providerPointsEarned={booking.provider_points_earned}
            primaryServiceName={booking.services?.[0]?.offering_name || t("web.provider.bookings.detail.fallbacks.appointment")}
            primaryOfferingId={booking.services?.[0]?.offering_id}
            customerName={typeof booking.customers?.full_name === "string" ? booking.customers.full_name : t("web.provider.bookings.detail.fallbacks.client")}
            walkInOrUnpaidComplete={Number(booking.total_paid ?? 0) <= 0.009}
            paymentStatus={booking.payment_status}
            hideRebook={booking.has_open_dispute === true}
            onDismiss={dismissProviderCompletionModal}
          />
        ) : null}

        {bookingId ? (
          <ArrivalQrScanDialog
            open={qrScanDialogOpen}
            onOpenChange={setQrScanDialogOpen}
            onValidScan={(jsonPayload) => submitVerifyQrBody({ qr_data: jsonPayload })}
          />
        ) : null}

        <CardMachineCollectDialog
          open={cardMachineOpen}
          onOpenChange={setCardMachineOpen}
          amount={cardMachineAmount}
          autoStart
          entity={{
            entityType: paycloudEntityType,
            entityId: paycloudEntityId,
            bookingId,
            bookingLocationId: (booking as { location_id?: string | null } | null)?.location_id ?? null,
            additionalChargeId:
              paycloudEntityType === "additional_charge" ? paycloudEntityId : undefined,
            yocoSaleId: yocoBookingSaleId ?? undefined,
          }}
          tipIncludedInAmount={
            paycloudEntityType === "booking" && booking
              ? paycloudTipIncludedInChargeAmount(booking.tip_amount)
              : false
          }
          onSuccess={async (info) => {
            if (info?.provider === "yoco" && info.yocoPayment) {
              await finalizeYocoBookingPayment(info.yocoPayment);
              return;
            }
            toast.success(
              paycloudEntityType === "additional_charge"
                ? t("web.provider.bookings.detail.refund.additionalChargePaymentRecorded")
                : t("web.provider.bookings.detail.toast.paymentRecorded"),
            );
            await Promise.all([loadBooking(), loadAdditionalCharges()]);
          }}
        />
      </div>
    </RoleGuard>
  );
}

export default function ProviderBookingDetailPage() {
  return (
    <Suspense fallback={null}>
      <ProviderBookingDetail />
    </Suspense>
  );
}
