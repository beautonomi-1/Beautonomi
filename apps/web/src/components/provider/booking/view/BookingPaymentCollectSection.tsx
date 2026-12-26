"use client";

import { useTranslation } from "@beautonomi/i18n";

import { useCallback, useEffect, useMemo, useState } from "react";
import { CreditCard, Banknote, Link2 } from "lucide-react";
import dynamic from "next/dynamic";
import { toast } from "sonner";
import { useFeatureFlag } from "@/providers/ConfigBundleProvider";
import { FEATURE_FLAG_KEYS } from "@/lib/server/feature-flag-keys";
import { manualCardCollectOptionLabel, roundCurrency } from "@beautonomi/utils";
import { usePaycloudCollectReady } from "@/hooks/usePaycloudCollectReady";
import { usePermissions } from "@/hooks/usePermissions";
import { inferBookingCollectContext } from "@/lib/payments/paycloud-collect-cta";
import { computePaycloudBookingChargeAmount, paycloudTipIncludedInChargeAmount } from "@/lib/payments/paycloud-booking-charge";
import { computeBookingOutstandingDisplay } from "@/lib/bookings/display-invariants";
import { fetcher, FetchError } from "@/lib/http/fetcher";
import type { Appointment } from "@/lib/provider-portal/types";
import { PaycloudCollectButton } from "@/components/provider-portal/PaycloudCollectButton";
import { BookingSectionCard, BookingSectionLabel, BookingActionButton } from "../ui";
import { PermissionGateInline } from "../scenario/PermissionGateInline";
import { PaystackTerminalCollectDialog } from "./PaystackTerminalCollectDialog";
import { BookingSendPaymentLinkDialog } from "./BookingSendPaymentLinkDialog";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";

const CardMachineCollectDialog = dynamic(
  () =>
    import("@/components/provider-portal/CardMachineCollectDialog").then((m) => ({
      default: m.CardMachineCollectDialog,
    })),
  { ssr: false },
);

interface BookingPaymentCollectSectionProps {
  appointment: Appointment;
  onUpdated?: () => void;
  initialOpenYoco?: boolean;
  initialOpenPaycloud?: boolean;
  initialOpenPaystack?: boolean;
}

export function BookingPaymentCollectSection({
  appointment,
  onUpdated,
  initialOpenYoco = false,
  initialOpenPaycloud = false,
  initialOpenPaystack = false,
}: BookingPaymentCollectSectionProps) {
  const { t } = useTranslation();
  const yocoEnabled = useFeatureFlag("payment_yoco");
  const paycloudEnabled = useFeatureFlag("payment_paycloud");
  const paystackEnabled = useFeatureFlag("payment_paystack_virtual_terminal");
  const paymentLinkEnabled = useFeatureFlag("payment_link");
  const manualCardEnabled = useFeatureFlag(FEATURE_FLAG_KEYS.PAYMENT_MANUAL_CARD);
  const { terminals } = usePaycloudCollectReady();
  const { hasPermission, isOwner } = usePermissions();
  const canProcessPayments = isOwner || hasPermission("process_payments");

  const [cardMachineOpen, setCardMachineOpen] = useState(
    initialOpenPaycloud || initialOpenYoco,
  );
  const [paystackOpen, setPaystackOpen] = useState(initialOpenPaystack);
  const [paystackReady, setPaystackReady] = useState(false);
  const [markingCash, setMarkingCash] = useState(false);
  const [markingCard, setMarkingCard] = useState(false);
  const [paymentLinkOpen, setPaymentLinkOpen] = useState(false);

  useEffect(() => {
    if (!paystackEnabled) return;
    let cancelled = false;
    fetcher
      .get<{
        data?: {
          paystackTerminal?: { selectable?: boolean; isEnabled?: boolean; activeTerminalCount?: number };
        };
      }>("/api/provider/settings/payments")
      .then((response) => {
        const terminal = response.data?.paystackTerminal;
        const ready =
          terminal?.selectable ??
          Boolean(terminal?.isEnabled && (terminal.activeTerminalCount ?? 0) > 0);
        if (!cancelled) setPaystackReady(ready);
      })
      .catch(() => {
        if (!cancelled) setPaystackReady(false);
      });
    return () => {
      cancelled = true;
    };
  }, [paystackEnabled]);

  const raw = appointment as unknown as Record<string, unknown>;

  const { outstanding, chargeAmount, depositAmount, fullOutstanding, paycloudContext } =
    useMemo(() => {
      const unpaidAdditional = Number(raw.unpaid_additional_charges ?? 0);
      const pendingWalletGift = Math.max(0, Number(raw.pending_wallet_gift_amount ?? 0));
      const outstandingDisplay = computeBookingOutstandingDisplay({
        totalAmount: Number(appointment.total_amount ?? appointment.price ?? 0),
        totalPaid: Number(raw.total_paid ?? 0),
        totalRefunded: Number(raw.total_refunded ?? 0),
        walletAmount: Number(raw.wallet_amount ?? 0),
        giftCardAmount: Number(raw.gift_card_amount ?? 0),
        unpaidAdditionalCharges: unpaidAdditional,
        paymentStatus: appointment.payment_status,
        pendingWalletGiftAmount: pendingWalletGift,
      });
      const charge = computePaycloudBookingChargeAmount({
        outstanding: outstandingDisplay,
        depositRequired: Boolean(raw.deposit_required),
        depositAmount: Number(raw.deposit_amount ?? 0),
        totalPaid: Number(raw.total_paid ?? 0),
        unpaidAdditionalCharges: unpaidAdditional,
        pendingWalletGiftAmount: pendingWalletGift,
      });
      const context = inferBookingCollectContext({
        totalAmount: Number(appointment.total_amount ?? 0),
        totalPaid: Number(raw.total_paid ?? 0),
        unpaidAdditionalCharges: unpaidAdditional,
        outstanding: outstandingDisplay,
      });
      return {
        outstanding: outstandingDisplay,
        chargeAmount: roundCurrency(charge.chargeAmount),
        depositAmount: charge.depositAmount,
        fullOutstanding: charge.fullOutstanding,
        paycloudContext: context,
      };
    }, [appointment, raw]);

  const customerEmail =
    (raw.customer_email as string | undefined) ?? appointment.client_email ?? null;
  const customerPhone =
    (raw.customer_phone as string | undefined) ?? appointment.client_phone ?? null;
  const canSendPaymentLink =
    paymentLinkEnabled &&
    outstanding > 0 &&
    appointment.status !== "cancelled" &&
    !!(customerEmail || customerPhone);

  const handlePaid = useCallback(() => {
    onUpdated?.();
  }, [onUpdated]);

  const handleMarkPaid = async (method: "cash" | "card") => {
    const amount = chargeAmount > 0 ? chargeAmount : roundCurrency(outstanding);
    if (amount <= 0) {
      toast.error(t("web.provider.bookings.detail.toast.noBalance"));
      return;
    }
    const setBusy = method === "cash" ? setMarkingCash : setMarkingCard;
    setBusy(true);
    try {
      await fetcher.post(`/api/provider/bookings/${appointment.id}/mark-paid`, {
        payment_method: method,
        amount,
        settle_additional_charges: true,
      });
      toast.success(t("web.provider.bookings.detail.toast.markedPaid"));
      onUpdated?.();
    } catch (err) {
      toast.error(err instanceof FetchError ? err.message : t("web.provider.bookings.detail.toast.markPaidFailed"));
    } finally {
      setBusy(false);
    }
  };

  if (outstanding <= 0) return null;

  const terminalAmount = chargeAmount > 0 ? chargeAmount : outstanding;
  const paycloudInFlight = (terminals?.inFlight ?? 0) > 0;
  const cardMachineEnabled = yocoEnabled || paycloudEnabled;

  return (
    <PermissionGateInline allowed={canProcessPayments} message={t("web.provider.bookings.detail.toast.permissionToCollect")}>
      <BookingSectionCard data-testid="booking-collect-payment">
        <BookingSectionLabel className="mb-3 flex items-center gap-1.5">
          <CreditCard className="h-4 w-4" />
          {t("web.provider.bookings.detail.paymentCollect.title")}
        </BookingSectionLabel>
        {depositAmount != null && depositAmount > 0 ? (
          <p className="text-xs text-gray-600 mb-2">
            {t("web.provider.bookings.detail.paymentCollect.depositDueNow", { deposit: depositAmount.toFixed(2), outstanding: fullOutstanding.toFixed(2) })}
          </p>
        ) : null}
        <div className="flex flex-col gap-2">
          {cardMachineEnabled ? (
            paycloudEnabled && paycloudInFlight ? (
              <PaycloudCollectButton
                amount={terminalAmount}
                currency={appointment.currency || LAST_RESORT_CURRENCY}
                context={paycloudContext}
                inFlight={paycloudInFlight}
                depositAmount={depositAmount}
                fullOutstanding={fullOutstanding}
                onClick={() => {
                  if (terminalAmount <= 0) {
                    toast.error(t("web.provider.bookings.detail.toast.noBalanceCollect"));
                    return;
                  }
                  setCardMachineOpen(true);
                }}
                className="w-full justify-center min-h-[44px]"
                size="default"
              />
            ) : (
              <BookingActionButton
                variant="outline"
                className="w-full justify-center min-h-[44px]"
                onClick={() => {
                  if (terminalAmount <= 0) {
                    toast.error(t("web.provider.bookings.detail.toast.noBalanceCollect"));
                    return;
                  }
                  setCardMachineOpen(true);
                }}
              >
                {t("web.provider.bookings.detail.paymentCollect.cardMachine", {
                  amount: terminalAmount.toFixed(2),
                })}
              </BookingActionButton>
            )
          ) : null}
          {paystackEnabled && paystackReady ? (
            <BookingActionButton variant="outline" onClick={() => setPaystackOpen(true)}>
              {t("web.provider.bookings.detail.paymentCollect.paystackTerminal")}
            </BookingActionButton>
          ) : null}
          <BookingActionButton
            variant="outline"
            disabled={markingCash}
            onClick={() => void handleMarkPaid("cash")}
          >
            <Banknote className="me-2 h-4 w-4" />
            {markingCash ? t("web.provider.bookings.detail.paymentCollect.recording") : t("web.provider.bookings.detail.paymentCollect.markPaidCash", { amount: terminalAmount.toFixed(2) })}
          </BookingActionButton>
          {manualCardEnabled ? (
            <BookingActionButton
              variant="outline"
              disabled={markingCard}
              onClick={() => void handleMarkPaid("card")}
            >
              <CreditCard className="me-2 h-4 w-4" />
              {markingCard ? t("web.provider.bookings.detail.paymentCollect.recording") : `${manualCardCollectOptionLabel()} · ${terminalAmount.toFixed(2)}`}
            </BookingActionButton>
          ) : null}
          {canSendPaymentLink ? (
            <BookingActionButton variant="outline" onClick={() => setPaymentLinkOpen(true)}>
              <Link2 className="me-2 h-4 w-4" />
              {t("web.provider.bookings.detail.paymentCollect.sendPaymentLink")}
            </BookingActionButton>
          ) : null}
        </div>

        {cardMachineEnabled ? (
          <CardMachineCollectDialog
            open={cardMachineOpen}
            onOpenChange={setCardMachineOpen}
            amount={terminalAmount}
            tipIncludedInAmount={paycloudTipIncludedInChargeAmount(Number(raw.tip_amount ?? 0))}
            initialProvider={
              initialOpenYoco ? "yoco" : initialOpenPaycloud ? "paycloud" : undefined
            }
            entity={{
              entityType: "booking",
              entityId: appointment.id,
              bookingId: appointment.id,
              bookingLocationId: appointment.location_id ?? null,
            }}
            onSuccess={handlePaid}
          />
        ) : null}

        <PaystackTerminalCollectDialog
          open={paystackOpen}
          onOpenChange={setPaystackOpen}
          appointment={appointment}
          onSuccess={handlePaid}
        />

        <BookingSendPaymentLinkDialog
          open={paymentLinkOpen}
          onOpenChange={setPaymentLinkOpen}
          bookingId={appointment.id}
          customerEmail={customerEmail}
          customerPhone={customerPhone}
          onSuccess={handlePaid}
        />
      </BookingSectionCard>
    </PermissionGateInline>
  );
}
