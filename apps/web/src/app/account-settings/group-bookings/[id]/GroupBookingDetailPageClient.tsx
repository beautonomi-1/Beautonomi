"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { useTranslation } from "@beautonomi/i18n";
import { fetcher, FetchError } from "@/lib/http/fetcher";
import LoadingTimeout from "@/components/ui/loading-timeout";
import EmptyState from "@/components/ui/empty-state";
import BackButton from "@/components/ui/back-button";
import Breadcrumb from "../../components/breadcrumb";
import { Button } from "@/components/ui/button";
import { formatCurrency } from "@/lib/utils";
import { formatBookingDateInTimeZone, formatBookingTimeInTimeZone } from "@/lib/bookings/display-datetime";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { subtractMoney, resolveEffectiveBookingLifecycleStatus } from "@beautonomi/utils";
import { customerStatusPillLabel } from "@/lib/customer-booking-display-labels";

type GroupParticipant = {
  id: string;
  booking_id: string | null;
  name: string;
  service_name: string;
  price: number;
  is_primary_contact: boolean;
  is_current_user: boolean;
  payment_status: string | null;
  booking_number: string | null;
  booking_status: string | null;
  share_amount_due?: number | null;
  share_amount_paid?: number;
  share_status?: string | null;
};

function humanGroupSessionStatus(status: string, gbd: (key: string) => string): string {
  switch (status) {
    case "pending":
      return gbd("statusPending");
    case "confirmed":
      return gbd("statusConfirmed");
    case "booked":
      return gbd("statusBooked");
    case "started":
    case "in_progress":
      return gbd("statusInProgress");
    case "completed":
      return gbd("statusCompleted");
    case "cancelled":
      return gbd("statusCancelled");
    default:
      return status.charAt(0).toUpperCase() + status.slice(1).replace(/_/g, " ");
  }
}

function participantStatusChipClass(status: string): string {
  if (status === "completed") return "bg-blue-100 text-blue-800";
  if (status === "cancelled" || status === "no_show") return "bg-red-100 text-red-800";
  if (status === "started" || status === "in_progress") return "bg-violet-100 text-violet-800";
  if (status === "pending" || status === "pending_payment") return "bg-amber-100 text-amber-900";
  return "bg-green-100 text-green-800";
}

type GroupBookingDetail = {
  id: string;
  ref_number: string;
  title: string;
  status: string;
  scheduled_at: string;
  provider?: { business_name?: string | null; phone?: string | null; email?: string | null } | null;
  participants: GroupParticipant[];
  total_price: number;
  currency: string;
  balance_due?: number;
  amount_paid?: number;
  is_primary_payer?: boolean;
  lead_booking_id?: string | null;
  package_name?: string | null;
  travel_fee?: number;
  products?: { name: string; quantity: number; unit_price: number; total: number }[];
  customer_reschedule?: { allowed?: boolean; code?: string; hours_before?: number };
};

/** Mirrors resendGroupGuestInvite: any open split share with money still owed. */
function shareIsOpen(p: GroupParticipant): boolean {
  if (p.share_amount_due == null) return false;
  const status = String(p.share_status ?? "").toLowerCase();
  if (status === "paid" || status === "cancelled" || status === "waived") return false;
  return subtractMoney(Number(p.share_amount_due), Number(p.share_amount_paid ?? 0)) > 0.005;
}

export default function GroupBookingDetailPageClient() {
  const { t } = useTranslation();
  const gbd = (key: string, opts?: Record<string, string | number>) =>
    t(`customer.mobile.screens.groupBookingDetail.${key}`, opts) as string;
  const params = useParams();
  const router = useRouter();
  const groupId = params.id as string;
  const [detail, setDetail] = useState<GroupBookingDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [rescheduleOpen, setRescheduleOpen] = useState(false);
  const [rescheduleDate, setRescheduleDate] = useState("");
  const [rescheduleTime, setRescheduleTime] = useState("");
  const [rescheduling, setRescheduling] = useState(false);

  const load = useCallback(async () => {
    if (!groupId) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetcher.get<{ data: GroupBookingDetail }>(
        `/api/me/group-bookings/${encodeURIComponent(groupId)}`,
        { cache: "no-store", staleTimeMs: 0 },
      );
      setDetail(res.data);
    } catch (err) {
      setError(err instanceof FetchError ? err.message : gbd("loadFailed"));
      setDetail(null);
    } finally {
      setLoading(false);
    }
  }, [groupId, t]);

  useEffect(() => {
    void load();
  }, [load]);

  const [guestActionId, setGuestActionId] = useState<string | null>(null);

  const resendInvite = async (participantId: string) => {
    setGuestActionId(participantId);
    try {
      await fetcher.post(
        `/api/me/group-bookings/${encodeURIComponent(groupId)}/participants/${encodeURIComponent(participantId)}/invite`,
        {},
      );
      toast.success(gbd("inviteResent"));
    } catch (err) {
      toast.error(err instanceof FetchError ? err.message : gbd("inviteResendFailed"));
    } finally {
      setGuestActionId(null);
    }
  };

  const cancelGuest = async (participant: GroupParticipant) => {
    const confirmText = participant.is_current_user
      ? gbd("cancelMySpotConfirm")
      : gbd("removeGuestConfirm", { name: participant.name });
    if (!window.confirm(confirmText)) return;
    setGuestActionId(participant.id);
    try {
      await fetcher.post(
        `/api/me/group-bookings/${encodeURIComponent(groupId)}/participants/${encodeURIComponent(participant.id)}/cancel`,
        {},
      );
      toast.success(participant.is_current_user ? gbd("spotCancelled") : gbd("guestRemoved"));
      await load();
    } catch (err) {
      toast.error(err instanceof FetchError ? err.message : gbd("guestCancelFailed"));
    } finally {
      setGuestActionId(null);
    }
  };

  const handleReschedule = async (acceptTravelFeeChange = false) => {
    if (!groupId || !rescheduleDate || !rescheduleTime) return;
    const parsed = Date.parse(`${rescheduleDate}T${rescheduleTime}:00`);
    if (!Number.isFinite(parsed)) {
      toast.error(gbd("invalidDateTimeBody"));
      return;
    }
    setRescheduling(true);
    try {
      await fetcher.post(`/api/me/group-bookings/${encodeURIComponent(groupId)}/reschedule`, {
        new_datetime: new Date(parsed).toISOString(),
        ...(acceptTravelFeeChange ? { accept_travel_fee_change: true } : {}),
      });
      toast.success(t("booking.rescheduled") as string);
      setRescheduleOpen(false);
      await load();
    } catch (err) {
      if (
        !acceptTravelFeeChange &&
        err instanceof FetchError &&
        err.code === "TRAVEL_FEE_CHANGED"
      ) {
        if (window.confirm(err.message)) {
          setRescheduling(false);
          await handleReschedule(true);
          return;
        }
        return;
      }
      toast.error(err instanceof FetchError ? err.message : gbd("couldNotReschedule"));
    } finally {
      setRescheduling(false);
    }
  };

  if (loading) {
    return (
      <div className="container mx-auto px-4 py-8">
        <LoadingTimeout loadingMessage={t("web.accountSettings.bookings.loading")} />
      </div>
    );
  }

  if (error || !detail) {
    return (
      <div className="container mx-auto px-4 py-8">
        <EmptyState
          title={t("web.accountSettings.bookings.notFoundTitle")}
          description={error || t("web.accountSettings.bookings.notFoundDescription")}
          action={{
            label: t("web.accountSettings.bookings.backToBookings"),
            onClick: () => router.push("/account-settings/bookings"),
          }}
        />
      </div>
    );
  }

  const currency = detail.currency || "ZAR";
  const fmt = (n: number) => formatCurrency(n, currency);
  const bd = (key: string, opts?: Record<string, string | number>) =>
    t(`customer.mobile.screens.bookingDetail.${key}`, opts) as string;
  const currentUserParticipant = detail.participants.find((p) => p.is_current_user);
  const currentUserBookingStatus = String(currentUserParticipant?.booking_status ?? "").toLowerCase();
  const sessionStatusLabel = humanGroupSessionStatus(detail.status, (k) => gbd(k));
  const groupOpen = !["completed", "cancelled", "started", "in_progress"].includes(detail.status);
  const groupSessionOpen =
    Boolean(detail.is_primary_payer) &&
    !["completed", "cancelled", "started"].includes(detail.status) &&
    !["cancelled", "no_show"].includes(currentUserBookingStatus);
  const canRescheduleGroup =
    groupSessionOpen && detail.customer_reschedule?.allowed !== false;
  const minePaymentStatus = String(currentUserParticipant?.payment_status ?? "").toLowerCase();
  const payBookingId =
    currentUserParticipant?.booking_id &&
    !["paid", "refunded"].includes(minePaymentStatus) &&
    !["cancelled", "no_show"].includes(currentUserBookingStatus) &&
    ((detail.balance_due ?? 0) > 0 || minePaymentStatus === "pending" || minePaymentStatus === "partially_paid")
      ? currentUserParticipant.booking_id
      : null;

  return (
    <div className="w-full max-w-4xl mx-auto px-4 md:px-6 lg:px-8 py-4 md:py-8">
      <BackButton href="/account-settings/bookings" label={t("web.accountSettings.bookings.backToBookings")} />
      <Breadcrumb
        items={[
          { label: t("web.accountSettings.bookings.breadcrumbAccount"), href: "/account-settings" },
          { label: t("web.accountSettings.bookings.breadcrumbBookings"), href: "/account-settings/bookings" },
          {
            label: t("web.accountSettings.bookings.list.groupSession", { ref: detail.ref_number }),
          },
        ]}
      />

      <div className="mt-6 space-y-6">
        <div>
          <h1 className="text-2xl md:text-3xl font-semibold text-gray-900">{detail.title}</h1>
          <p className="text-sm text-violet-700 font-medium mt-1">
            {t("web.accountSettings.bookings.list.groupSession", { ref: detail.ref_number })}
          </p>
          <p className="text-gray-600 mt-2">
            {formatBookingDateInTimeZone(detail.scheduled_at)} ·{" "}
            {formatBookingTimeInTimeZone(detail.scheduled_at)}
          </p>
          {detail.provider?.business_name ? (
            <p className="text-gray-800 font-medium mt-1">{detail.provider.business_name}</p>
          ) : null}
          {currentUserBookingStatus === "cancelled" ? (
            <p className="text-red-700 font-semibold text-sm mt-3">{gbd("yourBookingCancelled")}</p>
          ) : null}
          {currentUserBookingStatus === "no_show" ? (
            <p className="text-gray-700 font-semibold text-sm mt-3">{gbd("yourBookingNoShow")}</p>
          ) : null}
          <div className="mt-4 flex flex-col items-start gap-1">
            <span className="text-xs font-semibold text-gray-500">
              {gbd("sessionStatus", { status: sessionStatusLabel })}
            </span>
            <span className="inline-flex rounded-full bg-gray-100 px-3 py-1 text-xs font-bold text-gray-800">
              {sessionStatusLabel}
            </span>
          </div>
        </div>

        {groupSessionOpen ? (
          <div className="flex flex-wrap gap-2">
            {canRescheduleGroup ? (
              <Button type="button" variant="outline" onClick={() => setRescheduleOpen(true)}>
                {gbd("rescheduleSession")}
              </Button>
            ) : null}
            {detail.lead_booking_id ? (
              <Button type="button" variant="outline" asChild>
                <Link href={`/account-settings/bookings/${detail.lead_booking_id}`}>
                  {gbd("cancelGroupSession")}
                </Link>
              </Button>
            ) : null}
          </div>
        ) : null}
        {groupSessionOpen && detail.lead_booking_id ? (
          <p className="text-xs text-gray-500 -mt-3">{gbd("cancelGroupSessionHint")}</p>
        ) : null}

        <div className="rounded-2xl border bg-white p-5 shadow-sm">
          <h2 className="text-lg font-semibold mb-3">{gbd("participants")}</h2>
          <ul className="space-y-3">
            {detail.participants.map((p) => (
              <li key={p.id} className="flex flex-wrap justify-between gap-2 border-b border-gray-100 pb-3 last:border-0">
                <div>
                  <p className="font-medium text-gray-900">
                    {p.name}
                    {p.is_current_user ? (
                      <span className="ml-2 text-xs text-gray-500">({gbd("youBadge")})</span>
                    ) : null}
                  </p>
                  <p className="text-sm text-gray-600">{p.service_name}</p>
                    {p.booking_number && p.booking_id ? (
                    <Link
                      href={`/account-settings/bookings/${p.booking_id}`}
                      className="text-xs text-[#FF0077] hover:underline"
                    >
                      {t("web.accountSettings.bookings.bookingNumber", { number: p.booking_number })}
                    </Link>
                  ) : null}
                  {!p.is_primary_contact && p.share_status ? (
                    <p
                      className={`text-xs mt-1 ${
                        p.share_status === "paid"
                          ? "text-green-700"
                          : p.share_status === "cancelled"
                            ? "text-gray-500"
                            : "text-amber-800"
                      }`}
                    >
                      {p.share_status === "paid"
                        ? gbd("shareStatusPaid")
                        : p.share_status === "cancelled"
                          ? gbd("shareStatusCancelled")
                          : gbd("shareStatusPending", {
                              amount: fmt(
                                Math.max(0, subtractMoney(Number(p.share_amount_due ?? 0), Number(p.share_amount_paid ?? 0))),
                              ),
                            })}
                    </p>
                  ) : null}
                  {groupOpen && !p.is_primary_contact && !p.booking_id && p.share_status !== "cancelled" ? (
                    <div className="flex flex-wrap gap-2 mt-2">
                      {detail.is_primary_payer && shareIsOpen(p) ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={guestActionId === p.id}
                          onClick={() => void resendInvite(p.id)}
                        >
                          {gbd("resendPayLink")}
                        </Button>
                      ) : null}
                      {detail.is_primary_payer || p.is_current_user ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={guestActionId === p.id}
                          onClick={() => void cancelGuest(p)}
                        >
                          {p.is_current_user ? gbd("cancelMySpot") : gbd("removeGuest")}
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
                <div className="text-right text-sm space-y-1">
                  <p className="font-medium">{fmt(p.price)}</p>
                  {p.payment_status ? <p className="text-gray-500 capitalize">{p.payment_status.replace(/_/g, " ")}</p> : null}
                  {p.booking_status ? (() => {
                    const raw = String(p.booking_status).toLowerCase();
                    const effective = resolveEffectiveBookingLifecycleStatus({
                      status: raw,
                      paymentStatus: p.payment_status,
                    });
                    const label = customerStatusPillLabel(raw, effective, bd);
                    return (
                      <span
                        className={`inline-flex rounded-full px-2 py-0.5 text-xs font-semibold ${participantStatusChipClass(effective || raw)}`}
                      >
                        {label}
                      </span>
                    );
                  })() : null}
                </div>
              </li>
            ))}
          </ul>
        </div>

        <div className="rounded-2xl border bg-white p-5 shadow-sm">
          <div className="flex justify-between text-sm">
            <span>{gbd("total")}</span>
            <span className="font-semibold">{fmt(detail.total_price)}</span>
          </div>
          {typeof detail.amount_paid === "number" ? (
            <div className="flex justify-between text-sm mt-2">
              <span>{gbd("payment")}</span>
              <span>{gbd("paidOfTotal", { paid: fmt(detail.amount_paid), total: fmt(detail.total_price) })}</span>
            </div>
          ) : null}
          {(detail.products ?? []).map((product, index) => (
            <div key={`${product.name}-${index}`} className="flex justify-between text-sm mt-2 text-gray-600">
              <span>
                {product.name}
                {product.quantity > 1 ? ` × ${product.quantity}` : ""}
              </span>
              <span>{fmt(product.total)}</span>
            </div>
          ))}
          {(detail.travel_fee ?? 0) > 0 ? (
            <div className="flex justify-between text-sm mt-2 text-gray-600">
              <span>{gbd("travelFee")}</span>
              <span>{fmt(detail.travel_fee ?? 0)}</span>
            </div>
          ) : null}
          {typeof detail.balance_due === "number" && detail.balance_due > 0 ? (
            <div className="flex justify-between text-sm mt-2 text-amber-800">
              <span>{gbd("balanceDue", { amount: fmt(detail.balance_due) })}</span>
            </div>
          ) : null}
          {payBookingId ? (
            <Button type="button" className="mt-4 w-full sm:w-auto" asChild>
              <Link href={`/account-settings/bookings/${payBookingId}`}>{gbd("payNow")}</Link>
            </Button>
          ) : null}
        </div>
      </div>

      <Dialog open={rescheduleOpen} onOpenChange={setRescheduleOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{gbd("rescheduleModalTitle")}</DialogTitle>
            <DialogDescription>{gbd("rescheduleModalBody")}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3 py-2">
            <div>
              <Label htmlFor="group-reschedule-date">{gbd("dateLabel")}</Label>
              <Input
                id="group-reschedule-date"
                type="date"
                value={rescheduleDate}
                onChange={(e) => setRescheduleDate(e.target.value)}
              />
            </div>
            <div>
              <Label htmlFor="group-reschedule-time">{gbd("timeLabel")}</Label>
              <Input
                id="group-reschedule-time"
                type="time"
                value={rescheduleTime}
                onChange={(e) => setRescheduleTime(e.target.value)}
              />
            </div>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setRescheduleOpen(false)}>
              {gbd("cancel")}
            </Button>
            <Button type="button" onClick={() => void handleReschedule()} disabled={rescheduling}>
              {rescheduling ? gbd("saving") : gbd("saveNewTime")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
