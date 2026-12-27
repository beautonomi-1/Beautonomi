"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { UnpaidCheckoutResume } from "@beautonomi/utils";
import { useTranslation } from "@beautonomi/i18n";
import { Button } from "@/components/ui/button";
import { fetcher } from "@/lib/http/fetcher";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { HoldAppointmentSummary, type HoldSummaryInput } from "./hold-appointment-summary";
import { formatCurrency } from "@/lib/utils";

export type PublicHoldForReview = HoldSummaryInput & {
  hold_id: string;
};

export function UnpaidCheckoutReview({
  hold,
  resume,
  openHostedCheckout,
  onReleased,
  onLeave,
  leaveOpen,
  setLeaveOpen,
}: {
  hold: PublicHoldForReview;
  resume: UnpaidCheckoutResume;
  openHostedCheckout: (url: string) => void;
  onReleased: () => void;
  onLeave: () => void;
  leaveOpen: boolean;
  setLeaveOpen: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const router = useRouter();
  const [busy, setBusy] = useState<"pay" | "release" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const money = (v: number) => formatCurrency(v, resume.currency);
  const bookingPath = `/account-settings/bookings/${encodeURIComponent(resume.booking_id)}`;
  const { totals } = resume;

  const pay = async () => {
    if (busy) return;
    setBusy("pay");
    setError(null);
    try {
      const res = await fetcher.post<{ data?: { payment_url?: string | null; already_paid?: boolean } }>(
        `/api/public/booking-holds/${encodeURIComponent(hold.hold_id)}/resume-checkout`,
        {},
        { timeoutMs: 60_000 },
      );
      const data = (res?.data ?? res) as { payment_url?: string | null; already_paid?: boolean };
      if (data?.already_paid) {
        router.push(bookingPath);
        return;
      }
      if (data?.payment_url) {
        openHostedCheckout(data.payment_url);
        return;
      }
      router.push(`/bookings/${encodeURIComponent(resume.booking_id)}/pay`);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : t("common.error");
      setError(msg);
      setBusy(null);
    }
  };

  const release = async () => {
    if (busy) return;
    setBusy("release");
    setError(null);
    try {
      const res = await fetcher.post<{ data?: { action?: string } }>(
        `/api/public/booking-holds/${encodeURIComponent(hold.hold_id)}/abandon-checkout`,
        {},
        { timeoutMs: 30_000 },
      );
      const payload = (res?.data ?? res) as { action?: string };
      const action = payload?.action;
      if (action === "released") {
        onReleased();
        return;
      }
      if (action === "settled") {
        router.push(bookingPath);
        return;
      }
      setError(
        action === "in_progress" ? t("checkout.unpaid.inProgress") : t("common.error"),
      );
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : t("common.error"));
    }
    setLeaveOpen(false);
    setBusy(null);
  };

  const row = (label: string, value: number, sign = "") =>
    value > 0 ? (
      <div className="flex justify-between text-sm">
        <span>{label}</span>
        <span>
          {sign}
          {money(value)}
        </span>
      </div>
    ) : null;

  return (
    <div className="mx-auto max-w-xl space-y-6 p-4 pb-40" data-testid="unpaid-checkout-review">
      <div role="status" className="rounded-xl border border-amber-200 bg-amber-50 p-4">
        <p className="font-semibold text-amber-900">{t("checkout.paymentNotCompletedTitle")}</p>
        <p className="text-sm text-amber-800">{t("checkout.unpaid.body")}</p>
      </div>

      <HoldAppointmentSummary hold={hold} />

      <section className="space-y-2">
        {resume.services.map((s, i) => (
          <div key={`${s.offering_id}-${i}`} className="flex justify-between gap-4">
            <div>
              <p className="font-medium">{s.title}</p>
              <p className="text-sm text-gray-500">
                {[s.staff_name, s.guest_name].filter(Boolean).join(" · ")}
              </p>
            </div>
            <span className="shrink-0">{money(s.price)}</span>
          </div>
        ))}
        {resume.addons.map((a) => (
          <div key={a.id} className="flex justify-between">
            <span>{a.title}</span>
            <span>{money(a.price * a.quantity)}</span>
          </div>
        ))}
        {resume.products.map((p) => (
          <div key={`${p.product_id}:${p.product_variant_id ?? ""}`} className="flex justify-between">
            <span>
              {p.name} × {p.quantity}
            </span>
            <span>{money(p.total_price)}</span>
          </div>
        ))}
      </section>

      <section className="space-y-1 border-t pt-4">
        {row(t("checkout.unpaid.travel"), totals.travel_fee)}
        {row(t("checkout.unpaid.serviceFee"), totals.service_fee)}
        {row(
          t(totals.tax_inclusive ? "checkout.unpaid.taxIncluded" : "checkout.unpaid.tax"),
          totals.tax,
        )}
        {row(t("checkout.unpaid.tip"), totals.tip)}
        {row(t("checkout.unpaid.discount"), totals.discount, "-")}
        <div className="flex justify-between font-semibold">
          <span>{t("checkout.total")}</span>
          <span>{money(totals.total)}</span>
        </div>
        {row(t("checkout.unpaid.wallet"), totals.wallet_applied, "-")}
        {row(t("checkout.unpaid.giftCard"), totals.gift_card_applied, "-")}
        {row(t("checkout.unpaid.credit"), totals.reschedule_credit_applied, "-")}
        {row(
          t(resume.group?.payment_mode === "split" ? "checkout.unpaid.othersPay" : "checkout.unpaid.payLater"),
          totals.remaining_later,
        )}
      </section>

      {error ? (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      ) : null}

      <div className="fixed inset-x-0 bottom-0 space-y-2 border-t bg-white p-4 safe-area-bottom">
        <Button className="w-full" onClick={() => void pay()} disabled={busy !== null} aria-busy={busy === "pay"}>
          {t("checkout.unpaid.pay", { amount: money(totals.amount_due_now) })}
        </Button>
        <Button
          variant="ghost"
          className="w-full"
          onClick={() => setLeaveOpen(true)}
          disabled={busy !== null}
        >
          {t("checkout.unpaid.changeOrCancel")}
        </Button>
      </div>

      <AlertDialog open={leaveOpen} onOpenChange={(open) => busy === null && setLeaveOpen(open)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("checkout.unpaid.leaveTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("checkout.unpaid.leaveBody")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="flex-col gap-2 sm:flex-col">
            <AlertDialogCancel disabled={busy !== null}>{t("checkout.unpaid.stay")}</AlertDialogCancel>
            <Button variant="outline" onClick={onLeave} disabled={busy !== null}>
              {t("checkout.unpaid.leaveKeep")}
            </Button>
            <Button
              variant="destructive"
              onClick={() => void release()}
              disabled={busy !== null}
              aria-busy={busy === "release"}
            >
              {t("checkout.unpaid.cancelAndChange")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}