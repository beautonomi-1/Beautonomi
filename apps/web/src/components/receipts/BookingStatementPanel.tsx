"use client";

import { chargeStatusTone, formatMoney } from "@beautonomi/utils";
import { useTranslation } from "@beautonomi/i18n";
import { StatusPill } from "@/components/booking/StatusPill";

export type WebBookingStatement = {
  currency?: string;
  payment_state_label?: string;
  payment_state_tone?: string;
  lines?: Array<{ name: string; total: number }>;
  charges?: Array<{
    id: string;
    description: string;
    amount: number;
    status: string;
    refunded_amount?: number;
    paid_at?: string | null;
  }>;
  payments?: Array<{ label: string; amount: number; created_at?: string | null; status?: string }>;
  refunds?: Array<{ amount: number; created_at?: string | null; additional_charge_id?: string | null }>;
  totals?: {
    subtotal?: number;
    discount_total?: number;
    travel_fee?: number;
    platform_fee?: number;
    platform_fee_percentage?: number;
    tip_amount?: number;
    cancellation_fee?: number;
    booking_total?: number;
    charges_total?: number;
    gross_paid?: number;
    refunded?: number;
    net_paid?: number;
    balance_due?: number;
  };
};

function chargeLabel(status: string, t: (key: string) => string): string {
  const s = status.toLowerCase();
  if (s === "partially_refunded") return t("web.accountSettings.bookingReceipt.chargePartiallyRefunded");
  if (s === "refunded") return t("web.accountSettings.bookingReceipt.chargeRefunded");
  if (s === "paid") return t("web.accountSettings.bookingReceipt.chargePaid");
  if (s === "pending") return t("web.accountSettings.bookingReceipt.chargePending");
  if (s === "approved") return t("web.accountSettings.bookingReceipt.chargeUnpaid");
  if (s === "rejected") return t("web.accountSettings.bookingReceipt.chargeDeclined");
  return t("web.accountSettings.bookingReceipt.extraCharge");
}

export function BookingStatementPanel({
  statement,
  audience = "customer",
}: {
  statement: WebBookingStatement;
  audience?: "customer" | "provider";
}) {
  const { t } = useTranslation();
  const currency = statement.currency || "ZAR";
  const fmt = (n: number) => formatMoney(n, currency);
  const totals = statement.totals ?? {};
  const chargesTotal = Number(totals.charges_total ?? 0);
  const feePct = Number(totals.platform_fee_percentage);
  const feeLabel =
    feePct > 0
      ? audience === "provider"
        ? t("web.accountSettings.bookingReceipt.bookingProtectionProviderPct", { pct: feePct })
        : t("web.accountSettings.bookingReceipt.platformFeeWithPct", { pct: feePct })
      : audience === "provider"
        ? t("web.accountSettings.bookingReceipt.bookingProtectionProvider")
        : t("web.accountSettings.bookingReceipt.platformFee");

  return (
    <div className="space-y-2 text-sm">
      {statement.payment_state_label ? (
        <StatusPill tone={statement.payment_state_tone}>{statement.payment_state_label}</StatusPill>
      ) : null}
      {(statement.lines ?? []).map((line, i) => (
        <div key={`line-${i}`} className="flex justify-between gap-4">
          <span className="text-gray-600">{line.name}</span>
          <span className="font-medium tabular-nums">{fmt(Number(line.total))}</span>
        </div>
      ))}
      {totals.subtotal != null ? (
        <div className="flex justify-between gap-4">
          <span className="text-gray-600">{t("web.accountSettings.bookingReceipt.subtotal")}</span>
          <span className="font-medium tabular-nums">{fmt(Number(totals.subtotal))}</span>
        </div>
      ) : null}
      {Number(totals.discount_total) > 0 ? (
        <div className="flex justify-between gap-4 text-green-700">
          <span>{t("web.accountSettings.bookingReceipt.discounts")}</span>
          <span className="tabular-nums">-{fmt(Number(totals.discount_total))}</span>
        </div>
      ) : null}
      {Number(totals.travel_fee) > 0 ? (
        <div className="flex justify-between gap-4">
          <span className="text-gray-600">{t("web.accountSettings.bookingReceipt.travelFee")}</span>
          <span className="tabular-nums">{fmt(Number(totals.travel_fee))}</span>
        </div>
      ) : null}
      {Number(totals.platform_fee) > 0 ? (
        <div className="flex justify-between gap-4">
          <span className="text-gray-600">{feeLabel}</span>
          <span className="tabular-nums">{fmt(Number(totals.platform_fee))}</span>
        </div>
      ) : null}
      {Number(totals.tip_amount) > 0 ? (
        <div className="flex justify-between gap-4">
          <span className="text-gray-600">{t("web.accountSettings.bookingReceipt.tip")}</span>
          <span className="tabular-nums">{fmt(Number(totals.tip_amount))}</span>
        </div>
      ) : null}
      {Number(totals.cancellation_fee) > 0 ? (
        <div className="flex justify-between gap-4">
          <span className="text-gray-600">{t("web.accountSettings.bookingReceipt.cancellationFeeRetained")}</span>
          <span className="tabular-nums">{fmt(Number(totals.cancellation_fee))}</span>
        </div>
      ) : null}
      <div className="flex justify-between gap-4 border-t pt-2 font-semibold">
        <span>{t("web.accountSettings.bookingReceipt.total")}</span>
        <span className="tabular-nums">{fmt(Number(totals.booking_total ?? 0))}</span>
      </div>
      {(statement.charges ?? []).length > 0 ? (
        <div className="pt-2">
          <p className="mb-2 font-medium text-gray-800">{t("web.accountSettings.bookingReceipt.extraCharges")}</p>
          {(statement.charges ?? []).map((c) => {
            const status = chargeLabel(c.status, t);
            const paidOn = c.paid_at
              ? t("web.accountSettings.bookingReceipt.paidOn", { date: new Date(c.paid_at).toLocaleDateString() })
              : "";
            const refunded =
              Number(c.refunded_amount) > 0
                ? t("web.accountSettings.bookingReceipt.refundedAmount", { amount: fmt(Number(c.refunded_amount)) })
                : "";
            const rowLabel = [
              t("web.accountSettings.bookingReceipt.extraCharge"),
              c.description,
              fmt(c.amount),
              status,
              paidOn,
              refunded,
            ]
              .filter(Boolean)
              .join(", ");
            return (
              <div key={c.id} role="group" aria-label={rowLabel} className="mb-2 rounded-lg border border-gray-200 p-2">
                <div className="flex justify-between gap-4" aria-hidden>
                  <span>{c.description}</span>
                  <span className="tabular-nums">{fmt(c.amount)}</span>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-gray-500" aria-hidden>
                  <StatusPill tone={chargeStatusTone(c.status)} className="px-2 py-0.5">
                    {status}
                  </StatusPill>
                  {paidOn ? <span>{paidOn}</span> : null}
                  {refunded ? <span>{refunded}</span> : null}
                </div>
              </div>
            );
          })}
          {chargesTotal > 0 ? (
            <div className="flex justify-between gap-4 font-semibold">
              <span>{t("web.accountSettings.bookingReceipt.grandTotal")}</span>
              <span className="tabular-nums">{fmt(Number(totals.booking_total ?? 0) + chargesTotal)}</span>
            </div>
          ) : null}
        </div>
      ) : null}
      {(statement.payments ?? []).length > 0 ? (
        <div className="pt-2">
          <p className="mb-1 font-medium text-gray-800">{t("web.accountSettings.bookingReceipt.payments")}</p>
          {(statement.payments ?? []).map((p, i) => (
            <div key={`pay-${i}`} className="flex justify-between gap-4">
              <span className="text-gray-600">{p.label}</span>
              <span className="tabular-nums">{fmt(p.amount)}</span>
            </div>
          ))}
        </div>
      ) : null}
      {(statement.refunds ?? []).length > 0 ? (
        <div className="pt-2">
          <p className="mb-1 font-medium text-gray-800">{t("web.accountSettings.bookingReceipt.refunds")}</p>
          {(statement.refunds ?? []).map((r, i) => (
            <div key={`ref-${i}`} className="flex justify-between gap-4 text-amber-800">
              <span>{t("web.accountSettings.bookingReceipt.refund")}</span>
              <span className="tabular-nums">-{fmt(r.amount)}</span>
            </div>
          ))}
        </div>
      ) : null}
      {Number(totals.gross_paid) > 0 ? (
        <div className="flex justify-between gap-4">
          <span className="text-gray-600">{t("web.accountSettings.bookingReceipt.grossPaid")}</span>
          <span className="tabular-nums">{fmt(Number(totals.gross_paid))}</span>
        </div>
      ) : null}
      <div className="flex justify-between gap-4 font-semibold">
        <span>{t("web.accountSettings.bookingReceipt.netPaid")}</span>
        <span className="tabular-nums">{fmt(Number(totals.net_paid ?? 0))}</span>
      </div>
      {Number(totals.balance_due) > 0 ? (
        <div className="flex justify-between gap-4 font-semibold text-red-700">
          <span>{t("web.accountSettings.bookingReceipt.balanceDue")}</span>
          <span className="tabular-nums">{fmt(Number(totals.balance_due))}</span>
        </div>
      ) : (
        <p className="text-gray-500">{t("web.accountSettings.bookingReceipt.settled")}</p>
      )}
    </div>
  );
}
