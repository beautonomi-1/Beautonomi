"use client";

import { useEffect, useState, useRef } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { fetcher } from "@/lib/http/fetcher";
import { toast } from "sonner";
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
import { Calendar, MapPin, User, X, Plus, Printer } from "lucide-react";
import { formatDate, formatTime } from "@/lib/utils";
import {
  getGoogleCalendarUrl,
  getOutlookCalendarUrl,
  downloadICS,
} from "@/lib/calendar/ics";
import { PortalErrorState } from "../components/portal-error-state";
import { PortalBookingSkeleton } from "../components/portal-skeleton";
import {
  getCustomerEtaUiParts,
  isBookingArrivalVerificationActive,
  isBookingJourneyLive,
} from "@beautonomi/utils";

interface Booking {
  id: string;
  booking_number: string;
  scheduled_at: string;
  status: string;
  payment_status?: string | null;
  deposit_due_at?: string | null;
  deposit_amount?: number;
  total_amount?: number;
  currency?: string;
  pay_page_path?: string;
  location_type: 'at_salon' | 'at_home';
  address?: {
    line1: string;
    city: string;
    country: string;
  };
  location?: {
    name: string;
    address: string;
  };
  services: Array<{
    title: string;
    duration_minutes: number;
    staff_name?: string;
  }>;
  provider: {
    name: string;
  };
  customer: {
    name: string;
    email: string;
    is_shadow?: boolean;
  };
  total_duration_minutes?: number;
  current_stage?: string | null;
  provider_en_route_at?: string | null;
  provider_arrived_at?: string | null;
  estimated_arrival?: string | null;
  arrival_otp?: string;
  arrival_otp_expires_at?: string | null;
  arrival_otp_verified?: boolean;
  qr_code_data?: Record<string, unknown>;
  qr_code_expires_at?: string | null;
  qr_code_verified?: boolean;
  customer_reschedule?: { allowed?: boolean; code?: string; hours_before?: number };
}

export default function PortalBookingPage() {
  const searchParams = useSearchParams();
  const router = useRouter();
  const token = searchParams.get('token');
  const [booking, setBooking] = useState<Booking | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);
  const [cancelDialogMessage, setCancelDialogMessage] = useState(
    "Are you sure you want to cancel this booking? This action cannot be undone.",
  );

  const normalizeError = (msg: string): string => {
    if (!msg) return "Unable to load booking. The link may be invalid or expired.";
    const lower = msg.toLowerCase();
    if (lower.includes("token not found") || lower.includes("invalid or expired")) {
      return "This link is invalid or has expired. Please use the link from your booking confirmation email or SMS.";
    }
    if (lower.includes("token required") || lower.includes("access token")) {
      return "No access link provided. Please use the link from your booking confirmation.";
    }
    if (lower.includes("booking not found")) {
      return "Booking not found. The link may be invalid or the booking may have been removed.";
    }
    return msg;
  };

  useEffect(() => {
    if (!token) {
      setError("no_token");
      setLoading(false);
      return;
    }

    loadBooking();
  }, [token]);

  useEffect(() => {
    if (!token || !booking) return;
    const stage = booking.current_stage;
    if (stage !== "provider_on_way" && stage !== "provider_arrived") return;
    const interval = setInterval(() => loadBooking(), 15000);
    return () => clearInterval(interval);
  }, [token, booking?.current_stage, booking?.id]);

  const loadBooking = async () => {
    try {
      const response = await fetcher.get<{ data: Booking }>(
        `/api/portal/booking?token=${token}`
      );
      setBooking(response.data);
      setError(null);
    } catch (err: any) {
      setError(normalizeError(err?.message || "Failed to load booking"));
      toast.error(normalizeError(err?.message || "Failed to load booking"));
    } finally {
      setLoading(false);
    }
  };

  const openCancelDialog = async () => {
    if (!booking || !token) return;
    let promptMessage =
      "Are you sure you want to cancel this booking? This action cannot be undone.";
    try {
      const preview = await fetcher.get<{
        data: {
          allowed: boolean;
          reason?: string;
          currency?: string;
          expected_cancellation_fee?: number;
          expected_wallet_refund?: number;
          is_late_cancellation?: boolean;
          refund_capped_by_paid_amount?: boolean;
        };
      }>(`/api/portal/booking/cancel-preview?token=${token}`, { cache: "no-store", staleTimeMs: 0 });
      const p = preview.data;
      if (!p?.allowed) {
        toast.error(p?.reason || "Cancellation is not allowed for this booking.");
        return;
      }
      const cur = p.currency || booking.currency;
      const fee = Number(p.expected_cancellation_fee ?? 0);
      const refund = Number(p.expected_wallet_refund ?? 0);
      const capNote =
        p.refund_capped_by_paid_amount === true
          ? " Your wallet refund is capped by the amount you have already paid."
          : "";
      promptMessage =
        `Estimated cancellation fee: ${cur} ${fee.toFixed(2)}. ` +
        `Estimated wallet refund: ${cur} ${refund.toFixed(2)}.${capNote} ` +
        (p.is_late_cancellation
          ? "You are inside the late-cancellation window."
          : "You are within the normal cancellation window.");
    } catch {
      // Fallback to generic confirmation
    }
    setCancelDialogMessage(promptMessage);
    setCancelDialogOpen(true);
  };

  const confirmCancelBooking = async () => {
    if (!token) return;
    setCancelDialogOpen(false);
    setActionLoading("cancel");
    try {
      await fetcher.post(`/api/portal/booking/cancel?token=${token}`);
      toast.success("Booking cancelled successfully");
      await loadBooking();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to cancel booking";
      toast.error(message);
    } finally {
      setActionLoading(null);
    }
  };

  const handleReschedule = () => {
    router.push(`/portal/booking/reschedule?token=${token}`);
  };

  const handleResendArrivalCode = async () => {
    if (!token) return;
    setActionLoading("resend_otp");
    try {
      await fetcher.post(`/api/portal/booking/resend-arrival-otp?token=${token}`);
      toast.success("Verification code refreshed.");
      await loadBooking();
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Failed to refresh code";
      toast.error(message);
    } finally {
      setActionLoading(null);
    }
  };

  if (loading) {
    return <PortalBookingSkeleton />;
  }

  if (error || !booking) {
    return (
      <PortalErrorState
        error={error}
        isNoToken={error === "no_token"}
        onGoHome={() => router.push("/")}
        onLearnMore={() => router.push("/portal")}
      />
    );
  }

  const isCancelled = booking.status === 'cancelled';
  const isPast = new Date(booking.scheduled_at) < new Date();
  const rescheduleAllowed = booking.customer_reschedule?.allowed !== false;
  const rescheduleCutoffNote =
    booking.customer_reschedule?.allowed === false &&
    booking.customer_reschedule?.code === "CUSTOMER_RESCHEDULE_CUTOFF";
  const printRef = useRef<HTMLDivElement>(null);

  const totalDuration = booking.total_duration_minutes ?? booking.services.reduce((s, svc) => s + svc.duration_minutes, 0);
  const startDate = new Date(booking.scheduled_at);
  const endDate = new Date(startDate.getTime() + totalDuration * 60000);
  const locationStr = booking.location_type === 'at_salon'
    ? booking.location?.name || booking.location?.address || 'Salon'
    : booking.address
    ? `${booking.address.line1}, ${booking.address.city}`
    : 'Address TBD';
  const calendarEvent = {
    title: `Beauty appointment with ${booking.provider.name}`,
    description: `Booking #${booking.booking_number}\n${booking.services.map(s => `${s.title} (${s.duration_minutes} min)`).join('\n')}`,
    location: locationStr,
    start: startDate,
    end: endDate,
  };

  const handlePrint = () => {
    window.print();
  };

  return (
    <div className="min-h-screen bg-gray-50 py-8 px-4 print:py-4 print:bg-white">
      <div className="max-w-2xl mx-auto">
        <div ref={printRef} className="bg-white rounded-lg shadow-sm p-6 space-y-6 print:shadow-none">
          {booking.deposit_due_at &&
          booking.status === "pending" &&
          (booking.deposit_amount ?? 0) > 0 ? (
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950">
              <p className="font-semibold">
                Deposit of {booking.currency ? `${booking.currency} ` : ""}
                {Number(booking.deposit_amount).toFixed(2)} required
              </p>
              <p className="mt-1 text-amber-900/90">
                Sign in to pay the deposit and secure this booking.
              </p>
              <Button
                className="mt-3 min-h-[44px]"
                onClick={() => {
                  const path = booking.pay_page_path ?? `/account-settings/bookings/${booking.id}`;
                  router.push(`/login?return_to=${encodeURIComponent(path)}`);
                }}
              >
                Sign in to pay deposit
              </Button>
            </div>
          ) : null}

          {/* Header with actions */}
          <div className="border-b pb-4 flex flex-col sm:flex-row sm:items-start sm:justify-between gap-3 print:flex-row">
            <div>
              <h1 className="text-2xl font-bold text-gray-900">Booking Details</h1>
              <p className="text-gray-600 mt-1">Booking #{booking.booking_number}</p>
            </div>
            <div className="flex flex-wrap gap-2 print:hidden">
              {!isCancelled && !isPast && (
                <div className="flex items-center gap-1">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => window.open(getGoogleCalendarUrl(calendarEvent), '_blank')}
                  >
                    <Plus className="h-4 w-4 me-1" />
                    Google
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => window.open(getOutlookCalendarUrl(calendarEvent), '_blank')}
                  >
                    Outlook
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => { downloadICS(calendarEvent, `booking-${booking.booking_number}.ics`); toast.success('Calendar file downloaded'); }}
                  >
                    .ICS
                  </Button>
                </div>
              )}
              <Button variant="outline" size="sm" onClick={handlePrint}>
                <Printer className="h-4 w-4 me-1" />
                Print
              </Button>
            </div>
          </div>

          {/* Status Badge */}
          <div className="flex items-center gap-2">
            <span className={`px-3 py-1 rounded-full text-sm font-medium ${
              isCancelled 
                ? 'bg-red-100 text-red-800'
                : isPast
                ? 'bg-gray-100 text-gray-800'
                : 'bg-green-100 text-green-800'
            }`}>
              {isCancelled ? 'Cancelled' : isPast ? 'Completed' : 'Upcoming'}
            </span>
          </div>

          {/* Booking Info */}
          <div className="space-y-4">
            <div className="flex items-start gap-3">
              <Calendar className="h-5 w-5 text-gray-400 mt-0.5" />
              <div>
                <p className="text-sm text-gray-600">Date & Time</p>
                <p className="font-medium">
                  {formatDate(booking.scheduled_at)} at {formatTime(booking.scheduled_at)}
                </p>
              </div>
            </div>

            <div className="flex items-start gap-3">
              <MapPin className="h-5 w-5 text-gray-400 mt-0.5" />
              <div>
                <p className="text-sm text-gray-600">Location</p>
                <p className="font-medium">
                  {booking.location_type === 'at_salon' 
                    ? booking.location?.name || 'Salon'
                    : booking.address 
                    ? `${booking.address.line1}, ${booking.address.city}`
                    : 'Address not provided'}
                </p>
              </div>
            </div>

            <div className="flex items-start gap-3">
              <User className="h-5 w-5 text-gray-400 mt-0.5" />
              <div>
                <p className="text-sm text-gray-600">Provider</p>
                <p className="font-medium">{booking.provider.name}</p>
              </div>
            </div>
          </div>

          {booking.location_type === "at_home" &&
            isBookingJourneyLive({
              status: booking.status,
              locationType: booking.location_type,
              currentStage: booking.current_stage,
            }) &&
            (booking.current_stage === "provider_on_way" ||
              booking.current_stage === "provider_arrived") && (
              <div className="rounded-lg border border-pink-200 bg-pink-50 p-4 space-y-3">
                <p className="text-sm font-semibold text-pink-900">
                  {booking.current_stage === "provider_on_way"
                    ? `${booking.provider.name} is on the way`
                    : `${booking.provider.name} has arrived`}
                </p>
                {booking.current_stage === "provider_on_way" && (() => {
                  const eta = getCustomerEtaUiParts(booking.estimated_arrival);
                  if (eta.show) {
                    return (
                      <div
                        className={`rounded-md border p-2 text-sm ${
                          eta.isLate
                            ? "border-amber-200 bg-amber-50 text-amber-900"
                            : "border-pink-200 bg-white/60 text-pink-900"
                        }`}
                      >
                        <p className="font-medium">
                          {eta.isLate ? "Running a little late" : "Estimated arrival"}
                        </p>
                        <p>
                          {eta.timeLabel}
                          {" · "}
                          {eta.minutesLabel}
                        </p>
                      </div>
                    );
                  }
                  return (
                    <p className="text-sm text-pink-800">
                      Your provider is on the way and will share an arrival time shortly.
                    </p>
                  );
                })()}
                {isBookingArrivalVerificationActive({
                  status: booking.status,
                  locationType: booking.location_type,
                  currentStage: booking.current_stage,
                  arrivalOtpVerified: booking.arrival_otp_verified,
                }) &&
                  !booking.qr_code_verified &&
                  booking.arrival_otp && (
                    <div className="space-y-2">
                      <p className="text-sm text-pink-900">Show this code to your provider:</p>
                      <p className="text-3xl font-bold tracking-[0.3em] text-pink-950">{booking.arrival_otp}</p>
                      {booking.arrival_otp_expires_at && (
                        <p className="text-xs text-pink-800">
                          Expires {formatTime(booking.arrival_otp_expires_at)}
                        </p>
                      )}
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={handleResendArrivalCode}
                        disabled={actionLoading === "resend_otp"}
                      >
                        {actionLoading === "resend_otp" ? "Refreshing…" : "Refresh code"}
                      </Button>
                    </div>
                  )}
                {booking.qr_code_data && booking.current_stage === "provider_arrived" && (
                  <p className="text-xs text-pink-800">
                    Your provider can also scan your QR code from this page if enabled.
                  </p>
                )}
              </div>
            )}

          {booking.customer?.is_shadow && (
            <div className="rounded-lg border border-gray-200 bg-gray-50 p-4">
              <p className="text-sm font-medium text-gray-900">Create your account</p>
              <p className="text-sm text-gray-600 mt-1">
                Claim this booking and manage future appointments in the Beautonomi app.
              </p>
              <Button
                className="mt-3"
                variant="outline"
                onClick={() =>
                  router.push(
                    `/signup?claim_email=${encodeURIComponent(booking.customer.email || "")}`,
                  )
                }
              >
                Create account
              </Button>
            </div>
          )}

          {/* Services */}
          <div className="border-t pt-4">
            <h2 className="font-semibold text-gray-900 mb-3">Services</h2>
            <div className="space-y-2">
              {booking.services.map((service, idx) => (
                <div key={idx} className="flex justify-between items-center py-2">
                  <div>
                    <p className="font-medium">{service.title}</p>
                    {service.staff_name && (
                      <p className="text-sm text-gray-600">with {service.staff_name}</p>
                    )}
                  </div>
                  <p className="text-sm text-gray-600">{service.duration_minutes} min</p>
                </div>
              ))}
            </div>
          </div>

          {/* Actions */}
          {!isCancelled && !isPast && rescheduleCutoffNote && (
            <p className="border-t pt-4 text-sm text-amber-800 bg-amber-50 border border-amber-100 rounded-md p-3">
              {`Changes must be made at least ${booking.customer_reschedule?.hours_before ?? 24} hours before your appointment. Please contact the provider.`}
            </p>
          )}
          {!isCancelled && !isPast && (
            <div className="border-t pt-4 flex gap-3">
              {rescheduleAllowed && (
                <Button
                  variant="outline"
                  onClick={handleReschedule}
                  className="flex-1"
                >
                  Reschedule
                </Button>
              )}
              <Button
                variant="outline"
                onClick={openCancelDialog}
                disabled={actionLoading === 'cancel'}
                className="flex-1 text-red-600 hover:text-red-700"
              >
                {actionLoading === 'cancel' ? 'Cancelling...' : 'Cancel Booking'}
              </Button>
            </div>
          )}

          {isCancelled && (
            <div className="border-t pt-4">
              <div className="flex items-center gap-2 text-red-600">
                <X className="h-5 w-5" />
                <p className="font-medium">This booking has been cancelled</p>
              </div>
            </div>
          )}
        </div>
      </div>

      <AlertDialog open={cancelDialogOpen} onOpenChange={setCancelDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Cancel booking?</AlertDialogTitle>
            <AlertDialogDescription>{cancelDialogMessage}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep booking</AlertDialogCancel>
            <AlertDialogAction
              onClick={confirmCancelBooking}
              className="bg-red-600 hover:bg-red-700"
            >
              Cancel booking
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
