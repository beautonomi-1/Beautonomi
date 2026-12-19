"use client";

import { isChargeOutstanding } from "@/lib/bookings/charge-outstanding";
import { useTranslation } from "@beautonomi/i18n";

import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";

import React from "react";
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
import { ScrollArea } from "@/components/ui/scroll-area";
import { MessageCircle, Phone, Copy, X } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { addMoney, getDefaultMoneyLocale } from "@beautonomi/utils";
import { computeBookingOutstandingDisplay } from "@/lib/bookings/display-invariants";
import type { FrontDeskBooking } from "@/lib/front-desk/types";
import { copyTextToClipboard } from "@/lib/browser/clipboard";
import { WorkflowStepper } from "./WorkflowStepper";
import { PaymentActions } from "./PaymentActions";
import {
  checkInBooking,
  arriveAtHome,
  startService,
  markReadyToPay,
  completeBooking,
  cancelBooking,
} from "@/lib/front-desk/actions";
import { useConfigBundle } from "@/providers/ConfigBundleProvider";
import { fetcher } from "@/lib/http/fetcher";
import { usePermissions } from "@/hooks/usePermissions";
import { BookingCompleteConfirmDialog } from "@/components/provider/booking/view/BookingCompleteConfirmDialog";

const BADGE_PILLS: Record<string, string> = {
  late: "bg-red-50/90 text-red-900/90",
  arriving: "bg-blue-50/90 text-blue-900/80",
  checked_in: "bg-emerald-50/90 text-emerald-900/85",
  in_service: "bg-slate-100/90 text-slate-800",
  ready_to_pay: "bg-amber-50/90 text-amber-900/90",
  completed: "bg-emerald-50/90 text-emerald-800",
  cancelled: "bg-red-50/90 text-red-800",
  confirmed: "bg-slate-100/80 text-slate-700",
};

const BADGE_KEY: Record<string, string> = {
  needs_confirmation: "web.provider.frontDesk.confirmFirst",
  late: "web.provider.frontDesk.badgeLate",
  arriving: "web.provider.frontDesk.badgeArriving",
  checked_in: "web.provider.frontDesk.badgeCheckedIn",
  in_service: "web.provider.frontDesk.badgeInService",
  ready_to_pay: "web.provider.frontDesk.badgeReadyToPay",
  completed: "web.provider.frontDesk.badgeCompleted",
  cancelled: "web.provider.frontDesk.badgeCancelled",
  confirmed: "web.provider.frontDesk.badgeConfirmed",
};

export interface CompleteRequestRatingPayload {
  bookingId: string;
  customerName: string;
  locationId?: string | null;
  locationName?: string | null;
}

interface ActionPanelProps {
  booking: FrontDeskBooking;
  onClose: () => void;
  onActionComplete: () => void;
  /** Call when booking is completed so parent can show required customer rating dialog */
  onCompleteRequestRating?: (payload: CompleteRequestRatingPayload) => void;
}

export function ActionPanel({ booking, onClose, onActionComplete, onCompleteRequestRating }: ActionPanelProps) {
  const { bundle } = useConfigBundle();
  const { t } = useTranslation();
  const [cancelConfirmOpen, setCancelConfirmOpen] = React.useState(false);
  const [cancelPreview, setCancelPreview] = React.useState<{
    allowed?: boolean;
    reason?: string;
    expected_cancellation_fee?: number;
    expected_wallet_refund?: number;
    in_person_refund_due?: number;
  } | null>(null);
  const [cancelPreviewLoading, setCancelPreviewLoading] = React.useState(false);
  const tenantCurrency = bundle?.meta?.tenant_region?.default_currency ?? LAST_RESORT_CURRENCY;
  const customer = (booking as any).customers || {};
  const phone = customer.phone || customer.phone_number || "";
  const badge = booking.operationalBadge || "confirmed";
  const locationType = (booking as any).location_type as string | undefined;
  const isAtHome = locationType === "at_home";
  const unpaidAdditionalCharges = Array.isArray((booking as any).additional_charges)
    ? (booking as any).additional_charges
        .filter((charge: any) => isChargeOutstanding(charge?.status))
        .reduce((sum: number, charge: any) => addMoney(sum, Number(charge?.amount || 0)), 0)
    : 0;
  const folioTotal = addMoney(Number(booking.total_amount || 0), unpaidAdditionalCharges);
  const outstandingBalance = computeBookingOutstandingDisplay({
    totalAmount: Number(booking.total_amount || 0),
    totalPaid: Number((booking as any).total_paid || 0),
    totalRefunded: Number((booking as any).total_refunded || 0),
    walletAmount: Number((booking as any).wallet_amount || 0),
    giftCardAmount: Number((booking as any).gift_card_amount || 0),
    unpaidAdditionalCharges,
    paymentStatus: (booking as any).payment_status,
    pendingWalletGiftAmount: Number((booking as any).pending_wallet_gift_amount ?? 0),
  });

  const handleCopyPhone = async () => {
    if (phone) {
      const copied = await copyTextToClipboard(phone);
      if (copied) {
        toast.success(t("web.provider.frontDesk.phoneCopied"));
        return;
      }
      toast.error(t("web.provider.frontDesk.copyFailed"));
    }
  };

  const handleMessage = () => {
    window.location.assign("/provider/messaging");
  };

  const runAction = async (fn: () => Promise<boolean>, opts?: { afterComplete?: () => void }) => {
    const ok = await fn();
    if (ok) {
      onActionComplete();
      opts?.afterComplete?.();
    }
  };

  const { isOwner, isManager } = usePermissions();
  const [unpaidCompleteOpen, setUnpaidCompleteOpen] = React.useState(false);
  const [unpaidCompleteBusy, setUnpaidCompleteBusy] = React.useState(false);
  const runComplete = (unpaidReason?: string) =>
    runAction(() => completeBooking(booking.id, (booking as any).version, unpaidReason), {
      afterComplete: () =>
        onCompleteRequestRating?.({
          bookingId: booking.id,
          customerName: booking.customer_name || t("web.provider.common.customer"),
          locationId: (booking as any).location_id ?? null,
          locationName: (booking as any).location_name ?? null,
        }),
    });

  React.useEffect(() => {
    if (!cancelConfirmOpen) return;
    let cancelled = false;
    setCancelPreviewLoading(true);
    fetcher
      .get<{
        allowed?: boolean;
        reason?: string;
        expected_cancellation_fee?: number;
        expected_wallet_refund?: number;
        in_person_refund_due?: number;
      }>(`/api/provider/bookings/${booking.id}/cancel-preview?initiator=provider`)
      .then((data) => {
        if (!cancelled) setCancelPreview(data);
      })
      .catch(() => {
        if (!cancelled) setCancelPreview(null);
      })
      .finally(() => {
        if (!cancelled) setCancelPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [cancelConfirmOpen, booking.id]);

  const isReadyToPay = badge === "ready_to_pay";

  const getNextStep = (): { label: string; onClick: () => void } | null => {
    if (["completed", "cancelled"].includes(badge)) return null;
    if (badge === "ready_to_pay") return null;

    if (badge === "confirmed") {
      if (isAtHome) {
        return { label: t("web.provider.frontDesk.iveArrived"), onClick: () => runAction(() => arriveAtHome(booking.id)) };
      }
      return { label: t("web.provider.frontDesk.checkIn"), onClick: () => runAction(() => checkInBooking(booking.id, (booking as any).version)) };
    }
    if (["checked_in", "arriving", "late"].includes(badge)) {
      return { label: t("web.provider.frontDesk.startService"), onClick: () => runAction(() => startService(booking.id)) };
    }
    if (badge === "in_service") {
      return { label: t("web.provider.frontDesk.readyToPay"), onClick: () => runAction(() => markReadyToPay(booking.id)) };
    }
    return null;
  };

  const nextStep = getNextStep();

  return (
    <div className="flex flex-col h-full bg-[#FDFDFD]">
      {/* Header - Guest Folio */}
      <div className="p-8 pb-6 border-b border-[#0F172A]/[0.06] flex items-center justify-between shrink-0">
        <h3 className="font-semibold text-xl text-[#0F172A] truncate">
          {booking.customer_name || t("web.provider.frontDesk.guest")}
        </h3>
        <Button
          variant="ghost"
          size="icon"
          onClick={onClose}
          className="shrink-0 rounded-2xl text-[#0F172A]/60 hover:bg-[#0F172A]/[0.06] hover:text-[#0F172A]"
        >
          <X className="h-5 w-5" />
        </Button>
      </div>

      <ScrollArea className="flex-1">
        <div className="p-8 space-y-8">
          {/* Status + Meta */}
          <div className="flex flex-wrap gap-3 items-center">
            {phone && (
              <span className="flex items-center gap-1.5 text-sm text-[#0F172A]/70">
                <Phone className="h-4 w-4" />
                {phone}
              </span>
            )}
            <span className="text-sm text-[#0F172A]/60">#{booking.booking_number}</span>
            <span
              className={cn(
                "px-2.5 py-1 rounded-full font-black text-[9px] uppercase tracking-widest",
                BADGE_PILLS[badge] || BADGE_PILLS.confirmed
              )}
            >
              {BADGE_KEY[badge] ? t(BADGE_KEY[badge]) : badge.replace(/_/g, " ")}
            </span>
          </div>

          <WorkflowStepper currentBadge={badge} />

          {/* Guest Folio - Receipt-style transaction summary */}
          <div className="rounded-[2.5rem] border border-[#0F172A]/[0.08] bg-white/80 p-6 space-y-4 shadow-sm">
            <p className="text-[9px] font-black tracking-widest uppercase text-[#0F172A]/50">
              {t("web.provider.frontDesk.guestFolio")}
            </p>
            <div className="space-y-3">
              {(booking.services || []).map((s: any, i: number) => (
                <div key={i} className="flex justify-between text-sm">
                  <span className="text-[#0F172A]/80">
                    {s.offering_name || s.service_name || t("web.provider.common.service")}
                    {s.staff_name && ` · ${s.staff_name}`}
                    {s.duration_minutes && ` · ${t("web.provider.frontDesk.durationMin", { minutes: s.duration_minutes })}`}
                  </span>
                </div>
              ))}
            </div>
            <p className="text-sm text-[#0F172A]/60">
              {new Date(booking.scheduled_at).toLocaleString(getDefaultMoneyLocale(), {
                weekday: "short",
                month: "short",
                day: "numeric",
                hour: "2-digit",
                minute: "2-digit",
              })}
            </p>
            {booking.location_name && (
              <p className="text-sm text-[#0F172A]/55">{booking.location_name}</p>
            )}
            <div className="pt-4 border-t border-[#0F172A]/[0.08]">
              <div className="flex justify-between items-baseline">
                <span className="text-sm text-[#0F172A]/60">
                  {unpaidAdditionalCharges > 0 ? t("web.provider.frontDesk.totalInclCharges") : t("web.provider.frontDesk.total")}
                </span>
                <span className="text-lg font-semibold text-[#0F172A]">
                  {booking.currency} {folioTotal.toFixed(2)}
                </span>
              </div>
            </div>
          </div>

          {/* Quick actions */}
          <div>
            <p className="text-[9px] font-black uppercase tracking-widest text-[#0F172A]/50 mb-3">
              {t("web.provider.frontDesk.quickActions")}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                className="gap-2 rounded-2xl border-[#0F172A]/12 hover:bg-[#0F172A]/[0.04]"
                onClick={handleMessage}
              >
                <MessageCircle className="h-4 w-4" />
                {t("web.provider.frontDesk.message")}
              </Button>
              {phone && (
                <Button
                  variant="outline"
                  size="sm"
                  className="gap-2 rounded-2xl border-[#0F172A]/12 hover:bg-[#0F172A]/[0.04]"
                  onClick={handleCopyPhone}
                >
                  <Copy className="h-4 w-4" />
                  {t("web.provider.frontDesk.copyPhone")}
                </Button>
              )}
            </div>
          </div>

          {/* Payment Footer or Next Step */}
          <div>
            <p className="text-[9px] font-black uppercase tracking-widest text-[#0F172A]/50 mb-4">
              {isReadyToPay ? t("web.provider.frontDesk.payment") : t("web.provider.frontDesk.workflow")}
            </p>

            {isReadyToPay ? (
              <div className="space-y-4">
                <PaymentActions
                  bookingId={booking.id}
                  totalAmount={Number(booking.total_amount || 0)}
                  totalPaid={Number((booking as any).total_paid || 0)}
                  totalRefunded={Number((booking as any).total_refunded || 0)}
                  walletAmount={Number((booking as any).wallet_amount || 0)}
                  giftCardAmount={Number((booking as any).gift_card_amount || 0)}
                  unpaidAdditionalCharges={unpaidAdditionalCharges}
                  pendingWalletGiftAmount={Number((booking as any).pending_wallet_gift_amount ?? 0)}
                  paymentStatus={(booking as any).payment_status}
                  currency={booking.currency || tenantCurrency}
                  bookingLocationId={(booking as any).location_id ?? null}
                  tipAmount={Number((booking as any).tip_amount ?? 0)}
                  onComplete={onActionComplete}
                  variant="footer"
                />
                <Button
                  variant="outline"
                  size="sm"
                  className="w-full rounded-2xl border-[#0F172A]/12 hover:bg-[#0F172A]/[0.04] text-[#0F172A]"
                  onClick={() => {
                    if (outstandingBalance > 0) {
                      setUnpaidCompleteOpen(true);
                      return;
                    }
                    void runComplete();
                  }}
                >
                  {outstandingBalance > 0 ? t("web.provider.frontDesk.completeWithoutPayment") : t("web.provider.frontDesk.markCompleted")}
                </Button>
                {outstandingBalance > 0 ? (
                  <p className="text-[11px] font-medium leading-4 text-amber-700">
                    {t("web.provider.frontDesk.completeWithoutPaymentHint")}
                  </p>
                ) : null}
              </div>
            ) : nextStep ? (
              <Button
                size="lg"
                className="w-full h-14 rounded-[2.5rem] bg-[#0F172A] hover:bg-[#0F172A]/90 text-white font-semibold text-base shadow-lg transition-all duration-300"
                onClick={nextStep.onClick}
              >
                {nextStep.label}
              </Button>
            ) : null}
          </div>

          {/* Cancel */}
          {!["completed", "cancelled"].includes(badge) && (
            <Button
              variant="outline"
              size="sm"
              className="w-full rounded-2xl border-red-200 text-red-800 hover:bg-red-50 font-medium"
              onClick={() => setCancelConfirmOpen(true)}
            >
              {t("web.provider.frontDesk.cancelBooking")}
            </Button>
          )}
        </div>
      </ScrollArea>

      <AlertDialog open={cancelConfirmOpen} onOpenChange={setCancelConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("web.provider.frontDesk.cancelBooking")}</AlertDialogTitle>
            <AlertDialogDescription>
              {cancelPreviewLoading
                ? t("web.provider.bookings.cancelDialog.previewLoading")
                : cancelPreview?.allowed === false
                  ? cancelPreview.reason
                  : cancelPreview
                    ? `${t("web.provider.bookings.cancelDialog.previewWalletRefund", {
                        currency: tenantCurrency,
                        amount: Number(cancelPreview.expected_wallet_refund ?? 0).toFixed(2),
                      })} ${t("web.provider.bookings.cancelDialog.previewFee", {
                        currency: tenantCurrency,
                        amount: Number(cancelPreview.expected_cancellation_fee ?? 0).toFixed(2),
                      })}`
                    : "This cancel is treated as you cancelling — the customer gets a full refund of online payments."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("web.provider.common.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-red-600 hover:bg-red-700"
              disabled={cancelPreview?.allowed === false}
              onClick={() =>
                runAction(() => cancelBooking(booking.id, undefined, (booking as any).version))
              }
            >
              {t("web.provider.frontDesk.cancelBooking")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <BookingCompleteConfirmDialog
        open={unpaidCompleteOpen}
        onOpenChange={setUnpaidCompleteOpen}
        reason="outstanding"
        message={t("web.provider.frontDesk.completeWithoutPaymentHint")}
        canCompleteWithBalance={isOwner || isManager}
        busy={unpaidCompleteBusy}
        onCompleteAnyway={async (unpaidReason) => {
          setUnpaidCompleteBusy(true);
          try {
            await runComplete(unpaidReason);
            setUnpaidCompleteOpen(false);
          } finally {
            setUnpaidCompleteBusy(false);
          }
        }}
      />
    </div>
  );
}
