"use client";

import React, { useState, useEffect, useRef } from "react";
import { useTranslation } from "@beautonomi/i18n";
import { fetcher, FetchError, FetchTimeoutError } from "@/lib/http/fetcher";
import LoadingTimeout from "@/components/ui/loading-timeout";
import EmptyState from "@/components/ui/empty-state";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { Booking } from "@/types/beautonomi";
import { getDefaultMoneyLocale } from "@beautonomi/utils";

type BookingListItem = Booking & { provider_name?: string; services?: Array<{ offering_name?: string }> };
import { Button } from "@/components/ui/button";
import Link from "next/link";
import { Calendar, MapPin, Clock, User, Sparkles } from "lucide-react";
import { useRouter } from "next/navigation";
import { StatusPill } from "@/components/booking/StatusPill";
import { computeDepositDue, formatMoney, getBookingLifecycleDisplay, getBookingPaymentDisplay } from "@beautonomi/utils";

interface BookingsListProps {
  status?: "upcoming" | "past" | "cancelled";
  refreshTrigger?: number;
  /** SSR-hydrated rows for the default upcoming + scheduled_desc view — skips one redundant client fetch. */
  initialSeed?: Booking[];
}

type SortMode = "scheduled_desc" | "scheduled_asc" | "created_desc" | "created_asc";
const BOOKINGS_PAGE_SIZE = 100;

function sortModeToQuery(m: SortMode): string {
  const map: Record<SortMode, [string, string]> = {
    scheduled_desc: ["scheduled_at", "desc"],
    scheduled_asc: ["scheduled_at", "asc"],
    created_desc: ["created_at", "desc"],
    created_asc: ["created_at", "asc"],
  };
  const [sort_by, sort_dir] = map[m];
  return `sort_by=${sort_by}&sort_dir=${sort_dir}`;
}

async function fetchAllBookingsPages(status: BookingsListProps["status"], sortMode: SortMode) {
  const bookings: Booking[] = [];
  const sortQs = sortModeToQuery(sortMode);

  for (let page = 1; ; page += 1) {
    const params = status
      ? `?status=${encodeURIComponent(status)}&limit=${BOOKINGS_PAGE_SIZE}&page=${page}&${sortQs}`
      : `?limit=${BOOKINGS_PAGE_SIZE}&page=${page}&${sortQs}`;
    const response = await fetcher.get<{
      data: {
        items: Booking[];
        total: number;
        page: number;
        limit: number;
        has_more: boolean;
      };
      error: null;
    }>(`/api/me/bookings${params}`, { staleTimeMs: 15_000 });

    const pageData = response.data?.items || response.data || [];
    const list = Array.isArray(pageData) ? pageData : [];
    bookings.push(...list);
    if (response.data?.has_more !== true && list.length < BOOKINGS_PAGE_SIZE) break;
    if (response.data?.has_more === false) break;
  }

  return bookings;
}

export default function BookingsList({
  status,
  refreshTrigger,
  initialSeed,
}: BookingsListProps) {
  const { t } = useTranslation();
  const [bookings, setBookings] = useState<Booking[]>(() => initialSeed ?? []);
  const [isLoading, setIsLoading] = useState(() => initialSeed === undefined);
  const [error, setError] = useState<string | null>(null);
  const [sortMode, setSortMode] = useState<SortMode>("scheduled_desc");
  const router = useRouter();
  const skipHydrateFetchOnce = useRef(
    Boolean(
      initialSeed &&
        initialSeed.length < BOOKINGS_PAGE_SIZE &&
        status === "upcoming" &&
        sortMode === "scheduled_desc" &&
        (refreshTrigger ?? 0) === 0,
    ),
  );

  useEffect(() => {
    const loadBookings = async () => {
      try {
        setIsLoading(true);
        setError(null);

        setBookings(await fetchAllBookingsPages(status, sortMode));
      } catch (err) {
        const errorMessage =
          err instanceof FetchTimeoutError
            ? t("web.accountSettings.bookings.list.requestTimeout")
            : err instanceof FetchError
              ? err.message
              : t("web.accountSettings.failedLoadBookings");
        setError(errorMessage);
        console.error("Error loading bookings:", err);
      } finally {
        setIsLoading(false);
      }
    };

    if (skipHydrateFetchOnce.current) {
      skipHydrateFetchOnce.current = false;
      setBookings(initialSeed ?? []);
      setIsLoading(false);
      return;
    }

    void loadBookings();
    // initialSeed only used for first hydration; omit from deps to avoid duplicate fetches
    // eslint-disable-next-line react-hooks/exhaustive-deps -- initialSeed is stable for the instance lifetime
  }, [status, refreshTrigger, sortMode]);

  const formatDate = (dateString: string) => {
    const date = new Date(dateString);
    return date.toLocaleDateString(getDefaultMoneyLocale(), {
      weekday: "long",
      year: "numeric",
      month: "long",
      day: "numeric",
    });
  };

  const formatTime = (dateString: string) => {
    const date = new Date(dateString);
    return date.toLocaleTimeString(getDefaultMoneyLocale(), {
      hour: "2-digit",
      minute: "2-digit",
      hour12: true,
    });
  };

  if (isLoading) {
    return (
      <div className="py-8">
        <LoadingTimeout loadingMessage={t("web.accountSettings.bookings.list.loading")} />
      </div>
    );
  }

  if (error) {
    return (
      <EmptyState
        title={t("web.accountSettings.failedLoadBookings")}
        description={error}
        action={{
          label: t("web.accountSettings.bookings.list.retry"),
          onClick: () => window.location.reload(),
        }}
      />
    );
  }

  if (bookings.length === 0) {
    const empty =
      status === "past"
        ? {
            title: t("web.accountSettings.bookings.list.emptyPastTitle"),
            description: t("web.accountSettings.bookings.list.emptyPastDescription"),
            cta: t("web.accountSettings.bookings.list.findProviders"),
          }
        : status === "cancelled"
          ? {
              title: t("web.accountSettings.bookings.list.emptyCancelledTitle"),
              description: t("web.accountSettings.bookings.list.emptyCancelledDescription"),
              cta: t("web.accountSettings.bookings.list.findProviders"),
            }
          : {
              title: t("web.accountSettings.bookings.list.emptyUpcomingTitle"),
              description: t("web.accountSettings.bookings.list.emptyUpcomingDescription"),
              cta: t("web.accountSettings.bookings.list.startSearching"),
            };

    return (
      <div className="text-center py-12 md:py-16 animate-in fade-in duration-300">
        <div className="inline-flex items-center justify-center w-20 h-20 md:w-24 md:h-24 rounded-full bg-gradient-to-br from-pink-100 to-rose-100 mb-6">
          <Sparkles className="w-10 h-10 md:w-12 md:h-12 text-[#FF0077]" />
        </div>
        <h3 className="text-2xl md:text-3xl font-semibold tracking-tighter text-gray-900 mb-3">
          {empty.title}
        </h3>
        <p className="text-base md:text-lg font-light text-gray-600 mb-8 max-w-md mx-auto leading-relaxed">
          {empty.description}
        </p>
        <Link href="/search" className="inline-block">
          <Button
            className="bg-gradient-to-r from-[#FF0077] to-[#E6006A] hover:from-[#E6006A] hover:to-[#FF0077] text-white font-semibold px-8 py-6 text-base shadow-lg hover:shadow-xl transition-all"
          >
            {empty.cta}
          </Button>
        </Link>
      </div>
    );
  }

  return (
    <div className="space-y-4 md:space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <p className="text-sm text-gray-600 font-light">{t("web.accountSettings.bookings.list.sortListBy")}</p>
        <Select value={sortMode} onValueChange={(v) => setSortMode(v as SortMode)}>
          <SelectTrigger className="w-full sm:w-[280px] h-11 border-gray-200 bg-white/90">
            <SelectValue placeholder={t("web.accountSettings.sortByPlaceholder")} />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="scheduled_desc">{t("web.accountSettings.bookings.list.sortApptNewest")}</SelectItem>
            <SelectItem value="scheduled_asc">{t("web.accountSettings.bookings.list.sortApptSoonest")}</SelectItem>
            <SelectItem value="created_desc">{t("web.accountSettings.bookings.list.sortBookedNewest")}</SelectItem>
            <SelectItem value="created_asc">{t("web.accountSettings.bookings.list.sortBookedOldest")}</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {bookings.map((booking) => {
        const _ps = (booking as { payment_status?: string }).payment_status;
        const _outstanding = (booking as { outstanding_balance?: number }).outstanding_balance;
        const depositStillDue =
          computeDepositDue({
            paymentOption: (booking as { payment_option?: string | null }).payment_option,
            depositRequired: (booking as { deposit_required?: boolean | null }).deposit_required,
            depositAmount: Number((booking as { deposit_amount?: number | null }).deposit_amount ?? 0),
            covered: Math.max(
              Math.max(
                0,
                Number((booking as { total_paid?: number | null }).total_paid ?? 0) -
                  Number((booking as { total_refunded?: number | null }).total_refunded ?? 0),
              ),
              Number((booking as { wallet_amount?: number | null }).wallet_amount ?? 0) +
                Number((booking as { gift_card_amount?: number | null }).gift_card_amount ?? 0),
            ),
            outstanding:
              typeof _outstanding === "number"
                ? _outstanding
                : Math.max(
                    0,
                    Number(booking.total_amount ?? 0) -
                      Number((booking as { total_paid?: number | null }).total_paid ?? 0),
                  ),
            currency: booking.currency,
          }) > 0.01;
        const lifecycleDisplay = getBookingLifecycleDisplay({
          status: booking.status,
          providerName: (booking as BookingListItem).provider_name,
          // Pass payment context so a stuck `pending_payment` row with paid
          // payment_status displays as "Awaiting provider confirmation" rather
          // than "Payment pending".
          paymentStatus: _ps,
          outstandingBalance: _outstanding,
          lifecycleHint: (booking as { lifecycle_hint?: "upcoming" | "late_window" | "awaiting_close_out" | "past" | null })
            .lifecycle_hint,
          depositDueAt: depositStillDue
            ? (booking as { deposit_due_at?: string | null }).deposit_due_at
            : null,
          depositStillDue,
        });
        const paymentDisplay = getBookingPaymentDisplay({
          paymentStatus: _ps,
          paymentProvider: (booking as { payment_provider?: string }).payment_provider,
          outstandingBalance: _outstanding,
          paymentOption: (booking as { payment_option?: string }).payment_option,
          depositRequired: (booking as { deposit_required?: boolean }).deposit_required,
        });
        const isGroupBooking = Boolean((booking as { is_group_booking?: boolean }).is_group_booking);
        const groupBookingId = (booking as { group_booking_id?: string | null }).group_booking_id;
        const groupBookingRef = (booking as { group_booking_ref?: string | null }).group_booking_ref;
        // Resolve the effective lifecycle status for badge styling, so the
        // pill colour matches the label (paid pending_payment shows yellow
        // "Awaiting confirmation" not amber "Awaiting payment").
        const _statusForStyle =
          booking.status === "pending_payment" &&
          ((_ps === "paid" || _ps === "partially_paid") ||
            (typeof _outstanding === "number" && _outstanding <= 0.005))
            ? "pending"
            : booking.status;
        return (
        <div
          key={booking.id}
          className="backdrop-blur-xl bg-white/80 border border-white/40 rounded-2xl p-6 md:p-8 shadow-lg hover:shadow-2xl hover:-translate-y-0.5 active:scale-[0.99] transition-all duration-200"
        >
          <div className="flex flex-col md:flex-row md:items-start md:justify-between gap-4">
            <div className="flex-1">
              <div className="flex flex-col sm:flex-row sm:items-center gap-2 sm:gap-3 mb-3">
                <h3 className="text-lg md:text-xl font-semibold text-gray-900">
                  {(booking as BookingListItem).provider_name || (booking as BookingListItem).services?.[0]?.offering_name || t("web.accountSettings.bookings.list.beautyService")}
                </h3>
                <span
                  className={`px-3 py-1.5 rounded-full text-xs font-semibold tracking-tight ${
                    _statusForStyle === "confirmed"
                      ? "bg-green-50 text-green-700 border border-green-200"
                      : _statusForStyle === "completed"
                      ? "bg-blue-50 text-blue-700 border border-blue-200"
                      : _statusForStyle === "pending"
                      ? "bg-yellow-50 text-yellow-700 border border-yellow-200"
                      : (_statusForStyle as string) === "pending_payment"
                      ? "bg-amber-50 text-amber-700 border border-amber-200"
                      : _statusForStyle === "cancelled"
                      ? "bg-red-50 text-red-700 border border-red-200"
                      : (_statusForStyle as string) === "started" || _statusForStyle === "in_progress"
                      ? "bg-indigo-50 text-indigo-700 border border-indigo-200"
                      : _statusForStyle === "no_show"
                      ? "bg-gray-100 text-gray-600 border border-gray-200"
                      : "bg-gray-50 text-gray-700 border border-gray-200"
                  }`}
                >
                  {lifecycleDisplay.label}
                </span>
                {(paymentDisplay.isPaymentSettled ||
                  paymentDisplay.isDepositPaid ||
                  paymentDisplay.isPartiallyRefunded ||
                  paymentDisplay.isRefunded) && (
                  <StatusPill tone={paymentDisplay.tone} className="py-1.5">
                    {paymentDisplay.label}
                  </StatusPill>
                )}
                {isGroupBooking && (
                  <span className="px-3 py-1.5 rounded-full text-xs font-semibold tracking-tight bg-violet-50 text-violet-800 border border-violet-200">
                    {t("web.accountSettings.bookings.list.group")}
                  </span>
                )}
                {Boolean(
                  (booking as { custom_offer_id?: string | null }).custom_offer_id ||
                    (booking as { custom_offer?: unknown }).custom_offer,
                ) && (
                  <span className="px-3 py-1.5 rounded-full text-xs font-semibold tracking-tight bg-fuchsia-50 text-fuchsia-800 border border-fuchsia-200">
                    {t("web.accountSettings.bookings.list.customOffer")}
                  </span>
                )}
              </div>

              {isGroupBooking && groupBookingRef ? (
                <div className="mb-2 space-y-1">
                  <p className="text-xs text-violet-700 font-medium">
                    {t("web.accountSettings.bookings.list.groupSession", { ref: groupBookingRef })}
                  </p>
                  {groupBookingId ? (
                    <Link
                      href={`/account-settings/group-bookings/${groupBookingId}`}
                      className="text-xs font-semibold text-[#FF0077] hover:underline"
                    >
                      {t("customer.mobile.screens.bookingDetail.viewGroupDetails")}
                    </Link>
                  ) : null}
                </div>
              ) : null}

              <div className="space-y-3 text-sm md:text-base text-gray-700">
                <div className="flex items-center gap-3">
                  <div className="p-2 rounded-lg bg-pink-50 border border-pink-100">
                    <Calendar className="w-4 h-4 text-[#FF0077]" />
                  </div>
                  <span className="break-words font-medium">{formatDate(booking.scheduled_at)}</span>
                </div>
                <div className="flex items-center gap-3">
                  <div className="p-2 rounded-lg bg-pink-50 border border-pink-100">
                    <Clock className="w-4 h-4 text-[#FF0077]" />
                  </div>
                  <span className="font-medium">{formatTime(booking.scheduled_at)}</span>
                </div>
                {booking.location_type === "at_salon" && (
                  <div className="flex items-center gap-3">
                    <div className="p-2 rounded-lg bg-pink-50 border border-pink-100">
                      <MapPin className="w-4 h-4 text-[#FF0077]" />
                    </div>
                    <span className="font-medium">{t("web.accountSettings.bookings.atSalon")}</span>
                  </div>
                )}
                {booking.location_type === "at_home" && (
                  <div className="flex items-center gap-3">
                    <div className="p-2 rounded-lg bg-pink-50 border border-pink-100">
                      <MapPin className="w-4 h-4 text-[#FF0077]" />
                    </div>
                    <span className="font-medium">{t("web.accountSettings.bookings.atYourLocation")}</span>
                  </div>
                )}
                {booking.services?.[0]?.staff_name && (
                  <div className="flex items-center gap-3">
                    <div className="p-2 rounded-lg bg-pink-50 border border-pink-100">
                      <User className="w-4 h-4 text-[#FF0077]" />
                    </div>
                    <span className="font-medium">{booking.services[0].staff_name}</span>
                  </div>
                )}
              </div>

              <div className="mt-6 pt-4 border-t border-gray-200/50">
                <p className="text-xl md:text-2xl font-semibold text-gray-900 mb-1">
                  {formatMoney(Number(booking.total_amount || 0), booking.currency)}
                </p>
                <p className="text-xs md:text-sm text-gray-500 font-light">
                  {t("web.accountSettings.bookings.bookingNumber", { number: booking.booking_number })}
                </p>
              </div>
            </div>

            <div className="flex flex-col gap-3 w-full sm:w-auto md:w-48 flex-shrink-0">
              <Link href={`/account-settings/bookings/${booking.id}`} className="w-full">
                <Button
                  variant="outline"
                  className="w-full border-gray-300 hover:border-[#FF0077] hover:text-[#FF0077] transition-colors"
                >
                  {t("web.accountSettings.bookings.list.viewDetails")}
                </Button>
              </Link>
              {booking.status === "confirmed" && (
                <>
                  {(booking as { customer_reschedule?: { allowed?: boolean } }).customer_reschedule
                    ?.allowed !== false && (
                    <Button
                      className="w-full bg-gradient-to-r from-[#FF0077] to-[#E6006A] hover:from-[#E6006A] hover:to-[#FF0077] text-white font-semibold shadow-md hover:shadow-lg transition-all"
                      onClick={() => {
                        router.push(
                          `/account-settings/bookings/${booking.id}/reschedule`
                        );
                      }}
                    >
                      {t("web.accountSettings.bookings.list.reschedule")}
                    </Button>
                  )}
                  <Link href={`/account-settings/bookings/${booking.id}`} className="w-full block">
                    <Button
                      variant="outline"
                      className="w-full border-red-200 text-red-600 hover:bg-red-50 hover:text-red-700"
                    >
                      {t("web.accountSettings.bookings.list.cancel")}
                    </Button>
                  </Link>
                </>
              )}
            </div>
          </div>
        </div>
        );
      })}
    </div>
  );
}
