"use client";

import { useTranslation } from "@beautonomi/i18n";
import { AlertTriangle, CreditCard, Link2 } from "lucide-react";
import { computeDepositDue, isAwaitingDeposit } from "@beautonomi/utils";
import { useProviderMoneyFormat } from "@/hooks/use-provider-money-format";
import type { Appointment } from "@/lib/provider-portal/types";
import { BookingActionButton } from "../ui";
import { formatInTimeZone } from "date-fns-tz";
import { usePermissions } from "@/hooks/usePermissions";

type BookingDepositHoldBannerProps = {
  appointment: Appointment;
  outstanding: number;
  onCollectPayment?: () => void;
  onResendLink?: () => void;
  onConfirmAnyway?: () => void;
  confirmAnywayLoading?: boolean;
};

export function BookingDepositHoldBanner({
  appointment,
  outstanding,
  onCollectPayment,
  onResendLink,
  onConfirmAnyway,
  confirmAnywayLoading,
}: BookingDepositHoldBannerProps) {
  const { t } = useTranslation();
  const { format: formatMoney, currency } = useProviderMoneyFormat();
  const { hasPermission, isOwner } = usePermissions();
  const canProcessPayments = isOwner || hasPermission("process_payments");
  const raw = appointment as unknown as Record<string, unknown>;
  const dbStatus = String(raw.db_status ?? appointment.db_status ?? appointment.status ?? "");
  const depositDueAt = (raw.deposit_due_at as string | null | undefined) ?? null;
  if (!isAwaitingDeposit({ status: dbStatus, deposit_due_at: depositDueAt })) return null;

  const totalPaid = Number(raw.total_paid ?? 0);
  const totalRefunded = Number(raw.total_refunded ?? 0);
  const walletPaid = Number(raw.wallet_amount ?? 0);
  const giftPaid = Number(raw.gift_card_amount ?? 0);
  const covered = Math.max(
    Math.max(0, totalPaid - totalRefunded),
    walletPaid + giftPaid,
  );
  const depositDue = computeDepositDue({
    paymentOption: raw.payment_option as string | null | undefined,
    depositRequired: Boolean(raw.deposit_required),
    depositAmount: Number(raw.deposit_amount ?? 0),
    covered,
    outstanding,
    currency,
  });
  if (depositDue <= 0.01) return null;

  const tz = String(raw.provider_timezone ?? "Africa/Johannesburg");
  const deadlineLabel =
    depositDueAt && !Number.isNaN(new Date(depositDueAt).getTime())
      ? formatInTimeZone(new Date(depositDueAt), tz, "EEE d MMM, HH:mm")
      : t("web.provider.bookings.detail.depositHold.deadlineFallback");

  return (
    <div
      className="rounded-xl border border-amber-200 bg-amber-50/90 p-4 space-y-3"
      data-testid="booking-deposit-hold-banner"
    >
      <div className="flex gap-2">
        <AlertTriangle className="h-5 w-5 text-amber-600 shrink-0 mt-0.5" aria-hidden />
        <div className="min-w-0 space-y-1">
          <p className="font-semibold text-amber-950">
            {t("web.provider.bookings.detail.depositHold.title", {
              amount: formatMoney(depositDue),
              deadline: deadlineLabel,
            })}
          </p>
          <p className="text-sm text-amber-900/90">
            {t("web.provider.bookings.detail.depositHold.body", {
              balance: formatMoney(Math.max(0, outstanding - depositDue)),
            })}
          </p>
          <p className="text-xs text-amber-800/80">
            {t("web.provider.bookings.detail.depositHold.confirmAnywayNote")}
          </p>
        </div>
      </div>
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
        {onResendLink && canProcessPayments ? (
          <BookingActionButton variant="outline" className="min-h-[44px]" onClick={onResendLink}>
            <Link2 className="me-2 h-4 w-4" />
            {t("web.provider.bookings.detail.depositHold.resendLink")}
          </BookingActionButton>
        ) : null}
        {onCollectPayment && canProcessPayments ? (
          <BookingActionButton variant="outline" className="min-h-[44px]" onClick={onCollectPayment}>
            <CreditCard className="me-2 h-4 w-4" />
            {t("web.provider.bookings.detail.depositHold.takePayment")}
          </BookingActionButton>
        ) : null}
        {onConfirmAnyway ? (
          <BookingActionButton
            className="min-h-[44px]"
            disabled={confirmAnywayLoading}
            onClick={onConfirmAnyway}
          >
            {t("web.provider.bookings.detail.depositHold.confirmAnyway")}
          </BookingActionButton>
        ) : null}
      </div>
    </div>
  );
}