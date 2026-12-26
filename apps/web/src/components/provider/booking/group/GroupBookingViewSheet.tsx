"use client";

import { useCallback, useEffect, useState } from "react";
import dynamic from "next/dynamic";
import {
  Calendar,
  CheckCircle,
  Edit,
  FileText,
  Loader2,
  Play,
  Users,
  MoreHorizontal,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { providerApi } from "@/lib/provider-portal/api";
import type { GroupBooking, GroupBookingParticipant } from "@/lib/provider-portal/types";
import { fetcher, FetchError } from "@/lib/http/fetcher";
import { usePermissions } from "@/hooks/usePermissions";
import { useFeatureFlag } from "@/providers/ConfigBundleProvider";
import { useProviderMoneyFormat } from "@/hooks/use-provider-money-format";
import {
  canResendGuestPayLink,
  computeGroupOutstandingBalance,
  normalizeGroupBookingId,
} from "@/lib/provider-booking/group-booking-utils";
import { paycloudTipIncludedInChargeAmount } from "@/lib/payments/paycloud-booking-charge";
import { GroupBookingFinancialsSection } from "./GroupBookingFinancialsSection";
import { GroupSessionSteps } from "./GroupSessionSteps";
import { PaycloudCollectButton } from "@/components/provider-portal/PaycloudCollectButton";
import { ParticipantRefundSheet } from "../scenario/ParticipantRefundSheet";
import { GroupPaystackTerminalSheet } from "./GroupPaystackTerminalSheet";
import {
  BookingBottomSheet,
  BookingActionButton,
  BookingSectionCard,
  BookingSectionLabel,
  BookingSummaryRow,
  BookingStatusChip,
} from "../ui";
import { openViewMode } from "@/stores/appointment-sidebar-store";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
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
import { useTranslation } from "@beautonomi/i18n";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { subtractMoney, addMoney, manualCardCollectOptionLabel } from "@beautonomi/utils";

function participantMaxRefundable(p: GroupBookingParticipant): number {
  const totalPaid = Number(p.total_paid ?? 0);
  const totalRefunded = Number(p.total_refunded ?? 0);
  const walletGift = Number(p.wallet_gift_coverage ?? 0);
  return Math.max(0, subtractMoney(Math.max(totalPaid, walletGift), totalRefunded));
}

const CardMachineCollectDialog = dynamic(
  () =>
    import("@/components/provider-portal/CardMachineCollectDialog").then((m) => ({
      default: m.CardMachineCollectDialog,
    })),
  { ssr: false },
);

type RecordPaymentMethod = "cash" | "card" | "bank_transfer" | "other";

interface GroupBookingViewSheetProps {
  open: boolean;
  groupId: string | null;
  onOpenChange: (open: boolean) => void;
  onEdit?: (booking: GroupBooking) => void;
  onRefresh?: () => void;
}

export function GroupBookingViewSheet({
  open,
  groupId,
  onOpenChange,
  onEdit,
  onRefresh,
}: GroupBookingViewSheetProps) {
  const { t } = useTranslation();
  const gv = "web.provider.bookings.groupView";
  const gb = (key: string, opts?: Record<string, unknown>) =>
    String(t(`provider.mobile.screens.groupBookings.${key}`, opts as never));
  const { hasPermission, isOwner, isManager } = usePermissions();
  const { format: formatMoney } = useProviderMoneyFormat();
  const paystackEnabled = useFeatureFlag("payment_paystack_virtual_terminal");
  const manualCardEnabled = useFeatureFlag("payment_manual_card");
  const canEdit = isOwner || hasPermission("edit_appointments");
  const canCancel = isOwner || hasPermission("cancel_appointments") || canEdit;
  const canProcessPayments = isOwner || hasPermission("process_payments");
  const canIssueRefunds = isOwner || hasPermission("issue_refunds");
  const canCompleteWithUnpaid = isOwner || isManager;

  const [booking, setBooking] = useState<GroupBooking | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [cardMachineOpen, setCardMachineOpen] = useState(false);
  const [paystackOpen, setPaystackOpen] = useState(false);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [recordPaymentConfirm, setRecordPaymentConfirm] = useState<{
    method: RecordPaymentMethod;
  } | null>(null);
  const [recordPaymentReference, setRecordPaymentReference] = useState("");
  const [entityInFlightRetry, setEntityInFlightRetry] = useState<{
    method: RecordPaymentMethod;
  } | null>(null);
  const [unpaidCompleteOpen, setUnpaidCompleteOpen] = useState(false);
  const [unpaidCompleteReason, setUnpaidCompleteReason] = useState("");
  const [completeOutstandingPrompt, setCompleteOutstandingPrompt] = useState(false);
  const [completionBlocker, setCompletionBlocker] = useState<{
    code: string;
    message: string;
  } | null>(null);
  const [participantRefund, setParticipantRefund] = useState<{
    bookingId: string;
    name: string;
    maxAmount?: number;
  } | null>(null);

  const load = useCallback(async () => {
    if (!groupId) return;
    setLoading(true);
    try {
      const fresh = await providerApi.getGroupBooking(normalizeGroupBookingId(groupId));
      setBooking(fresh);
    } catch {
      toast.error(t(`${gv}.loadFailed`));
      setBooking(null);
    } finally {
      setLoading(false);
    }
  }, [groupId]);

  useEffect(() => {
    if (!open || !groupId) return;
    void load();
  }, [open, groupId, load]);

  const participants: GroupBookingParticipant[] = booking?.participants ?? [];
  const outstanding = booking ? computeGroupOutstandingBalance(participants, booking) : 0;
  const isFinal = booking?.status === "cancelled" || booking?.status === "completed";
  const canStart = booking?.status === "booked" || booking?.status === "confirmed";
  const started = booking?.status === "started";
  const hasLinkedBookings = participants.some((p) => p.booking_id);
  const travelFee = Number((booking as { travel_fee?: number } | null)?.travel_fee ?? 0);
  const refundableParticipants = participants
    .filter((p) => p.booking_id && participantMaxRefundable(p) > 0.01)
    .map((p) => ({ participant: p, amount: participantMaxRefundable(p) }));
  const refundableTotal = refundableParticipants.reduce((s, r) => addMoney(s, r.amount), 0);
  const openTerminalPayments = booking?.open_terminal_payments ?? [];
  const entityInFlight = openTerminalPayments.length > 0;
  const firstOpenTerminal = openTerminalPayments[0];

  const alertCompletionBlocker = (blocker: { code?: string; message?: string }) => {
    const code = blocker.code ?? "";
    const message = blocker.message ?? t(`${gv}.updateFailed`);
    if (code === "TERMINAL_IN_FLIGHT") {
      toast.error(message, { description: gb("terminalInFlightTitle") });
      return;
    }
    if (code === "FULLY_REFUNDED") {
      setCompletionBlocker({ code, message });
      return;
    }
    if (code === "BALANCE_DUE") {
      if (!canCompleteWithUnpaid) {
        toast.error(gb("unpaidCompleteNotAllowed"));
        return;
      }
      setUnpaidCompleteOpen(true);
      return;
    }
    toast.error(message);
  };

  const postCompleteService = async (body: Record<string, unknown> = {}) => {
    if (!booking) return;
    const id = normalizeGroupBookingId(booking.id);
    setBusy(true);
    try {
      const res = await fetcher.post<{
        data?: { products_still_open?: number };
      }>(`/api/provider/group-bookings/${id}?action=complete_service`, body);
      const productsOpen = res?.data?.products_still_open ?? 0;
      toast.success(t(`${gv}.markedAs`, { status: t(`${gv}.statusCompleted`) }), {
        description:
          productsOpen > 0
            ? t(`${gv}.productsStillOpenAfterComplete`, { count: productsOpen })
            : undefined,
      });
      await load();
      onRefresh?.();
    } catch (err) {
      if (err instanceof FetchError && err.status === 409) {
        alertCompletionBlocker({ code: err.code, message: err.message });
      } else {
        toast.error(err instanceof Error ? err.message : t(`${gv}.updateFailed`));
      }
    } finally {
      setBusy(false);
    }
  };

  const handleCompleteClick = () => {
    if (!booking) return;
    if (outstanding > 0.01) {
      setCompleteOutstandingPrompt(true);
      return;
    }
    void postCompleteService();
  };

  const handleStatus = async (status: string) => {
    if (!booking) return;
    if (status === "completed") {
      handleCompleteClick();
      return;
    }
    const id = normalizeGroupBookingId(booking.id);
    setBusy(true);
    try {
      if (status === "started") {
        await fetcher.post(`/api/provider/group-bookings/${id}?action=start_service`);
      } else {
        await fetcher.patch(`/api/provider/group-bookings/${id}`, { status });
      }
      toast.success(t(`${gv}.markedAs`, {
        status: status === "started" ? t(`${gv}.statusStarted`) : status,
      }));
      await load();
      onRefresh?.();
    } catch {
      toast.error(t(`${gv}.updateFailed`));
    } finally {
      setBusy(false);
    }
  };

  const handleCheckIn = async (participantId: string) => {
    if (!booking) return;
    try {
      await providerApi.checkInGroupParticipant(normalizeGroupBookingId(booking.id), participantId);
      toast.success(t(`${gv}.checkedIn`));
      await load();
      onRefresh?.();
    } catch {
      toast.error(t(`${gv}.checkInFailed`));
    }
  };

  const handleCheckOut = async (participantId: string) => {
    if (!booking) return;
    try {
      const result = await providerApi.checkOutGroupParticipant(
        normalizeGroupBookingId(booking.id),
        participantId,
      );
      toast.success(t(`${gv}.checkedOut`));
      const blocker = result?.group_completion_blocked?.[0];
      if (blocker) alertCompletionBlocker(blocker);
      await load();
    } catch {
      toast.error(t(`${gv}.checkOutFailed`));
    }
  };

  const handleResendInvite = async (participantId: string) => {
    if (!booking) return;
    try {
      await fetcher.post(
        `/api/provider/group-bookings/${normalizeGroupBookingId(booking.id)}/participants/${encodeURIComponent(participantId)}/invite`,
        {},
      );
      toast.success(t(`${gv}.inviteResent`));
    } catch (err) {
      if (err instanceof FetchError && err.code === "TOO_SOON") {
        toast.error(t(`${gv}.inviteResendTooSoon`));
      } else {
        toast.error(err instanceof FetchError ? err.message : t(`${gv}.inviteResendFailed`));
      }
    }
  };

  const scrollToCollect = () => {
    document.getElementById("group-collect-payment")?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  const handleRecordPayment = async (
    method: RecordPaymentMethod,
    options?: { cancelOpenTerminal?: boolean; reference?: string },
  ) => {
    if (!booking) return;
    const reference = (options?.reference ?? recordPaymentReference).trim();
    if (method === "card" && !reference) {
      toast.error(t(`${gv}.cardReferenceRequired`));
      return;
    }
    try {
      const markKey =
        method === "card"
          ? typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
            ? crypto.randomUUID()
            : `${normalizeGroupBookingId(booking.id)}-${Date.now()}`
          : null;
      await fetcher.post(
        `/api/provider/group-bookings/${normalizeGroupBookingId(booking.id)}?action=mark_paid`,
        {
          payment_method: method,
          ...(reference ? { reference } : {}),
          ...(options?.cancelOpenTerminal ? { cancel_open_terminal: true } : {}),
        },
        markKey ? { headers: { "Idempotency-Key": markKey } } : undefined,
      );
      toast.success(t(`${gv}.paymentRecorded`));
      setRecordPaymentConfirm(null);
      setRecordPaymentReference("");
      setEntityInFlightRetry(null);
      await load();
      onRefresh?.();
    } catch (err) {
      if (err instanceof FetchError && err.code === "ALREADY_PAID") {
        toast.success(t(`${gv}.paymentRecorded`));
        setRecordPaymentConfirm(null);
        setRecordPaymentReference("");
        setEntityInFlightRetry(null);
        await load();
        onRefresh?.();
        return;
      }
      if (
        err instanceof FetchError &&
        (err.code === "ENTITY_IN_FLIGHT" || /ENTITY_IN_FLIGHT/i.test(err.message))
      ) {
        setRecordPaymentConfirm(null);
        setEntityInFlightRetry({ method });
        return;
      }
      toast.error(err instanceof Error ? err.message : t(`${gv}.paymentFailed`));
    }
  };

  const handleCancelOpenTerminalPayment = async () => {
    if (!booking || !firstOpenTerminal) return;
    const path =
      firstOpenTerminal.provider === "yoco"
        ? `/api/provider/yoco/payments/${encodeURIComponent(firstOpenTerminal.id)}/abandon`
        : `/api/provider/paycloud/payments/${encodeURIComponent(firstOpenTerminal.id)}/close`;
    try {
      await fetcher.post(path, {});
      toast.success(gb("openChargeCancelled"));
      await load();
      onRefresh?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : gb("cancelOpenChargeFailed"));
    }
  };

  const handleCancel = async () => {
    if (!booking || !canCancel) return;
    try {
      await providerApi.deleteGroupBooking(normalizeGroupBookingId(booking.id));
      toast.success(t(`${gv}.cancelled`));
      setCancelOpen(false);
      onOpenChange(false);
      onRefresh?.();
    } catch {
      toast.error(t(`${gv}.cancelFailed`));
    }
  };

  const handleReceipt = async () => {
    if (!booking) return;
    try {
      const res = await fetcher.get<{ data?: { url?: string } }>(
        `/api/provider/group-bookings/${normalizeGroupBookingId(booking.id)}/receipt/signed-url`,
      );
      const url = res?.data?.url;
      if (url) window.open(url, "_blank");
      else toast.error(t(`${gv}.receiptUnavailable`));
    } catch {
      toast.error(t(`${gv}.receiptLoadFailed`));
    }
  };

  const header = (
    <div className="flex items-center gap-2">
      <div className="flex-1 min-w-0">
        <h2 className="text-lg font-semibold text-gray-900 truncate">{t(`${gv}.title`)}</h2>
        {booking?.ref_number ? (
          <p className="text-xs text-gray-500 font-mono">{booking.ref_number}</p>
        ) : null}
        {booking?.status ? (
          <div className="mt-1">
            <BookingStatusChip status={booking.status} />
          </div>
        ) : null}
      </div>
      <button
        type="button"
        onClick={() => onOpenChange(false)}
        className="p-2 -me-2 rounded-full touch-manipulation min-h-[44px] min-w-[44px] flex items-center justify-center"
        aria-label={t(`${gv}.close`)}
      >
        <X className="h-5 w-5" />
      </button>
    </div>
  );

  return (
    <>
      <BookingBottomSheet open={open} onOpenChange={onOpenChange} mode="view" header={header}>
        {loading && !booking ? (
          <div className="flex justify-center py-12">
            <Loader2 className="h-6 w-6 animate-spin text-gray-400" />
          </div>
        ) : booking ? (
          <div className="space-y-4 pb-4" data-testid="group-booking-view-sheet">
            <div className="flex flex-wrap gap-2">
              {canEdit && canStart && !isFinal ? (
                <BookingActionButton size="sm" fullWidth={false} disabled={busy} onClick={() => void handleStatus("started")}>
                  <Play className="me-1 h-4 w-4" />
                  {t(`${gv}.start`)}
                </BookingActionButton>
              ) : null}
              {canEdit && started && !isFinal ? (
                <BookingActionButton size="sm" fullWidth={false} disabled={busy} onClick={() => void handleCompleteClick()}>
                  <CheckCircle className="me-1 h-4 w-4" />
                  {t(`${gv}.complete`)}
                </BookingActionButton>
              ) : null}
              <BookingActionButton size="sm" fullWidth={false} variant="outline" onClick={() => void handleReceipt()}>
                <FileText className="me-1 h-4 w-4" />
                {t(`${gv}.receipt`)}
              </BookingActionButton>
              {canEdit && !isFinal && onEdit ? (
                <BookingActionButton size="sm" fullWidth={false} variant="outline" onClick={() => onEdit(booking)}>
                  <Edit className="me-1 h-4 w-4" />
                  {t(`${gv}.edit`)}
                </BookingActionButton>
              ) : null}
            </div>

            {booking.status ? (
              <GroupSessionSteps
                status={booking.status}
                participants={participants}
                outstanding={outstanding}
                busy={busy}
                canEdit={canEdit}
                canProcessPayments={canProcessPayments && hasLinkedBookings}
                onStart={() => void handleStatus("started")}
                onCollect={scrollToCollect}
                onComplete={() => void handleCompleteClick()}
                onReceipt={() => void handleReceipt()}
              />
            ) : null}

            <BookingSectionCard>
              <BookingSectionLabel className="mb-2 flex items-center gap-1.5">
                <Calendar className="h-4 w-4" />
                {t(`${gv}.session`)}
              </BookingSectionLabel>
              {booking.scheduled_at ? (
                <BookingSummaryRow label={t(`${gv}.when`)} value={new Date(booking.scheduled_at).toLocaleString()} />
              ) : null}
              {booking.service_name ? <BookingSummaryRow label={t(`${gv}.service`)} value={booking.service_name} /> : null}
              {booking.team_member_name ? <BookingSummaryRow label={t(`${gv}.staff`)} value={booking.team_member_name} /> : null}
              {(booking as { location_type?: string }).location_type === "at_home" ? (
                <>
                  <BookingSummaryRow label={t(`${gv}.type`)} value={t(`${gv}.atHome`)} />
                  {travelFee > 0 ? <BookingSummaryRow label={t(`${gv}.travel`)} value={formatMoney(travelFee)} /> : null}
                </>
              ) : null}
              {booking.notes ? (
                <p className="text-sm text-gray-600 mt-2 whitespace-pre-wrap">{booking.notes}</p>
              ) : null}
            </BookingSectionCard>

            {booking ? (
              <GroupBookingFinancialsSection
                booking={booking}
                participants={participants}
                outstanding={outstanding}
                variant="sheet"
              />
            ) : null}

            {canIssueRefunds && refundableParticipants.length > 0 ? (
              <BookingSectionCard data-testid="group-refund-preview">
                <BookingSectionLabel className="mb-1">{t(`${gv}.refundPreviewTitle`)}</BookingSectionLabel>
                <p className="mb-2 text-xs text-gray-500">
                  {t(`${gv}.refundPreviewBody`, { amount: formatMoney(refundableTotal) })}
                </p>
                <ul className="space-y-2 text-sm">
                  {refundableParticipants.map(({ participant: p, amount }) => (
                    <li key={p.id} className="flex items-center justify-between gap-2">
                      <span className="min-w-0 truncate">{p.client_name ?? t(`${gv}.guest`)}</span>
                      <span className="flex shrink-0 items-center gap-3">
                        <span className="font-medium">{formatMoney(amount)}</span>
                        <button
                          type="button"
                          className="text-xs font-semibold underline"
                          onClick={() =>
                            setParticipantRefund({
                              bookingId: p.booking_id!,
                              name: p.client_name ?? t(`${gv}.participant`),
                              maxAmount: amount,
                            })
                          }
                        >
                          {t(`${gv}.refund`)}
                        </button>
                      </span>
                    </li>
                  ))}
                </ul>
              </BookingSectionCard>
            ) : null}

            {canProcessPayments && booking.status !== "cancelled" && outstanding > 0 ? (
              <BookingSectionCard id="group-collect-payment">
                <BookingSectionLabel className="mb-2">{t(`${gv}.collectPayment`)}</BookingSectionLabel>
                {!hasLinkedBookings ? (
                  <p className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-xl p-3">
                    {t(`${gv}.linkBookingsFirst`)}
                  </p>
                ) : (
                  <div className="flex flex-col gap-2">
                    {entityInFlight && firstOpenTerminal ? (
                      <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
                        <p>
                          {gb("openTerminalBannerBody", {
                            amount: formatMoney(firstOpenTerminal.amount),
                          })}
                        </p>
                        <div className="mt-2 flex flex-wrap gap-2">
                          <BookingActionButton
                            size="sm"
                            fullWidth={false}
                            onClick={() => setCardMachineOpen(true)}
                          >
                            {gb("resumeOpenCharge")}
                          </BookingActionButton>
                          <BookingActionButton
                            size="sm"
                            fullWidth={false}
                            variant="outline"
                            onClick={() => void handleCancelOpenTerminalPayment()}
                          >
                            {gb("cancelOpenCharge")}
                          </BookingActionButton>
                        </div>
                      </div>
                    ) : null}
                    <PaycloudCollectButton
                      amount={firstOpenTerminal?.amount ?? outstanding}
                      currency={booking.currency ?? "ZAR"}
                      context="group_booking"
                      entityInFlight={entityInFlight}
                      onClick={() => setCardMachineOpen(true)}
                      className="w-full justify-center min-h-[44px]"
                      size="default"
                    />
                    {(
                      [
                        ["cash", t(`${gv}.markPaidCash`)] as [RecordPaymentMethod, string],
                        ...(manualCardEnabled
                          ? ([["card", manualCardCollectOptionLabel()]] as [RecordPaymentMethod, string][])
                          : []),
                        ["bank_transfer", t(`${gv}.bankTransfer`)] as [RecordPaymentMethod, string],
                        ["other", t(`${gv}.other`)] as [RecordPaymentMethod, string],
                      ]
                    ).map(([method, label]) => (
                      <BookingActionButton
                        key={method}
                        variant="outline"
                        onClick={() => {
                          setRecordPaymentReference("");
                          setRecordPaymentConfirm({ method });
                        }}
                      >
                        {label}
                      </BookingActionButton>
                    ))}
                    {paystackEnabled ? (
                      <BookingActionButton variant="outline" onClick={() => setPaystackOpen(true)}>
                        {t(`${gv}.paystackTerminal`)}
                      </BookingActionButton>
                    ) : null}
                  </div>
                )}
              </BookingSectionCard>
            ) : null}

            <BookingSectionCard>
              <BookingSectionLabel className="mb-3 flex items-center gap-1.5">
                <Users className="h-4 w-4" />
                {t(`${gv}.participants`, { count: participants.length })}
              </BookingSectionLabel>
              {participants.length === 0 ? (
                <p className="text-sm text-gray-500">{t(`${gv}.noParticipants`)}</p>
              ) : (
                <ul className="space-y-3">
                  {participants.map((p) => {
                    const inactiveChild =
                      String(p.booking_status ?? "").toLowerCase() === "cancelled" ||
                      String(p.booking_status ?? "").toLowerCase() === "no_show";
                    return (
                    <li key={p.id} className="rounded-xl border border-gray-100 p-3 text-sm">
                      <div className="flex justify-between gap-2">
                        <div>
                          <p className="font-medium">{p.client_name ?? t(`${gv}.guest`)}</p>
                          <p className="text-xs text-gray-500">{p.service_name ?? "—"}</p>
                          {p.booking_status ? (
                            <div className="mt-1">
                              <BookingStatusChip status={p.booking_status} />
                            </div>
                          ) : null}
                          {(() => {
                            const share = p as {
                              share_status?: string | null;
                              share_amount_due?: number | null;
                              share_amount_paid?: number;
                            };
                            if (p.is_primary_contact || !share.share_status) return null;
                            const owed = Math.max(
                              0,
                              subtractMoney(Number(share.share_amount_due ?? 0), Number(share.share_amount_paid ?? 0)),
                            );
                            return (
                              <p
                                className={`mt-1 text-xs font-medium ${
                                  share.share_status === "paid"
                                    ? "text-green-700"
                                    : share.share_status === "cancelled"
                                      ? "text-gray-500"
                                      : "text-amber-800"
                                }`}
                              >
                                {share.share_status === "paid"
                                  ? t(`${gv}.shareStatusPaid`)
                                  : share.share_status === "cancelled"
                                    ? t(`${gv}.shareStatusCancelled`)
                                    : t(`${gv}.shareStatusPending`, { amount: formatMoney(owed) })}
                              </p>
                            );
                          })()}
                        </div>
                        {p.price != null ? (
                          <span className="font-semibold">{formatMoney(Number(p.price))}</span>
                        ) : null}
                      </div>
                      <div className="mt-2 flex flex-wrap gap-2">
                        {canEdit && booking.status !== "cancelled" && canResendGuestPayLink(p) ? (
                          <button
                            type="button"
                            className="text-xs font-semibold underline"
                            onClick={() => void handleResendInvite(p.id)}
                          >
                            {t(`${gv}.resendPayLink`)}
                          </button>
                        ) : null}
                        {canEdit && (started || canStart) && !isFinal && !inactiveChild && !p.checked_in ? (
                          <button type="button" className="text-xs font-semibold underline" onClick={() => void handleCheckIn(p.id)}>
                            {t(`${gv}.checkIn`)}
                          </button>
                        ) : null}
                        {canEdit && started && !inactiveChild && p.checked_in && !p.checked_out ? (
                          <button type="button" className="text-xs font-semibold underline" onClick={() => void handleCheckOut(p.id)}>
                            {t(`${gv}.checkOut`)}
                          </button>
                        ) : null}
                        {p.booking_id ? (
                          <>
                            <button
                              type="button"
                              className="text-xs font-semibold underline"
                              onClick={() =>
                                openViewMode({
                                  id: p.booking_id!,
                                  booking_id: p.booking_id!,
                                  client_name: p.client_name ?? t(`${gv}.participant`),
                                  service_name: p.service_name ?? t(`${gv}.serviceFallback`),
                                  status: (p.booking_status ?? "booked") as "booked",
                                  scheduled_date: "",
                                  scheduled_time: "",
                                  price: Number(p.price ?? 0),
                                  created_by: "",
                                  created_date: new Date().toISOString(),
                                } as Parameters<typeof openViewMode>[0])
                              }
                            >
                              {t(`${gv}.openBooking`)}
                            </button>
                            {canIssueRefunds && participantMaxRefundable(p) > 0.01 ? (
                              <DropdownMenu>
                                <DropdownMenuTrigger asChild>
                                  <button
                                    type="button"
                                    data-testid="group-participant-more"
                                    className="inline-flex items-center gap-1 text-xs font-semibold text-gray-700"
                                    aria-label={t("provider.mobile.screens.groupBookings.moreActionsA11y")}
                                  >
                                    <MoreHorizontal className="h-3.5 w-3.5" />
                                    {t("provider.mobile.screens.groupBookings.moreActionsTitle")}
                                  </button>
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end">
                                  <DropdownMenuItem
                                    data-testid="group-participant-refund"
                                    className="text-amber-900"
                                    onClick={() =>
                                      setParticipantRefund({
                                        bookingId: p.booking_id!,
                                        name: p.client_name ?? t(`${gv}.participant`),
                                        maxAmount: participantMaxRefundable(p),
                                      })
                                    }
                                  >
                                    {t(`${gv}.refund`)}
                                  </DropdownMenuItem>
                                </DropdownMenuContent>
                              </DropdownMenu>
                            ) : null}
                          </>
                        ) : null}
                      </div>
                    </li>
                    );
                  })}
                </ul>
              )}
            </BookingSectionCard>

            {canCancel && booking.status !== "cancelled" && !isFinal ? (
              <BookingActionButton variant="outline" onClick={() => setCancelOpen(true)}>
                {t(`${gv}.cancelGroup`)}
              </BookingActionButton>
            ) : null}
          </div>
        ) : null}
      </BookingBottomSheet>

      {booking ? (
        <CardMachineCollectDialog
          open={cardMachineOpen}
          onOpenChange={setCardMachineOpen}
          amount={outstanding}
          autoStart
          entity={{
            entityType: "group_booking",
            entityId: normalizeGroupBookingId(booking.id),
            groupBookingId: normalizeGroupBookingId(booking.id),
            bookingLocationId: booking.location_id ?? null,
          }}
          tipIncludedInAmount={paycloudTipIncludedInChargeAmount(
            Number((booking as { tip_amount?: number | null }).tip_amount ?? 0),
          )}
          onSuccess={() => {
            setCardMachineOpen(false);
            void load();
            onRefresh?.();
          }}
        />
      ) : null}

      {booking && paystackOpen ? (
        <GroupPaystackTerminalSheet
          open={paystackOpen}
          onOpenChange={setPaystackOpen}
          groupBookingId={normalizeGroupBookingId(booking.id)}
          expectedAmount={outstanding}
        />
      ) : null}

      <AlertDialog open={cancelOpen} onOpenChange={setCancelOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t(`${gv}.cancelTitle`)}</AlertDialogTitle>
            <AlertDialogDescription>
              {t(`${gv}.cancelDescription`)}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t(`${gv}.keep`)}</AlertDialogCancel>
            <AlertDialogAction onClick={() => void handleCancel()}>{t(`${gv}.cancelBooking`)}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!recordPaymentConfirm} onOpenChange={(next) => !next && setRecordPaymentConfirm(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t(`${gv}.recordPaymentTitle`)}</AlertDialogTitle>
            <AlertDialogDescription>
              {outstanding > 0
                ? t(`${gv}.recordPaymentBodyWithAmount`, {
                    method: ({
                      cash: t(`${gv}.methodCash`),
                      card: t(`${gv}.methodCard`),
                      bank_transfer: t(`${gv}.methodBankTransfer`),
                      other: t(`${gv}.methodOther`),
                    } as Record<string, string>)[recordPaymentConfirm?.method ?? ""] ??
                      recordPaymentConfirm?.method.replace("_", " "),
                    amount: formatMoney(outstanding),
                  })
                : t(`${gv}.recordPaymentBody`, {
                    method: ({
                      cash: t(`${gv}.methodCash`),
                      card: t(`${gv}.methodCard`),
                      bank_transfer: t(`${gv}.methodBankTransfer`),
                      other: t(`${gv}.methodOther`),
                    } as Record<string, string>)[recordPaymentConfirm?.method ?? ""] ??
                      recordPaymentConfirm?.method.replace("_", " "),
                  })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {recordPaymentConfirm?.method === "card" ? (
            <div className="py-2">
              <label className="text-sm font-medium mb-1 block" htmlFor="group-record-ref">
                {t("web.provider.bookings.detail.dialogs.enterReference")}
              </label>
              <Input
                id="group-record-ref"
                value={recordPaymentReference}
                onChange={(e) => setRecordPaymentReference(e.target.value)}
                className="rounded-xl min-h-[44px]"
                placeholder={t("web.provider.bookings.detail.dialogs.enterReference")}
              />
            </div>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel>{t(`${gv}.cancel`)}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (recordPaymentConfirm) {
                  void handleRecordPayment(recordPaymentConfirm.method);
                }
              }}
            >
              {t(`${gv}.recordPayment`)}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={!!entityInFlightRetry} onOpenChange={(next) => !next && setEntityInFlightRetry(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{gb("entityInFlightTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {gb("cancelOpenChargeAndRecord")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{gb("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                if (entityInFlightRetry) {
                  void handleRecordPayment(entityInFlightRetry.method, { cancelOpenTerminal: true });
                }
              }}
            >
              {gb("cancelOpenChargeAndRecord")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={completeOutstandingPrompt} onOpenChange={setCompleteOutstandingPrompt}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{gb("outstandingBalanceTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {gb("outstandingBalanceBody", { amount: formatMoney(outstanding) })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{gb("cancel")}</AlertDialogCancel>
            {canCompleteWithUnpaid ? (
              <AlertDialogAction
                onClick={() => {
                  setCompleteOutstandingPrompt(false);
                  setUnpaidCompleteOpen(true);
                }}
              >
                {gb("completeAnyway")}
              </AlertDialogAction>
            ) : null}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={unpaidCompleteOpen} onOpenChange={setUnpaidCompleteOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{gb("unpaidCompleteReasonTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{gb("unpaidCompleteReasonRequired")}</AlertDialogDescription>
          </AlertDialogHeader>
          <Textarea
            value={unpaidCompleteReason}
            onChange={(e) => setUnpaidCompleteReason(e.target.value)}
            rows={3}
            className="rounded-xl"
          />
          <AlertDialogFooter>
            <AlertDialogCancel>{gb("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const trimmed = unpaidCompleteReason.trim();
                if (!trimmed) {
                  toast.error(gb("unpaidCompleteReasonRequired"));
                  return;
                }
                setUnpaidCompleteOpen(false);
                setUnpaidCompleteReason("");
                void postCompleteService({ allow_unpaid: true, unpaid_reason: trimmed });
              }}
            >
              {gb("completeAnyway")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog
        open={completionBlocker?.code === "FULLY_REFUNDED"}
        onOpenChange={(next) => !next && setCompletionBlocker(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{gb("fullyRefundedTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{completionBlocker?.message}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{gb("cancel")}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setCompletionBlocker(null);
                setCancelOpen(true);
              }}
            >
              {gb("cancelBooking")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {participantRefund ? (
        <ParticipantRefundSheet
          open={Boolean(participantRefund)}
          onOpenChange={(next) => !next && setParticipantRefund(null)}
          bookingId={participantRefund.bookingId}
          participantName={participantRefund.name}
          maxAmount={participantRefund.maxAmount}
          onSuccess={() => {
            setParticipantRefund(null);
            void load();
            onRefresh?.();
          }}
        />
      ) : null}
    </>
  );
}
