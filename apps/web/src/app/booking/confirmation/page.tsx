"use client";

import { useEffect, useState, useRef } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { motion } from "framer-motion";
import { CheckCircle, Calendar, MapPin, Clock, Mail, Phone, Download, Share2, Plus, AlertCircle, Wallet, MessageSquare } from "lucide-react";
import { Button } from "@/components/ui/button";
import { fetcher, FetchError } from "@/lib/http/fetcher";
import { toast } from "sonner";
import { getGoogleCalendarUrl, getOutlookCalendarUrl, downloadICS } from "@/lib/calendar/ics";
import { formatCurrency } from "@/lib/utils";
import { formatBookingDateInTimeZone, formatBookingTimeInTimeZone } from "@/lib/bookings/display-datetime";
import { DEFAULT_BOOKING_DISPLAY_TIMEZONE } from "@/lib/bookings/display-invariants";
import { subtractMoney, getBookingLifecycleDisplay, getBookingPaymentDisplay, multiplyMoney, bookingProductLineLabel, collectBookingProductLines } from "@beautonomi/utils";
import LoadingTimeout from "@/components/ui/loading-timeout";
import BeautonomiHeader from "@/components/layout/beautonomi-header";
import { useRefreshAmplitudeIdentify } from "@/hooks/useAmplitude";
import { clearBookingFlowStorage } from "@/app/booking/components/booking-flow-persistence";
import { pendingConfirmationSlaDisplay, slaSettingsFromHours } from "@/lib/bookings/pending-confirmation-sla-copy";
import { useTranslation } from "@beautonomi/i18n";
import { BookingStatementPanel, type WebBookingStatement } from "@/components/receipts/BookingStatementPanel";
import { StatusPill } from "@/components/booking/StatusPill";

interface BookingDetails {
  id: string;
  booking_number: string;
  status: string;
  selected_datetime: string;
  created_at?: string;
  location_type: "at_home" | "at_salon";
  total_amount: number;
  currency: string;
  wallet_amount?: number;
  total_paid?: number;
  deposit_required?: boolean;
  payment_option?: string | null;
  /** Line items for parity with checkout summary (from `/api/me/bookings/[id]`). */
  subtotal?: number;
  tax_amount?: number;
  /** Customer-facing platform fee (same concept as legacy `service_fee_amount`). */
  platform_fee_amount?: number;
  service_fee_amount?: number;
  travel_fee?: number;
  loyalty_discount_amount?: number;
  membership_discount_amount?: number;
  promotion_discount_amount?: number;
  discount_amount?: number;
  tip_amount?: number;
  gift_card_amount?: number;
  tax_rate?: number;
  loyalty_points_used?: number;
  outstanding_balance?: number;
  is_group_booking?: boolean;
  group_booking_ref?: string | null;
  services: Array<{
    title?: string;
    offering_name?: string;
    duration?: number;
    duration_minutes?: number;
    price: number;
    staff_name?: string;
    guest_name?: string | null;
  }>;
  additional_charges?: Array<{
    id: string;
    description?: string;
    amount: number;
    currency?: string;
    status?: string;
    requested_at?: string;
    paid_at?: string | null;
  }>;
  addons?: Array<{
    title: string;
    offering_name?: string;
    price: number;
    quantity?: number;
  }>;
  products?: Array<{
    product_name?: string;
    quantity: number;
    unit_price: number;
    total_price: number;
  }>;
  address?: {
    line1: string;
    line2?: string;
    city: string;
    country: string;
  };
  location?: {
    name: string;
    address: string;
    working_hours?: Record<string, unknown> | null;
  };
  client_info?: {
    first_name: string;
    last_name: string;
    email: string;
    phone: string;
  };
  special_requests?: string;
  payment_status?: string;
  payment_provider?: string;
  statement?: WebBookingStatement;
  booking_statement_v1?: boolean;
  display_time_zone?: string | null;
  pending_confirmation_sla?: { body?: string; overnight?: boolean; lastMinute?: boolean };
  recurring_series_id?: string | null;
  provider_id?: string;
  provider?: {
    id?: string;
    business_name: string;
    phone?: string;
    email?: string;
    timezone?: string | null;
    confirmation_sla_hours?: number | null;
    unconfirmed_expire_hours_before_slot?: number | null;
  };
}

export default function BookingConfirmationPage() {
  // Legacy path — unified success lives on /checkout/success.
  const { t } = useTranslation();
  const searchParams = useSearchParams();
  const router = useRouter();
  const bookingId = searchParams.get("bookingId");
  const [booking, setBooking] = useState<BookingDetails | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // §Customer-launch (audit 2026-04): track the terminal error's HTTP status
  // so we can distinguish "booking exists but I can't see it right now"
  // (transient / optimistic success UI is fine) from "you're not allowed to
  // see this booking" (401/403 — showing a green success tick would be a lie
  // and blocks the user from recovering with a sign-in prompt).
  const [errorStatus, setErrorStatus] = useState<number | null>(null);
  const referralTracked = useRef(false);
  const refreshIdentify = useRefreshAmplitudeIdentify("client");

  useEffect(() => {
    clearBookingFlowStorage();
  }, []);

  useEffect(() => {
    if (bookingId) {
      router.replace(
        `/checkout/success?booking_id=${encodeURIComponent(bookingId)}`,
      );
    }
  }, [bookingId, router]);

  useEffect(() => {
    if (!bookingId) {
      setError(t("web.booking.confirmation.bookingIdNotFound"));
      setIsLoading(false);
      return;
    }

    const loadBooking = async () => {
      setIsLoading(true);
      // Retry while the booking/payment write catches up; card payments may be
      // confirmed by Paystack just before webhook reconciliation completes.
      const delays = [0, 1000, 2500, 4000, 6000];
      let lastErr: unknown = null;
      for (const delay of delays) {
        if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        try {
          const response = await fetcher.get<{ data: BookingDetails }>(
            `/api/me/bookings/${bookingId}`
          );
          setBooking(response.data);
          const paymentStatus = String(response.data?.payment_status || "").toLowerCase();
          const paymentProvider = String(response.data?.payment_provider || "").toLowerCase();
          const shouldKeepPollingPayment =
            paymentStatus === "pending" &&
            paymentProvider !== "cash" &&
            delay !== delays[delays.length - 1];
          if (shouldKeepPollingPayment) {
            continue;
          }
          refreshIdentify();
          setIsLoading(false);
          return;
        } catch (err) {
          lastErr = err;
          // Only retry on 404 (booking may not be visible yet); bail immediately on other errors
          if (err instanceof FetchError && err.status !== 404) break;
        }
      }
      const errorMessage =
        lastErr instanceof FetchError
          ? lastErr.message
          : t("web.booking.confirmation.loadFailed");
      setError(errorMessage);
      setErrorStatus(lastErr instanceof FetchError ? lastErr.status : null);
      console.error("Error loading booking:", lastErr);
      setIsLoading(false);
    };

    loadBooking();
  }, [bookingId]);

  // Attribute referral when booking is eligible (paid etc.). Only mark fired after success so
  // a failed "not yet paid" response can retry when the user returns after payment.
  useEffect(() => {
    if (!bookingId || !booking || referralTracked.current) return;
    fetcher
      .post("/api/me/referrals/track", { booking_id: bookingId })
      .then(() => {
        referralTracked.current = true;
      })
      .catch((err) => {
        if (
          err instanceof FetchError &&
          (err.status === 400 || err.status === 404 || err.status === 503)
        ) {
          return;
        }
      });
  }, [bookingId, booking]);

  const handleDownloadReceipt = () => {
    // Same-tab navigation keeps session cookies reliable (new tabs can race auth on some setups).
    const id = searchParams.get("bookingId") || searchParams.get("booking_id");
    if (id) {
      router.push(`/account-settings/bookings/${id}/receipt`);
    } else {
      window.print();
    }
  };

  const handleShare = async () => {
    if (!booking?.id) return;
    try {
      const { shareCustomerBookingReceiptWeb } = await import("@/lib/receipts/share-receipt-client");
      const result = await shareCustomerBookingReceiptWeb(booking.id);
      if (result === "copied") {
        toast.success(t("web.booking.confirmation.receiptCopied"));
      }
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t("web.booking.confirmation.couldNotShare"));
    }
  };

  const totalDurationMinutes = booking?.services?.reduce((sum, s) => sum + (s.duration || s.duration_minutes || 0), 0) ?? 0;
  const bookingStart = booking?.selected_datetime ? new Date(booking.selected_datetime) : null;
  const bookingEnd = bookingStart
    ? new Date(bookingStart.getTime() + totalDurationMinutes * 60 * 1000)
    : null;
  const locationStr =
    !booking || booking.location_type === "at_home"
      ? booking?.address
        ? `${booking.address.line1}${booking.address.line2 ? `, ${booking.address.line2}` : ""}, ${booking.address.city}`
        : t("web.booking.confirmation.addressTbd")
      : booking?.location?.address ?? booking?.location?.name ?? booking?.provider?.business_name ?? t("web.booking.confirmation.salonFallback");
  const calendarEvent =
    bookingStart && bookingEnd
      ? {
          title: t("web.booking.confirmation.appointmentWith", { name: booking.provider?.business_name || t("web.booking.confirmation.providerFallback") }),
          description: t("web.booking.confirmation.calendarDescription", {
            number: booking.booking_number,
            services: booking.services?.map((svc) => t("web.booking.confirmation.serviceDurationLine", {
              name: svc.title || svc.offering_name || t("web.booking.confirmation.serviceFallback"),
              minutes: svc.duration || svc.duration_minutes || 0,
            })).join("\n") ?? "",
          }),
          location: locationStr,
          start: bookingStart,
          end: bookingEnd,
        }
      : null;

  if (isLoading) {
    return (
      <div className="min-h-screen bg-white">
        <BeautonomiHeader />
        <div className="flex items-center justify-center min-h-[60vh]">
          <LoadingTimeout loadingMessage={t("web.booking.confirmation.loadingMessage")} />
        </div>
      </div>
    );
  }

  if (error || !booking) {
    // §Customer-launch (audit 2026-04): only show the optimistic "Booking
    // Confirmed!" tick when the detail fetch failed transiently (e.g. the
    // booking isn't yet visible to our API user, or a 5xx).  For 401/403 we
    // cannot truthfully claim success — either the session is missing or
    // the user doesn't own this booking — so we show an auth/forbidden
    // error with a sign-in CTA instead.
    const isAuthError = errorStatus === 401 || errorStatus === 403;
    if (bookingId && isAuthError) {
      return (
        <div className="min-h-screen bg-white">
          <BeautonomiHeader />
          <div className="flex items-center justify-center min-h-[60vh] px-4">
            <div className="text-center max-w-md">
              <h1 className="text-2xl font-semibold text-gray-900 mb-2">
                {errorStatus === 401 ? t("web.booking.confirmation.pleaseSignIn") : t("web.booking.confirmation.cantViewBooking")}
              </h1>
              <p className="text-gray-600 mb-6">
                {errorStatus === 401
                  ? t("web.booking.confirmation.sessionExpired")
                  : t("web.booking.confirmation.wrongAccount")}
              </p>
              <div className="flex flex-col sm:flex-row gap-3 justify-center">
                <Button
                  onClick={() => router.push(`/auth?redirect=${encodeURIComponent(`/booking/confirmation?bookingId=${bookingId}`)}`)}
                  className="bg-primary hover:bg-primary-hover"
                >
                  {t("web.booking.confirmation.signIn")}
                </Button>
                <Button variant="outline" onClick={() => router.push("/")}>{t("web.booking.confirmation.goHome")}</Button>
              </div>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div className="min-h-screen bg-white">
        <BeautonomiHeader />
        <div className="flex items-center justify-center min-h-[60vh] px-4">
          <div className="text-center max-w-md">
            {/* Show success tick when booking was just created but details couldn't load transiently */}
            {bookingId ? (
              <>
                <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-green-100 mb-4">
                  <CheckCircle className="w-8 h-8 text-green-600" />
                </div>
                <h1 className="text-2xl font-semibold text-gray-900 mb-2">{t("web.booking.confirmation.bookingSubmitted")}</h1>
                <p className="text-gray-500 text-sm mb-6">
                  {t("web.booking.confirmation.bookingCreatedDetailsFailed")}
                </p>
                <div className="flex flex-col sm:flex-row gap-3 justify-center">
                  <Button
                    onClick={() => router.push(bookingId ? `/account-settings/bookings/${bookingId}` : "/account-settings/bookings")}
                    className="bg-primary hover:bg-primary-hover"
                  >
                    {t("web.booking.confirmation.viewBooking")}
                  </Button>
                  <Button variant="outline" onClick={() => router.push("/")}>
                    {t("web.booking.confirmation.goHome")}
                  </Button>
                </div>
              </>
            ) : (
              <>
                <h1 className="text-2xl font-semibold text-gray-900 mb-2">
                  {t("web.booking.confirmation.bookingNotFound")}
                </h1>
                <p className="text-gray-600 mb-6">{error || t("web.booking.confirmation.unableToLoad")}</p>
                <Button onClick={() => router.push("/")} className="bg-primary hover:bg-primary-hover">
                  {t("web.booking.confirmation.goHome")}
                </Button>
              </>
            )}
          </div>
        </div>
      </div>
    );
  }

  const bookingDateRaw = booking.selected_datetime;
  const bookingTz = booking.display_time_zone || DEFAULT_BOOKING_DISPLAY_TIMEZONE;
  const bookingDate = new Date(bookingDateRaw);
  const lifecycleDisplay = getBookingLifecycleDisplay({
    status: booking.status,
    providerName: booking.provider?.business_name,
    paymentStatus: booking.payment_status,
    outstandingBalance: booking.outstanding_balance,
  });
  const paymentDisplay = getBookingPaymentDisplay({
    paymentStatus: booking.payment_status,
    paymentProvider: booking.payment_provider,
    outstandingBalance: booking.outstanding_balance,
    paymentOption: booking.payment_option,
    depositRequired: booking.deposit_required,
  });
  const walletPaid = Math.max(0, Number(booking.wallet_amount || 0));
  const giftCardPaid = Math.max(0, Number(booking.gift_card_amount || 0));
  const totalPaid = Math.max(0, Number(booking.total_paid || 0));
  const otherPaid = Math.max(0, subtractMoney(subtractMoney(totalPaid, walletPaid), giftCardPaid));

  return (
    <div className="min-h-screen bg-gray-50">
      <BeautonomiHeader />
      
      <div className="max-w-2xl mx-auto px-4 py-8">
        {/* Success Header — status-aware */}
        <motion.div
          initial={{ opacity: 0, y: -20 }}
          animate={{ opacity: 1, y: 0 }}
          className="text-center mb-8"
        >
          <motion.div
            initial={{ scale: 0 }}
            animate={{ scale: 1 }}
            transition={{ type: "spring", stiffness: 200, damping: 15 }}
            className="inline-block mb-4"
          >
            {lifecycleDisplay.tone === "success" || lifecycleDisplay.tone === "info" ? (
              <CheckCircle className="w-20 h-20 text-green-500" />
            ) : (
              <AlertCircle className="w-20 h-20 text-yellow-500" />
            )}
          </motion.div>
          <h1 className="text-3xl font-bold text-gray-900 mb-2">
            {lifecycleDisplay.title}
          </h1>
          <p className="text-gray-600">
            {paymentDisplay.isPaymentSettled || paymentDisplay.isDepositPaid
              ? `${paymentDisplay.description} ${lifecycleDisplay.description}`
              : lifecycleDisplay.isPaymentInProgress
                ? t("web.booking.confirmation.paymentStillConfirming")
                : lifecycleDisplay.description}
          </p>
          {lifecycleDisplay.isAwaitingProviderConfirmation && !booking.recurring_series_id && (
            <div className="mt-3 inline-flex items-center gap-2 bg-yellow-50 border border-yellow-200 rounded-full px-4 py-1.5 text-sm text-yellow-800">
              <Clock className="w-4 h-4" />
              {booking.pending_confirmation_sla?.body ??
                pendingConfirmationSlaDisplay({
                  scheduledAt: booking.selected_datetime,
                  createdAt: booking.created_at,
                  paymentStatus: booking.payment_status,
                  timezone: booking.provider?.timezone ?? booking.display_time_zone,
                  workingHours: (booking.location?.working_hours ?? null) as
                    | import("@/lib/bookings/lifecycle-deadlines").WorkingHoursJson
                    | null,
                  settings: slaSettingsFromHours(booking.provider),
                }).body}
            </div>
          )}
          <p className="text-sm text-gray-500 mt-2">
            {t("web.booking.confirmation.bookingNumber", { number: booking.booking_number })}
          </p>
          {booking.is_group_booking && booking.group_booking_ref && (
            <p className="text-sm text-gray-600 mt-2">
              {t("web.booking.confirmation.groupReference")} <span className="font-medium text-gray-800">{booking.group_booking_ref}</span>
            </p>
          )}
        </motion.div>

        {/* Booking Details Card */}
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.2 }}
          className="bg-white rounded-xl shadow-lg overflow-hidden mb-6"
        >
          <div className="p-6 space-y-6">
            {/* Date & Time */}
            <div className="flex items-start gap-4">
              <div className="p-3 bg-pink-50 rounded-lg">
                <Calendar className="w-6 h-6 text-primary" />
              </div>
              <div className="flex-1">
                <h3 className="font-semibold text-gray-900 mb-1">{t("web.booking.confirmation.dateAndTime")}</h3>
                <p className="text-gray-600">{formatBookingDateInTimeZone(bookingDateRaw, bookingTz)}</p>
                <p className="text-gray-600">{formatBookingTimeInTimeZone(bookingDateRaw, bookingTz)}</p>
              </div>
            </div>

            {/* Location */}
            <div className="flex items-start gap-4">
              <div className="p-3 bg-pink-50 rounded-lg">
                <MapPin className="w-6 h-6 text-primary" />
              </div>
              <div className="flex-1">
                <h3 className="font-semibold text-gray-900 mb-1">
                  {booking.location_type === "at_home" ? t("web.booking.confirmation.houseCall") : t("web.booking.confirmation.atTheSalon")}
                </h3>
                {booking.location_type === "at_home" && booking.address ? (
                  <p className="text-gray-600">
                    {booking.address.line1}
                    {booking.address.line2 && `, ${booking.address.line2}`}
                    <br />
                    {booking.address.city}, {booking.address.country}
                  </p>
                ) : booking.location ? (
                  <p className="text-gray-600">{booking.location.address}</p>
                ) : (
                  <p className="text-gray-600">{booking.provider?.business_name}</p>
                )}
              </div>
            </div>

            {/* Services */}
            <div className="border-t pt-6">
              <h3 className="font-semibold text-gray-900 mb-4">{t("web.booking.confirmation.services")}</h3>
              <div className="space-y-3">
                {booking.services.map((service, index) => {
                  const serviceTitle = service.title || service.offering_name || t("web.booking.confirmation.serviceFallback");
                  const serviceDuration = service.duration || service.duration_minutes || 0;
                  return (
                    <div key={index} className="flex justify-between items-start">
                      <div className="flex-1">
                        <p className="font-medium text-gray-900">{serviceTitle}</p>
                        {service.guest_name && (
                          <p className="text-sm text-gray-600">{t("web.booking.confirmation.guest", { name: service.guest_name })}</p>
                        )}
                        {service.staff_name && (
                          <p className="text-sm text-gray-600">{t("web.booking.confirmation.withStaff", { name: service.staff_name })}</p>
                        )}
                        {serviceDuration > 0 && (
                          <p className="text-sm text-gray-500">
                            <Clock className="w-3 h-3 inline me-1" />
                            {t("web.booking.confirmation.durationMin", { count: serviceDuration })}
                          </p>
                        )}
                      </div>
                      <p className="font-semibold text-gray-900">
                        {formatCurrency(service.price, booking.currency)}
                      </p>
                    </div>
                  );
                })}
                {booking.addons && booking.addons.length > 0 && (
                  <>
                    {booking.addons.map((addon, index) => (
                      <div key={`addon-${index}`} className="flex justify-between items-start ps-4">
                        <div className="flex-1">
                          <p className="text-gray-600">+ {addon.title || addon.offering_name || t("web.booking.confirmation.addonFallback")}{(addon.quantity ?? 1) > 1 ? ` ×${addon.quantity}` : ""}</p>
                        </div>
                        <p className="font-semibold text-gray-900">
                          {formatCurrency(multiplyMoney(addon.price, addon.quantity ?? 1), booking.currency)}
                        </p>
                      </div>
                    ))}
                  </>
                )}
                {collectBookingProductLines(booking).map((line) => (
                      <div key={line.id} className="flex justify-between items-start ps-4">
                        <div className="flex-1">
                          <p className="text-gray-600">{line.name === "Product" ? t("web.booking.confirmation.productFallback") : bookingProductLineLabel(line)}</p>
                        </div>
                        <p className="font-semibold text-gray-900">
                          {formatCurrency(line.totalPrice, booking.currency)}
                        </p>
                      </div>
                    ))}
              </div>
            </div>

            {/* Additional charges (post-booking add-ons) */}
            {booking.additional_charges && booking.additional_charges.length > 0 && (
              <div className="border-t pt-6">
                <h3 className="font-semibold text-gray-900 mb-3">{t("web.booking.confirmation.additionalCharges")}</h3>
                <div className="space-y-3">
                  {booking.additional_charges.map((charge) => {
                    const cur = charge.currency ?? booking.currency;
                    const unpaid =
                      charge.status === "pending" || charge.status === "approved";
                    return (
                      <div
                        key={charge.id}
                        className={`rounded-lg border p-3 text-sm ${
                          charge.status === "paid"
                            ? "bg-green-50 border-green-200"
                            : unpaid
                              ? "bg-amber-50 border-amber-200"
                              : charge.status === "rejected"
                                ? "bg-gray-50 border-gray-200"
                                : "bg-gray-50 border-gray-200"
                        }`}
                      >
                        <div className="flex justify-between items-start gap-2">
                          <div className="flex-1 min-w-0">
                            <p className="font-medium text-gray-900">{charge.description || t("web.booking.confirmation.additionalChargeFallback")}</p>
                            <p className="text-gray-600 mt-0.5">{formatCurrency(charge.amount, cur)}</p>
                            {charge.paid_at && (
                              <p className="text-xs text-gray-500 mt-1">
                                {t("web.booking.confirmation.paidOn", { date: new Date(charge.paid_at).toLocaleDateString() })}
                              </p>
                            )}
                          </div>
                          {charge.status && (
                            <span
                              className={`shrink-0 px-2 py-0.5 rounded text-xs font-medium capitalize ${
                                charge.status === "paid"
                                  ? "bg-green-100 text-green-800"
                                  : unpaid
                                    ? "bg-amber-100 text-amber-900"
                                    : charge.status === "rejected"
                                      ? "bg-red-100 text-red-800"
                                      : "bg-gray-100 text-gray-800"
                              }`}
                            >
                              {({
                                paid: t("web.booking.confirmation.chargeStatusPaid"),
                                pending: t("web.booking.confirmation.chargeStatusPending"),
                                approved: t("web.booking.confirmation.chargeStatusApproved"),
                                rejected: t("web.booking.confirmation.chargeStatusRejected"),
                                refunded: t("web.booking.confirmation.chargeStatusRefunded"),
                                partially_refunded: t("web.booking.confirmation.chargeStatusPartiallyRefunded"),
                              } as Record<string, string>)[charge.status ?? ""] ?? t("web.booking.confirmation.additionalCharges")}
                            </span>
                          )}
                        </div>
                        {unpaid && bookingId && (
                          <Button
                            type="button"
                            size="sm"
                            className="mt-2 w-full sm:w-auto bg-primary hover:bg-primary-hover"
                            onClick={() =>
                              router.push(`/account-settings/bookings/${bookingId}/pay-additional/${charge.id}`)
                            }
                          >
                            {t("web.booking.confirmation.payNow")}
                          </Button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {booking.booking_statement_v1 !== false && booking.statement?.totals ? (
              <div className="border-t pt-4">
                <BookingStatementPanel statement={booking.statement} />
              </div>
            ) : (
            <>
            {/* Price breakdown — matches checkout when fees/taxes/loyalty apply */}
            {(() => {
              const travel = booking.travel_fee ?? 0;
              const sub = Math.max(0, Number(booking.subtotal ?? 0));
              const tax = booking.tax_amount ?? 0;
              const taxRate = booking.tax_rate ?? 0;
              const svcFee =
                Number(booking.platform_fee_amount ?? 0) || Number(booking.service_fee_amount ?? 0);
              const loyalty = booking.loyalty_discount_amount ?? 0;
              const loyaltyPtsUsed = booking.loyalty_points_used ?? 0;
              const membership = booking.membership_discount_amount ?? 0;
              const promo = booking.promotion_discount_amount ?? 0;
              const coupon = booking.discount_amount ?? 0;
              const tip = booking.tip_amount ?? 0;
              const giftCard = booking.gift_card_amount ?? 0;
              const hasBreakdown =
                sub > 0 ||
                tax > 0 ||
                svcFee > 0 ||
                travel > 0 ||
                loyalty > 0 ||
                membership > 0 ||
                promo > 0 ||
                coupon > 0 ||
                tip > 0 ||
                giftCard > 0;
              // Show summary when any line item exists, or when only a platform fee applies (e.g. subtotal 0 after discounts).
              if (!hasBreakdown && !(svcFee > 0)) return null;
              // Always show Subtotal when there is any breakdown to display — hiding it when
              // sub === 0 (data drift) leaves a confusing gap between the line items and Total.
              const showSubtotal = sub > 0 || hasBreakdown;
              return (
                <div className="border-t pt-4 space-y-1.5 text-sm">
                  <h3 className="font-semibold text-gray-900 mb-2">{t("web.booking.confirmation.summary")}</h3>
                  {showSubtotal && (
                    <div className="flex justify-between text-gray-600">
                      <span>{t("web.booking.confirmation.subtotal")}</span>
                      <span>{formatCurrency(sub, booking.currency)}</span>
                    </div>
                  )}
                  {loyalty > 0 && (
                    <div className="flex justify-between text-green-700">
                      <span>
                        {loyaltyPtsUsed > 0
                          ? t("web.booking.confirmation.loyaltyWithPts", { pts: loyaltyPtsUsed.toLocaleString() })
                          : t("web.booking.confirmation.loyalty")}
                      </span>
                      <span>−{formatCurrency(loyalty, booking.currency)}</span>
                    </div>
                  )}
                  {membership > 0 && (
                    <div className="flex justify-between text-green-700">
                      <span>{t("web.booking.confirmation.membership")}</span>
                      <span>−{formatCurrency(membership, booking.currency)}</span>
                    </div>
                  )}
                  {promo > 0 && (
                    <div className="flex justify-between text-green-700">
                      <span>{t("web.booking.confirmation.promotion")}</span>
                      <span>−{formatCurrency(promo, booking.currency)}</span>
                    </div>
                  )}
                  {coupon > 0 && (
                    <div className="flex justify-between text-green-700">
                      <span>{t("web.booking.confirmation.discount")}</span>
                      <span>−{formatCurrency(coupon, booking.currency)}</span>
                    </div>
                  )}
                  {giftCard > 0 && (
                    <div className="flex justify-between text-green-700">
                      <span>{t("web.booking.confirmation.giftCard")}</span>
                      <span>−{formatCurrency(giftCard, booking.currency)}</span>
                    </div>
                  )}
                  {travel > 0 && (
                    <div className="flex justify-between text-gray-600">
                      <span>{t("web.booking.confirmation.travel")}</span>
                      <span>{formatCurrency(travel, booking.currency)}</span>
                    </div>
                  )}
                  {tax > 0 && (
                    <div className="flex justify-between text-gray-600">
                      <span>
                        {taxRate > 0
                          ? t("web.booking.confirmation.taxWithRate", { rate: taxRate })
                          : t("web.booking.confirmation.tax")}
                      </span>
                      <span>{formatCurrency(tax, booking.currency)}</span>
                    </div>
                  )}
                  {svcFee > 0 && (
                    <div className="flex justify-between text-gray-600">
                      <span>{t("web.booking.confirmation.platformFee")}</span>
                      <span>{formatCurrency(svcFee, booking.currency)}</span>
                    </div>
                  )}
                  {tip > 0 && (
                    <div className="flex justify-between text-gray-600">
                      <span>{t("web.booking.confirmation.tip")}</span>
                      <span>{formatCurrency(tip, booking.currency)}</span>
                    </div>
                  )}
                </div>
              );
            })()}

            {/* Total */}
            <div className="border-t pt-4 space-y-2">
              <div className="flex justify-between items-center">
                <span className="text-lg font-semibold text-gray-900">{t("web.booking.confirmation.total")}</span>
                <span className="text-2xl font-bold text-primary">
                  {formatCurrency(booking.total_amount, booking.currency)}
                </span>
              </div>
              {/* Show tender lines without double-counting wallet/gift in total_paid. */}
              {walletPaid > 0 && (
                <div className="flex justify-between items-center text-sm text-green-700">
                  <span className="flex items-center gap-1.5">
                    <Wallet className="w-3.5 h-3.5" />
                    {t("web.booking.confirmation.paidWithWallet")}
                  </span>
                  <span className="font-medium">{formatCurrency(walletPaid, booking.currency)}</span>
                </div>
              )}
              {giftCardPaid > 0 && (
                <div className="flex justify-between items-center text-sm text-blue-700">
                  <span>{t("web.booking.confirmation.paidWithGiftCard")}</span>
                  <span className="font-medium">{formatCurrency(giftCardPaid, booking.currency)}</span>
                </div>
              )}
              {otherPaid > 0 && (
                <div className="flex justify-between items-center text-sm text-gray-600">
                  <span>{booking.payment_provider === "cash" ? t("web.booking.confirmation.cashRecorded") : t("web.booking.confirmation.paidOnline")}</span>
                  <span className="font-medium">{formatCurrency(otherPaid, booking.currency)}</span>
                </div>
              )}
              {typeof booking.outstanding_balance === "number" && booking.outstanding_balance > 0 && (
                <div className="mt-2 rounded-lg bg-amber-50 border border-amber-200 px-3 py-2">
                  <p className="text-sm text-amber-900 font-medium">
                    {t("web.booking.confirmation.amountDue", { amount: formatCurrency(booking.outstanding_balance, booking.currency) })}
                  </p>
                </div>
              )}
              {booking.payment_provider === "cash" ? (
                <div className="mt-2 rounded-lg bg-amber-50 border border-amber-200 px-3 py-2">
                  <p className="text-sm text-amber-800 font-medium">
                    {booking.location_type === "at_home"
                      ? t("web.booking.confirmation.cashOnArrival")
                      : t("web.booking.confirmation.cashAtSalon")}
                  </p>
                </div>
              ) : (
                <p className="text-sm text-gray-500 mt-1">
                  {t("web.booking.confirmation.paymentStatus")}{" "}
                  <StatusPill tone={paymentDisplay.tone} className="ms-1 px-2 py-0.5 align-middle">
                    {paymentDisplay.label}
                  </StatusPill>
                </p>
              )}
            </div>
            </>
            )}

            {/* Special Requests */}
            {booking.special_requests && (
              <div className="border-t pt-4">
                <h3 className="font-semibold text-gray-900 mb-2">{t("web.booking.confirmation.specialRequests")}</h3>
                <p className="text-gray-600">{booking.special_requests}</p>
              </div>
            )}

            {/* Provider Contact */}
            {booking.provider && (
              <div className="border-t pt-4">
                <h3 className="font-semibold text-gray-900 mb-3">{t("web.booking.confirmation.providerContact")}</h3>
                <div className="space-y-2">
                  <p className="text-gray-900 font-medium">{booking.provider.business_name}</p>
                  {booking.provider.phone && (
                    <p className="text-gray-600 flex items-center gap-2">
                      <Phone className="w-4 h-4" />
                      {booking.provider.phone}
                    </p>
                  )}
                  {booking.provider.email && (
                    <p className="text-gray-600 flex items-center gap-2">
                      <Mail className="w-4 h-4" />
                      {booking.provider.email}
                    </p>
                  )}
                  {/*
                    §Customer-launch (audit 2026-04): deep-link into the
                    in-app messaging inbox preloaded with this provider +
                    booking context, so customers can reach the provider
                    immediately after booking without digging through menus.
                  */}
                  {(booking.provider.id || booking.provider_id) && (
                    <div className="pt-2">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          const pid = booking.provider?.id || booking.provider_id;
                          router.push(`/account-settings/messages?provider=${encodeURIComponent(pid!)}&bookingId=${encodeURIComponent(booking.id)}`);
                        }}
                      >
                        <MessageSquare className="w-4 h-4 me-2" />
                        {t("web.booking.confirmation.messageProvider")}
                      </Button>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </motion.div>

        {/* Add to calendar */}
        {calendarEvent && (
          <div className="mb-6">
            <p className="text-sm font-medium text-gray-700 mb-2">{t("web.booking.confirmation.addToCalendar")}</p>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => window.open(getGoogleCalendarUrl(calendarEvent), "_blank")}
              >
                <Plus className="w-4 h-4 me-1" />
                {t("web.booking.confirmation.googleCalendar")}
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => window.open(getOutlookCalendarUrl(calendarEvent), "_blank")}
              >
                {t("web.booking.confirmation.outlook")}
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  downloadICS(calendarEvent, `booking-${booking.booking_number}.ics`);
                }}
              >
                {t("web.booking.confirmation.icsFile")}
              </Button>
            </div>
          </div>
        )}

        {/* Action Buttons */}
        <div className="flex flex-col sm:flex-row gap-3">
          <Button
            onClick={handleDownloadReceipt}
            variant="outline"
            className="flex-1 touch-target"
          >
            <Download className="w-4 h-4 me-2" />
            {t("web.booking.confirmation.downloadReceipt")}
          </Button>
          <Button
            onClick={handleShare}
            variant="outline"
            className="flex-1 touch-target"
          >
            <Share2 className="w-4 h-4 me-2" />
            {t("web.booking.confirmation.share")}
          </Button>
          <Button
            onClick={() => router.push(bookingId ? `/account-settings/bookings/${bookingId}` : "/account-settings/bookings")}
            className="flex-1 bg-primary hover:bg-primary-hover touch-target"
          >
            {t("web.booking.confirmation.viewBooking")}
          </Button>
        </div>

        {/* Help Text — status-aware. Use the resolved lifecycle so a stuck
            `pending_payment` booking that has actually paid shows the
            "awaiting provider confirmation" copy, not generic "next steps". */}
        <div className={`mt-8 p-4 rounded-lg ${lifecycleDisplay.isAwaitingProviderConfirmation ? "bg-yellow-50 border border-yellow-200" : "bg-blue-50"}`}>
          <p className={`text-sm ${lifecycleDisplay.isAwaitingProviderConfirmation ? "text-yellow-900" : "text-blue-900"}`}>
            <strong>{t("web.booking.confirmation.whatsNext")}</strong>{" "}
            {booking.payment_provider === "cash"
              ? booking.location_type === "at_home"
                ? t("web.booking.confirmation.cashHomeInstructions")
                : t("web.booking.confirmation.cashSalonInstructions")
              : lifecycleDisplay.isAwaitingProviderConfirmation
                ? t("web.booking.confirmation.pendingConfirmInstructions")
                : t("web.booking.confirmation.confirmationEmail")}{" "}
            {!lifecycleDisplay.isAwaitingProviderConfirmation && (
              <>
                {" "}
                {t("web.booking.confirmation.manageChangesBefore")}{" "}
                <a href="/account-settings/bookings" className="text-primary underline">
                  {t("web.booking.confirmation.yourBookingsPage")}
                </a>
                . {t("web.booking.confirmation.seeOur")}{" "}
                <a href="/learn/article/canceling-your-booking" className="text-primary underline">
                  {t("web.booking.confirmation.cancellationGuide")}
                </a>{" "}
                {t("web.booking.confirmation.forRefundDetails")}
              </>
            )}
          </p>
        </div>
      </div>
    </div>
  );
}
