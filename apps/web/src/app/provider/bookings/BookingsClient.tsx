"use client";

import { isChargeOutstanding } from "@/lib/bookings/charge-outstanding";

import React, { useState, useEffect, useMemo, useCallback, useRef, useDeferredValue } from "react";
import RoleGuard from "@/components/auth/RoleGuard";
import { Button } from "@/components/ui/button";
import { VerifiedBadge } from "@/components/ui/verified-badge";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  Search,
  Filter,
  Calendar,
  User,
  MapPin,
  Clock,
  CreditCard,
  CheckCircle2,
  XCircle,
  AlertCircle,
  CheckSquare,
  Square,
  Plus,
  LayoutGrid,
  List,
  CalendarCheck,
  CalendarClock,
  PlayCircle,
  Banknote,
} from "lucide-react";
import { clearFetcherCache, fetcher, FetchError, FetchTimeoutError } from "@/lib/http/fetcher";
import { providerApi } from "@/lib/provider-portal/api";
import type { Appointment, Salon, TeamMember, ServiceItem } from "@/lib/provider-portal/types";
import LoadingTimeout from "@/components/ui/loading-timeout";
import EmptyState from "@/components/ui/empty-state";
import Pagination from "@/components/ui/pagination";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { PageHeader } from "@/components/provider/PageHeader";
import type { Booking } from "@/types/beautonomi";
import { useRouter, useSearchParams } from "next/navigation";
import { toast } from "sonner";
import { SyncIndicator } from "@/components/provider/SyncIndicator";
import { BookingConflictAlert } from "@/components/provider/BookingConflictAlert";
import { BulkBookingActions } from "@/components/provider/BulkBookingActions";
import { PostCompletionSheet } from "@/components/provider/booking/PostCompletionSheet";
import {
  BookingCompleteConfirmDialog,
  type BookingCompleteConfirmReason,
  type CompletionHandoverActionId,
} from "@/components/provider/booking/view/BookingCompleteConfirmDialog";
import type { CompletionBlocker } from "@beautonomi/provider-booking";
import { fetchBookingCompletionChecklist } from "@/lib/provider-booking/booking-completion-handover-gate";
import { runCompletionHandoverAction } from "@/lib/provider-booking/completion-handover-actions";
import { openProductOrderView } from "@/stores/appointment-sidebar-store";
import { EtaPicker } from "@/components/provider/booking/EtaPicker";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { AppointmentStatusBadge } from "@/components/provider-portal/AppointmentStatusBadge";
import { Money } from "@/components/provider-portal/Money";
import dynamic from "next/dynamic";

const CardMachineCollectDialog = dynamic(
  () =>
    import("@/components/provider-portal/CardMachineCollectDialog").then((m) => ({
      default: m.CardMachineCollectDialog,
    })),
  { ssr: false },
);
import { computeWalletGiftCoverageOutstanding } from "@/lib/bookings/provider-booking-finance";
import { isCloseOutBookingsDeepLink } from "@/lib/bookings/lifecycle-close-out";
import { paycloudTipIncludedInChargeAmount } from "@/lib/payments/paycloud-booking-charge";
import { useFeatureFlag } from "@/providers/ConfigBundleProvider";
import { BookingSheetHost, useProviderBookingMobileShell } from "@/components/provider/booking";
import { BookingsDayHub } from "@/components/provider/booking/hub/BookingsDayHub";
import type { HubScheduleBooking } from "@/components/provider/booking/hub/BookingScheduleCard";
import {
  RealtimeFlashBanner,
  useBookingsRealtimeFlash,
  emitBookingRealtimeFlash,
} from "@/components/provider/booking/hub/RealtimeFlashBanner";
import { openViewMode, openCreateMode, openGroupViewMode } from "@/stores/appointment-sidebar-store";
import { useProviderPortal } from "@/providers/provider-portal/ProviderPortalProvider";
import { getSupabaseClient } from "@/lib/supabase/client";
import { useSupabaseRealtime } from "@/hooks/useSupabaseRealtime";
import type { ProviderBookingListItem } from "./bookings-types";
import {
  buildProviderBookingActionModel,
  type ProviderBookingAction,
} from "@/lib/provider-booking/action-policy";
import { usePermissions } from "@/hooks/usePermissions";
import { useTranslation } from "@beautonomi/i18n";
import { addMoney, getDefaultMoneyLocale } from "@beautonomi/utils";
import { bookingListMatchesQuery } from "@/lib/phone";
import {
  addDaysToYmd,
  dateRangeBoundsUtc,
  formatDateYmd,
  getDayInTz,
  resolveTz,
  wallClockPartsInTz,
} from "@/lib/dates/provider-tz";

type BookingStatus = "all" | "pending" | "confirmed" | "in_progress" | "completed" | "cancelled" | "no_show";
type DateRange = "today" | "week" | "month" | "all_time";
type ViewMode = "table" | "cards" | "day";

const VIEW_STORAGE_KEY = "provider_bookings_view_mode";

function getDateRangeParams(
  range: DateRange,
  timeZone: string | null | undefined,
): { start_date?: string; end_date?: string } {
  if (range === "all_time") return {};
  const tz = resolveTz(timeZone);
  const today = formatDateYmd(new Date(), tz);
  if (range === "today") return { start_date: today, end_date: today };
  if (range === "week") {
    const start = addDaysToYmd(today, -getDayInTz(new Date(), tz));
    return { start_date: start, end_date: addDaysToYmd(start, 6) };
  }
  const [year, month] = today.split("-").map(Number);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const monthPrefix = today.slice(0, 7);
  return {
    start_date: `${monthPrefix}-01`,
    end_date: `${monthPrefix}-${String(lastDay).padStart(2, "0")}`,
  };
}

export function BookingsClient({
  initialBookings,
  initialError,
}: {
  initialBookings: ProviderBookingListItem[] | null;
  initialError: string | null;
}) {
  const { t } = useTranslation();
  const tillPaymentText = (b: unknown) => {
    const row = b as { till_payment_kind?: string | null; till_payment_label?: string | null };
    return row.till_payment_kind
      ? t(`web.provider.bookings.tillPayment.${row.till_payment_kind}`)
      : row.till_payment_label;
  };
  const router = useRouter();
  const searchParams = useSearchParams();
  const { selectedLocationId, provider } = useProviderPortal();
  const yocoEnabled = useFeatureFlag("payment_yoco");
  const paycloudEnabled = useFeatureFlag("payment_paycloud");
  const { hasPermission, isOwner, isManager } = usePermissions();
  const [completeBlock, setCompleteBlock] = useState<{
    bookingId: string;
    reason: BookingCompleteConfirmReason;
    message: string;
    blockers?: CompletionBlocker[];
  } | null>(null);
  const [completeBlockBusy, setCompleteBlockBusy] = useState(false);
  const [handoverBusy, setHandoverBusy] = useState(false);
  const canCreateAppointments = isOwner || hasPermission("create_appointments");
  const canEditAppointments = isOwner || hasPermission("edit_appointments");
  const canCancelAppointments =
    isOwner || hasPermission("cancel_appointments") || canEditAppointments;
  const canProcessPayments = isOwner || hasPermission("process_payments");

  const mobileBookingShell = useProviderBookingMobileShell();
  const { flashMessage, dismissFlash } = useBookingsRealtimeFlash(mobileBookingShell);

  // View mode — §Hydration 2026-04: initial state MUST match server render
  // (always "table") to avoid React error #418. We rehydrate from
  // localStorage after mount so user preferences still persist.
  const [viewMode, setViewMode] = useState<ViewMode>("table");
  const openCloseOutQueue = isCloseOutBookingsDeepLink(searchParams);
  useEffect(() => {
    try {
      if (openCloseOutQueue && mobileBookingShell) {
        setViewMode("day");
        return;
      }
      const stored = localStorage.getItem(VIEW_STORAGE_KEY) as ViewMode | null;
      if (stored === "table" || stored === "cards" || stored === "day") setViewMode(stored);
      else if (mobileBookingShell && window.matchMedia("(max-width: 767px)").matches) {
        setViewMode("day");
      }
    } catch {}
  }, [mobileBookingShell, openCloseOutQueue]);
  const handleViewChange = useCallback((v: ViewMode) => {
    setViewMode(v);
    try { localStorage.setItem(VIEW_STORAGE_KEY, v); } catch {}
  }, []);

  // §Hydration 2026-04: server renders with its own TZ/locale; client renders
  // with user's. `toLocaleDateString` / `toLocaleTimeString` produce different
  // strings on each side → #418. Gate locale-formatted strings on a mount
  // flag and render a neutral placeholder during SSR + first paint.
  const [hasMounted, setHasMounted] = useState(false);
  useEffect(() => { setHasMounted(true); }, []);

  // Bookings data
  const [bookings, setBookings] = useState<ProviderBookingListItem[]>(() => initialBookings ?? []);
  const [isLoading, setIsLoading] = useState(() => initialError === null && initialBookings === null);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [lastSynced, setLastSynced] = useState<Date | null>(() =>
    initialBookings !== null && !initialError ? new Date() : null,
  );
  const [error, setError] = useState<string | null>(() => initialError);

  // Filters
  const [searchQuery, setSearchQuery] = useState("");
  const initialStatus = searchParams.get("status");
  const [statusFilter, setStatusFilter] = useState<BookingStatus>(
    initialStatus === "pending" ||
      initialStatus === "confirmed" ||
      initialStatus === "in_progress" ||
      initialStatus === "completed" ||
      initialStatus === "cancelled" ||
      initialStatus === "no_show"
      ? initialStatus
      : "all",
  );
  const paymentStatusFilter = searchParams.get("payment_status");
  const [dateRange, setDateRange] = useState<DateRange>("month");
  const [locationFilter, setLocationFilter] = useState<string>("all");
  const deferredSearch = useDeferredValue(searchQuery);

  // Pagination
  const [page, setPage] = useState(1);
  const pageSize = 50;

  // Selection & bulk
  const [selectedBookings, setSelectedBookings] = useState<Set<string>>(new Set());
  const [conflictError, setConflictError] = useState<string | null>(null);

  const [pendingCompletion, setPendingCompletion] = useState<{
    id: string;
    customer_name: string;
    service_name: string;
    offering_id?: string;
    walk_in_or_unpaid?: boolean;
  } | null>(null);
  const [journeyDialog, setJourneyDialog] = useState<{ id: string; version?: number } | null>(null);
  const [journeyEtaMinutes, setJourneyEtaMinutes] = useState<number | null>(15);

  // Yoco
  const [cardMachineOpen, setCardMachineOpen] = useState(false);
  const [cardMachineBooking, setCardMachineBooking] = useState<ProviderBookingListItem | null>(null);

  // Team members, services, locations for BookingSheetHost
  const [teamMembers, setTeamMembers] = useState<TeamMember[]>([]);
  const [services, setServices] = useState<ServiceItem[]>([]);
  const [locations, setLocations] = useState<Salon[]>([]);

  useEffect(() => {
    (async () => {
      try {
        const [tm, svc, locs] = await Promise.all([
          providerApi.listTeamMembers(),
          providerApi.listServices(),
          providerApi.getSalons(),
        ]);
        setTeamMembers(tm || []);
        setServices(svc || []);
        setLocations(locs || []);
      } catch {
        setTeamMembers([]);
        setServices([]);
        setLocations([]);
      }
    })();
  }, []);

  // Sync location filter if selected location no longer exists
  useEffect(() => {
    if (locationFilter !== "all" && locations.length > 0 && !locations.some((l) => l.id === locationFilter)) {
      setLocationFilter("all");
    }
  }, [locations, locationFilter]);

  // ─── Data loading ──────────────────────────────────────────────────────────
  const loadBookings = useCallback(async (isBackground = false) => {
    try {
      if (!isBackground) setIsLoading(true);
      else setIsRefreshing(true);
      setError(null);
      setConflictError(null);

      const params = new URLSearchParams();
      if (statusFilter !== "all") params.set("status", statusFilter);
      if (paymentStatusFilter) params.set("payment_status", paymentStatusFilter);

      const loc = locationFilter !== "all" ? locationFilter : selectedLocationId;
      if (loc) params.set("location_id", loc);

      const { start_date, end_date } = getDateRangeParams(dateRange, provider?.timezone);
      if (start_date) params.set("start_date", start_date);
      if (end_date) params.set("end_date", end_date);

      const atHomeParams = new URLSearchParams(params);
      atHomeParams.delete("location_id");
      atHomeParams.set("location_type", "at_home");

      // GET /api/provider/bookings caps each response at 1000 rows. Walk
      // server offset pages until a short page so the table shows EVERY
      // booking for the selected range (incl. "All time" / high volume),
      // matching the provider app's paged fetch.
      const fetchAllPages = async (
        baseParams: URLSearchParams,
      ): Promise<ProviderBookingListItem[]> => {
        const PAGE_SIZE = 1000;
        const acc: ProviderBookingListItem[] = [];
        for (let offset = 0; offset < 1_000_000; offset += PAGE_SIZE) {
          const pageParams = new URLSearchParams(baseParams);
          pageParams.set("limit", String(PAGE_SIZE));
          pageParams.set("offset", String(offset));
          const res = await fetcher.get<{ data: ProviderBookingListItem[] }>(
            `/api/provider/bookings?${pageParams.toString()}`,
            { timeoutMs: 15000, staleTimeMs: 0 },
          );
          const rows = res.data ?? [];
          acc.push(...rows);
          if (rows.length < PAGE_SIZE) break;
        }
        return acc;
      };

      const [main, extra] = await Promise.all([
        fetchAllPages(params),
        loc ? fetchAllPages(atHomeParams) : Promise.resolve([] as ProviderBookingListItem[]),
      ]);

      const seen = new Set(main.map((b) => b.id));
      setBookings([...main, ...extra.filter((b) => !seen.has(b.id))]);
      setLastSynced(new Date());
      setPage(1);
    } catch (err) {
      const errorMessage =
        err instanceof FetchTimeoutError
          ? t("web.provider.common.requestTimeout")
          : err instanceof FetchError
            ? err.message
            : t("web.provider.bookings.loadFailed");
      setError(errorMessage);
    } finally {
      setIsLoading(false);
      setIsRefreshing(false);
    }
  }, [statusFilter, paymentStatusFilter, dateRange, locationFilter, selectedLocationId, provider?.timezone]);

  useEffect(() => { loadBookings(); }, [loadBookings]);

  // Realtime updates — §Bookings-realtime 2026-04: a single channel per
  // provider handles every booking-table event type (INSERT/UPDATE/DELETE
  // on bookings + services). Four separate `useSupabaseRealtime` calls
  // subscribed to the same postgres_changes channel and the last-registered
  // handler won; the remaining three were dead. Debounce the refresh so a
  // burst of events (e.g. a confirm + status change) coalesces into one
  // fetch instead of four.
  const loadBookingsRef = useRef(loadBookings);
  loadBookingsRef.current = loadBookings;
  const refreshDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshBackground = useCallback(() => {
    if (refreshDebounceRef.current) clearTimeout(refreshDebounceRef.current);
    refreshDebounceRef.current = setTimeout(() => {
      loadBookingsRef.current(true);
    }, 250);
  }, []);
  useEffect(() => () => {
    if (refreshDebounceRef.current) clearTimeout(refreshDebounceRef.current);
  }, []);
  const supabaseClient = getSupabaseClient();
  useSupabaseRealtime(supabaseClient, provider?.id, "booking_updated", refreshBackground);
  useSupabaseRealtime(supabaseClient, provider?.id, "booking_created", () => {
    if (mobileBookingShell) emitBookingRealtimeFlash();
    refreshBackground();
  });

  // Fallback polling (30s) when the tab is visible so data still freshens
  // even if a websocket connection is blocked (some mobile networks / CSPs).
  useEffect(() => {
    if (typeof document === "undefined") return;
    const tick = () => {
      if (document.visibilityState === "visible") refreshBackground();
    };
    const id = setInterval(tick, 30_000);
    return () => clearInterval(id);
  }, [refreshBackground]);

  // ─── Status actions ────────────────────────────────────────────────────────
  /** Returns true when the error was a completion blocker and has been surfaced. */
  const handleCompletionBlocker = (bookingId: string, err: unknown, overriding: boolean): boolean => {
    if (!(err instanceof FetchError)) return false;
    if (err.code === "BALANCE_DUE" && !overriding) {
      setCompleteBlock({
        bookingId,
        reason: "outstanding",
        message: t("web.provider.bookings.statusActions.outstandingCompleteHint"),
      });
      return true;
    }
    if (err.code === "FULLY_REFUNDED") {
      setCompleteBlock({ bookingId, reason: "refunded", message: err.message });
      return true;
    }
    if (
      err.code === "TERMINAL_IN_FLIGHT" ||
      err.code === "BALANCE_DUE" ||
      err.code === "BALANCE_DUE_REASON_REQUIRED" ||
      err.code === "FORBIDDEN"
    ) {
      toast.error(err.message);
      return true;
    }
    return false;
  };

  const beginCompleteBooking = async (booking: ProviderBookingListItem) => {
    const paymentStatus = (booking.payment_status ?? "").toLowerCase();
    if (paymentStatus === "refunded") {
      setCompleteBlock({
        bookingId: booking.id,
        reason: "refunded",
        message: t("web.provider.bookings.statusActions.refundedCompleteHint"),
      });
      return;
    }
    try {
      const checklist = await fetchBookingCompletionChecklist(booking.id);
      if (!checklist.allDone) {
        setCompleteBlock({
          bookingId: booking.id,
          reason: "checklist",
          message: t("web.provider.bookings.statusActions.checklistCompleteHint", {
            labels: checklist.blockingLabels.join(" · "),
          }),
          blockers: checklist.blockers,
        });
        return;
      }
    } catch {
      // Fall through to server-side completion guards.
    }
    await handleStatusChange(booking.id, "completed", booking.version);
  };

  const handleListHandoverAction = async (
    blocker: CompletionBlocker,
    actionId: CompletionHandoverActionId,
  ) => {
    if (!completeBlock) return;
    const bookingId = completeBlock.bookingId;
    if (actionId === "collect_payment") {
      setCompleteBlock(null);
      router.push(`/provider/bookings/${bookingId}?focusPayment=1`);
      return;
    }
    if (actionId === "view_charges") {
      setCompleteBlock(null);
      router.push(`/provider/bookings/${bookingId}#additional-charges`);
      return;
    }
    if (actionId === "manage_delivery" && blocker.orderId) {
      setCompleteBlock(null);
      openProductOrderView(blocker.orderId);
      return;
    }
    setHandoverBusy(true);
    try {
      await runCompletionHandoverAction(bookingId, blocker, actionId);
      toast.success(t("web.provider.bookings.statusActions.statusUpdated"));
      const checklist = await fetchBookingCompletionChecklist(bookingId);
      if (checklist.allDone) {
        setCompleteBlock(null);
      } else {
        setCompleteBlock((prev) =>
          prev
            ? {
                ...prev,
                reason: "checklist",
                blockers: checklist.blockers,
                message: t("web.provider.bookings.statusActions.checklistCompleteHint", {
                  labels: checklist.blockingLabels.join(" · "),
                }),
              }
            : null,
        );
      }
      loadBookings();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t("web.provider.bookings.statusActions.completeFailed"));
    } finally {
      setHandoverBusy(false);
    }
  };

  const handleStatusChange = async (
    bookingId: string,
    newStatus: string,
    version?: number,
    completeBody: { allow_unpaid?: boolean; unpaid_reason?: string; handoverConfirmed?: boolean } = {},
  ) => {
    const booking = bookings.find((b) => b.id === bookingId);
    try {
      setConflictError(null);

      if (newStatus === "completed") {
        await fetcher.post(
          `/api/provider/bookings/${bookingId}/complete-service`,
          completeBody.allow_unpaid
            ? { allow_unpaid: true, unpaid_reason: completeBody.unpaid_reason }
            : {},
        );
        setCompleteBlock(null);
        toast.success(t("web.provider.bookings.toast.serviceCompleted"));
        loadBookings();
        if (booking) {
          const firstService = (booking.services as { offering_name?: string; service_name?: string; offering_id?: string }[] | undefined)?.[0];
          const totalPaid = Number(booking.total_paid ?? 0);
          setPendingCompletion({
            id: booking.id,
            customer_name: booking.customer_name ?? t("web.provider.common.customer"),
            service_name: firstService?.offering_name || firstService?.service_name || t("web.provider.common.appointment"),
            offering_id: firstService?.offering_id,
            walk_in_or_unpaid: totalPaid <= 0.009,
          });
        }
        return;
      }

      if (newStatus === "started") {
        await fetcher.post(`/api/provider/bookings/${bookingId}/start-service`, {});
        toast.success(t("web.provider.bookings.toast.serviceStarted"));
        loadBookings();
        return;
      }

      if (newStatus === "start_journey") {
        const payload = journeyEtaMinutes != null ? { eta_minutes: journeyEtaMinutes } : {};
        await fetcher.post(`/api/provider/bookings/${bookingId}/start-journey`, payload);
        toast.success(t("web.provider.bookings.toast.journeyStarted"));
        loadBookings();
        return;
      }

      if (newStatus === "mark_arrived") {
        await fetcher.post(`/api/provider/bookings/${bookingId}/arrive`, {});
        toast.success(t("web.provider.bookings.toast.arrivalMarked"));
        loadBookings();
        return;
      }

      const response = await fetcher.patch<{ booking: Booking; conflict?: boolean }>(
        `/api/provider/bookings/${bookingId}`,
        { status: newStatus, version },
      );

      if (response.conflict) {
        setConflictError(t("web.provider.bookings.toast.bookingChanged"));
        toast.error(t("web.provider.bookings.toast.bookingChanged"));
        return;
      }

      toast.success(t("web.provider.bookings.toast.statusUpdated"));
      loadBookings();
    } catch (err) {
      if (newStatus === "completed" && handleCompletionBlocker(bookingId, err, completeBody.allow_unpaid === true)) {
        return;
      }
      if (err instanceof FetchError && err.status === 409) {
        setConflictError(t("web.provider.bookings.toast.bookingChanged"));
        toast.error(t("web.provider.bookings.toast.bookingChanged"));
      } else {
        toast.error(err instanceof Error ? err.message : t("web.provider.bookings.toast.statusUpdateFailed"));
      }
    }
  };

  const handleBulkAction = async (action: string, bookingIds: string[]) => {
    try {
      setConflictError(null);
      const res = await fetcher.post<{
        data?: { success_count?: number; results?: { failed?: Array<{ id: string; reason: string }> } };
      }>(`/api/provider/bookings/bulk`, { action, booking_ids: bookingIds });
      const successCount = res?.data?.success_count ?? bookingIds.length;
      const failed = res?.data?.results?.failed ?? [];
      if (successCount > 0) {
        toast.success(t("web.provider.bookings.toast.bulkCompleted", { action, count: successCount }));
      }
      if (failed.length > 0) {
        toast.warning(t("web.provider.bookings.toast.bulkPartialFailed", { action, count: failed.length }), {
          description: failed.map((f) => f.reason).slice(0, 3).join(" · "),
        });
      }
      setSelectedBookings(new Set());
      loadBookings();
    } catch (err) {
      if (err instanceof FetchError && err.status === 409) {
        setConflictError(t("web.provider.bookings.toast.bookingChanged"));
        toast.error(t("web.provider.bookings.toast.bookingChanged"));
      } else {
        toast.error(t("web.provider.bookings.toast.bulkFailed", { action }));
      }
    }
  };

  const actionAllowedByPermission = (action: ProviderBookingAction) => {
    if (action.id === "cancel" || action.id === "mark_no_show") return canCancelAppointments;
    return canEditAppointments;
  };

  const primaryBookingAction = (booking: ProviderBookingListItem): ProviderBookingAction | null => {
    const model = buildProviderBookingActionModel({
      id: booking.id,
      status: booking.status,
      db_status: (booking as any).db_status,
      payment_status: booking.payment_status,
      scheduled_at: booking.scheduled_at,
      location_type: booking.location_type,
      location_id: booking.location_id,
      current_stage: booking.current_stage,
      arrival_otp_verified: (booking as any).arrival_otp_verified,
      qr_code_verified: (booking as any).qr_code_verified,
      arrival_otp_pending: (booking as any).arrival_otp_pending,
      qr_arrival_pending: (booking as any).qr_arrival_pending,
      display_time_zone:
        (booking as { display_time_zone?: string | null }).display_time_zone ||
        (booking as { provider_timezone?: string | null }).provider_timezone,
    });
    const action = model.primaryAction;
    if (!action || !actionAllowedByPermission(action)) return null;
    return action;
  };

  const [pendingActionIds, setPendingActionIds] = useState<Set<string>>(() => new Set());

  const runWithPendingAction = async (bookingId: string, action: () => Promise<void>) => {
    setPendingActionIds((prev) => {
      const next = new Set(prev);
      next.add(bookingId);
      return next;
    });
    try {
      await action();
    } finally {
      setPendingActionIds((prev) => {
        const next = new Set(prev);
        next.delete(bookingId);
        return next;
      });
    }
  };

  const runPrimaryBookingAction = (booking: ProviderBookingListItem, action: ProviderBookingAction) => {
    if (!actionAllowedByPermission(action)) {
      toast.error(t("web.provider.common.permissionDenied"));
      return;
    }
    void runWithPendingAction(booking.id, async () => {
      if (action.id === "start_journey") {
        setJourneyEtaMinutes(15);
        setJourneyDialog({ id: booking.id, version: booking.version });
        return;
      }
      if (action.id === "mark_arrived") {
        await handleStatusChange(booking.id, "mark_arrived", booking.version);
        return;
      }
      if (action.id === "start_service") {
        await handleStatusChange(booking.id, "started", booking.version);
        return;
      }
      if (action.id === "complete_service") {
        await beginCompleteBooking(booking);
        return;
      }
      if (action.id === "check_in") {
        await handleStatusChange(booking.id, "checked_in", booking.version);
        return;
      }
      await handleStatusChange(booking.id, action.dbTarget, booking.version);
    });
  };

  // ─── Search & filter ───────────────────────────────────────────────────────
  const filteredBookings = useMemo(() => {
    const q = deferredSearch.trim();
    if (!q) return bookings;
    return bookings.filter((b) => {
      const svcNames = (b.services || [])
        .map((s: { offering_name?: string; service_name?: string; name?: string }) =>
          (s.offering_name || s.service_name || s.name || "").trim(),
        )
        .filter(Boolean)
        .join(" ");
      return bookingListMatchesQuery(q, {
        customerName: b.customer_name ?? b.customers?.full_name,
        bookingNumber: b.booking_number,
        serviceText: svcNames,
        email: b.customers?.email,
        phones: [b.customers?.phone, ...(b.participant_phones ?? [])],
      });
    });
  }, [bookings, deferredSearch]);

  const groupedBookings = useMemo(() => {
    const g: Record<string, ProviderBookingListItem[]> = {
      pending: [], confirmed: [], in_progress: [], completed: [], cancelled: [], no_show: [],
    };
    for (const b of filteredBookings) {
      const s = (b.status as string) || "";
      // API maps DB statuses via mapStatusToProvider → e.g. confirmed → "booked", waiting/checked_in → "booked"
      const bucket =
        s === "started" || s === "in_progress"
          ? "in_progress"
          : s === "booked" || s === "waiting" || s === "checked_in"
            ? "confirmed"
            : s;
      if (bucket === "in_progress") g.in_progress.push(b);
      else if (bucket in g) g[bucket as keyof typeof g].push(b);
    }
    return g;
  }, [filteredBookings]);

  const hubBookings = useMemo((): HubScheduleBooking[] => {
    return filteredBookings.map((b) => ({
      id: b.id,
      booking_number: b.booking_number,
      status: b.status,
      scheduled_at: b.scheduled_at,
      created_at: b.created_at,
      customer_name: b.customer_name,
      customer_email: b.customers?.email ?? null,
      customer_phone: b.customers?.phone ?? null,
      participant_phones: b.participant_phones,
      total_amount: b.total_amount,
      payment_status: b.payment_status,
      customer_running_late_at: (b as { customer_running_late_at?: string | null })
        .customer_running_late_at,
      customer_running_late_minutes: (b as { customer_running_late_minutes?: number | null })
        .customer_running_late_minutes,
      services: (b.services as HubScheduleBooking["services"]) ?? [],
    }));
  }, [filteredBookings]);

  const waitingRoomCount = useMemo(
    () =>
      bookings.filter((b) => {
        const s = (b.status || "").toLowerCase();
        return s === "waiting" || s === "checked_in";
      }).length,
    [bookings],
  );

  const [stalePendingCount, setStalePendingCount] = useState(0);

  useEffect(() => {
    if (!mobileBookingShell) return;
    let cancelled = false;
    const loadNavCounts = async () => {
      try {
        const params = new URLSearchParams();
        const loc = locationFilter !== "all" ? locationFilter : selectedLocationId;
        if (loc) params.set("location_id", loc);
        const qs = params.toString();
        const res = await fetcher.get<{ data?: { stale_pending_bookings?: number } }>(
          `/api/provider/nav-counts${qs ? `?${qs}` : ""}`,
        );
        if (!cancelled) {
          setStalePendingCount(Number(res?.data?.stale_pending_bookings ?? 0));
        }
      } catch {
        if (!cancelled) setStalePendingCount(0);
      }
    };
    void loadNavCounts();
    return () => {
      cancelled = true;
    };
  }, [mobileBookingShell, locationFilter, selectedLocationId, bookings.length]);

  // Metrics time period — independent of the bookings list `dateRange` so
  // providers can view a filtered list below while still pivoting the
  // snapshot above.
  type StatsRange = "today" | "week" | "month" | "all";
  const [statsRange, setStatsRange] = useState<StatsRange>("today");
  const STATS_STORAGE_KEY = "provider_bookings_stats_range";
  useEffect(() => {
    try {
      const v = localStorage.getItem(STATS_STORAGE_KEY) as StatsRange | null;
      if (v === "today" || v === "week" || v === "month" || v === "all") setStatsRange(v);
    } catch {}
  }, []);
  const handleStatsRangeChange = useCallback((v: StatsRange) => {
    setStatsRange(v);
    try { localStorage.setItem(STATS_STORAGE_KEY, v); } catch {}
  }, []);

  // Top-of-page snapshot: count/revenue over the selected stats range +
  // live pending/in-progress tallies. Computed over the full bookings set
  // so the strip stays useful even while the list below is filtered.
  const statsSnapshot = useMemo(() => {
    if (!hasMounted) {
      return { count: 0, revenue: 0, pendingCount: 0, inProgressCount: 0 };
    }
    let rangeStart = 0;
    let rangeEnd = Number.POSITIVE_INFINITY;
    if (statsRange !== "all") {
      const { start_date, end_date } = getDateRangeParams(statsRange, provider?.timezone);
      if (start_date && end_date) {
        const bounds = dateRangeBoundsUtc(start_date, end_date, resolveTz(provider?.timezone));
        rangeStart = new Date(bounds.fromIso).getTime();
        rangeEnd = new Date(bounds.toIso).getTime() + 1;
      }
    }
    let count = 0;
    let revenue = 0;
    let pendingCount = 0;
    let inProgressCount = 0;
    for (const b of bookings) {
      const s = (b.status || "").toLowerCase();
      if (s === "pending") pendingCount += 1;
      if (s === "started" || s === "in_progress") inProgressCount += 1;
      const ts = b.scheduled_at ? new Date(b.scheduled_at).getTime() : 0;
      if (ts >= rangeStart && ts < rangeEnd) {
        count += 1;
        if (s !== "cancelled" && s !== "canceled" && s !== "no_show") {
          revenue = addMoney(revenue, Number(b.total_amount || 0));
        }
      }
    }
    return { count, revenue, pendingCount, inProgressCount };
  }, [bookings, hasMounted, statsRange, provider?.timezone]);

  const statsRangeLabel = useMemo(() => {
    if (statsRange === "today") return t("web.provider.common.statsRange.today");
    if (statsRange === "week") return t("web.provider.common.statsRange.thisWeek");
    if (statsRange === "month") return t("web.provider.common.statsRange.thisMonth");
    return t("web.provider.common.statsRange.allTime");
  }, [statsRange, t]);

  // Paginated slice for current tab
  const getPagedItems = useCallback((items: ProviderBookingListItem[]) => {
    const start = (page - 1) * pageSize;
    return items.slice(start, start + pageSize);
  }, [page]);

  // ─── Sidebar helpers ───────────────────────────────────────────────────────
  const resolveGroupBookingId = useCallback((booking: ProviderBookingListItem): string => {
    const groupId = (booking as { group_booking_id?: string }).group_booking_id;
    if (typeof groupId === "string" && groupId.length > 0) return groupId;
    if (typeof booking.id === "string" && booking.id.startsWith("group:")) {
      return booking.id.slice("group:".length);
    }
    return "";
  }, []);

  const handleBookingClick = useCallback((booking: ProviderBookingListItem) => {
    if (mobileBookingShell && (booking as { is_group_booking?: boolean }).is_group_booking) {
      const rawId = resolveGroupBookingId(booking);
      if (rawId) {
        openGroupViewMode(rawId);
        return;
      }
    }
    const firstService = (booking.services as any)?.[0] || {};
    const apt: Appointment = {
      id: booking.id,
      booking_id: booking.id,
      ref_number: booking.booking_number || "",
      client_name: booking.customer_name || t("web.provider.common.customer"),
      service_id: firstService.offering_id || firstService.service_id || "",
      service_name: firstService.offering_name || firstService.service_name || t("web.provider.common.service"),
      scheduled_date: new Date(booking.scheduled_at).toLocaleDateString(getDefaultMoneyLocale(), { weekday: "short", month: "short", day: "numeric", year: "numeric", ...(bookingZone(booking) ? { timeZone: bookingZone(booking) } : {}) }),
      scheduled_time: new Date(booking.scheduled_at).toLocaleTimeString(getDefaultMoneyLocale(), { hour: "2-digit", minute: "2-digit", ...(bookingZone(booking) ? { timeZone: bookingZone(booking) } : {}) }),
      duration_minutes: firstService.duration_minutes || firstService.duration || 60,
      price: booking.total_amount || 0,
      status: booking.status as any,
      team_member_name: firstService.staff_name || booking.staff_name || "",
      team_member_id: firstService.staff_id || (booking as any).staff_id || "",
      location_type: booking.location_type || "at_salon",
      location_id: booking.location_id ?? "",
      address_line1: (booking as any).address?.line1 || "",
      address_city: (booking as any).address?.city || "",
      address_state: (booking as any).address?.state || "",
      address_country: (booking as any).address?.country || "",
      address_postal_code: (booking as any).address?.postal_code || "",
      address_latitude: (booking as any).address?.latitude ?? null,
      address_longitude: (booking as any).address?.longitude ?? null,
      travel_fee: (booking as any).travel_fee || 0,
      payment_status: (booking as any).payment_status || "",
      created_by: booking.customer_name || "",
      created_date: (booking as any).created_at || new Date().toISOString(),
      total_amount: booking.total_amount,
      is_group_booking: Boolean((booking as any).is_group_booking),
      group_booking_ref: (booking as any).group_booking_ref ?? null,
      recurring_series_id: (booking as any).recurring_series_id ?? null,
      is_recurring: Boolean((booking as any).is_recurring || (booking as any).recurring_series_id),
      recurring_series: (booking as any).recurring_series ?? null,
      recurrence_rule: (booking as any).recurrence_rule ?? null,
      recurrence_start_date: (booking as any).recurrence_start_date ?? null,
      recurrence_end_date: (booking as any).recurrence_end_date ?? null,
      recurrence_frequency: (booking as any).recurrence_frequency ?? null,
      recurrence_last_booking_date: (booking as any).recurrence_last_booking_date ?? null,
      recurrence_occurrences: (booking as any).recurrence_occurrences ?? null,
      services: (booking as any).services || [],
      products: (booking as any).products || [],
      // Carried through so switching this sidebar to edit doesn't save the
      // client source back as empty.
      referral_source_id: (booking as any).referral_source_id ?? null,
    } as Appointment;
    openViewMode(apt);
  }, [mobileBookingShell, resolveGroupBookingId]);

  const openBookingDetails = useCallback((booking: ProviderBookingListItem) => {
    if (mobileBookingShell && (booking as { is_group_booking?: boolean }).is_group_booking) {
      const rawId = resolveGroupBookingId(booking);
      if (rawId) {
        openGroupViewMode(rawId);
        return;
      }
    }
    const groupId = (booking as any).group_booking_id;
    if ((booking as any).is_group_booking) {
      const rawId =
        (typeof groupId === "string" && groupId.length > 0
          ? groupId
          : typeof booking.id === "string" && booking.id.startsWith("group:")
            ? booking.id.slice("group:".length)
            : "") || "";
      if (rawId) {
        router.push(`/provider/group-bookings?open_group_id=${encodeURIComponent(rawId)}`);
        return;
      }
      router.push("/provider/group-bookings");
      return;
    }
    router.push(`/provider/bookings/${booking.id}`);
  }, [mobileBookingShell, resolveGroupBookingId, router]);

  const handleAppointmentUpdated = useCallback((_updated: Appointment) => {
    clearFetcherCache();
    loadBookingsRef.current?.(true);
  }, []);

  const handleAppointmentDeleted = useCallback((_id: string) => {
    clearFetcherCache();
    loadBookingsRef.current?.(true);
  }, []);

  // ─── Yoco ──────────────────────────────────────────────────────────────────
  const shouldShowPayButton = (b: ProviderBookingListItem) => {
    if (!canProcessPayments) return false;
    if (!yocoEnabled && !paycloudEnabled) return false;
    const s = (b.status || "").toLowerCase();
    if (s === "cancelled" || s === "canceled") return false;
    const ps = ((b as any).payment_status || "").toLowerCase();
    if (ps === "paid") return false;
    // A fully-covered or refunded booking has nothing left to charge, and the
    // server rejects a zero-amount charge outright.
    return collectableAmount(b) > 0.01;
  };

  /**
   * Amount still collectable, mirroring `computeExpectedAmountForEntity` on the
   * server. Charging `total_amount` on a part-paid booking is rejected with
   * AMOUNT_MISMATCH, so the button must offer the outstanding balance.
   */
  const collectableAmount = (b: ProviderBookingListItem): number => {
    if (typeof b.outstanding_balance === "number") return Math.max(0, b.outstanding_balance);
    const unpaidAdditional = Array.isArray(b.additional_charges)
      ? b.additional_charges
          .filter((c) => isChargeOutstanding(c?.status))
          .reduce((sum, c) => addMoney(sum, Number(c?.amount || 0)), 0)
      : 0;
    return computeWalletGiftCoverageOutstanding({
      totalAmount: Number(b.total_amount ?? 0),
      totalPaid: Number(b.total_paid ?? 0),
      totalRefunded: Number(b.total_refunded ?? 0),
      walletAmount: Number(b.wallet_amount ?? 0),
      giftCardAmount: Number(b.gift_card_amount ?? 0),
      unpaidAdditionalCharges: unpaidAdditional,
    });
  };

  const handleCardMachinePayment = (b: ProviderBookingListItem) => {
    setCardMachineBooking(b);
    setCardMachineOpen(true);
  };

  // ─── Helpers ───────────────────────────────────────────────────────────────
  const getStatusColor = (s: string) => {
    switch (s) {
      case "confirmed": return "bg-green-100 text-green-800";
      case "pending": return "bg-yellow-100 text-yellow-800";
      case "cancelled": return "bg-red-100 text-red-800";
      case "completed": return "bg-blue-100 text-blue-800";
      case "in_progress": case "started": return "bg-purple-100 text-purple-800";
      case "no_show": return "bg-orange-100 text-orange-800";
      default: return "bg-gray-100 text-gray-800";
    }
  };

  const getServiceMode = (b: ProviderBookingListItem) =>
    b.location_type === "at_home"
      ? t("web.provider.common.locationType.houseCall")
      : t("web.provider.common.locationType.atSalon");

  const getServiceNames = (b: ProviderBookingListItem): string => {
    const svcs = b.services as any[] | undefined;
    if (!svcs || svcs.length === 0) return "—";
    return svcs.map((s) => s.offering_name || t("web.provider.common.service")).join(", ");
  };

  // §Hydration 2026-04: stable placeholder during SSR prevents #418 from
  // locale-dependent date formatting. Client swaps in the formatted string
  // once mounted.
  const bookingZone = (b: object | null | undefined) => {
    const row = b as { display_time_zone?: string | null; provider_timezone?: string | null } | null | undefined;
    return row?.display_time_zone?.trim() || row?.provider_timezone?.trim() || undefined;
  };
  const fmtDate = (iso?: string | null, timeZone?: string) => {
    if (!iso || !hasMounted) return "—";
    try {
      return new Date(iso).toLocaleDateString(getDefaultMoneyLocale(), {
        month: "short",
        day: "numeric",
        ...(timeZone ? { timeZone } : {}),
      });
    } catch { return "—"; }
  };
  const fmtTime = (iso?: string | null, timeZone?: string) => {
    if (!iso || !hasMounted) return "—";
    try {
      return new Date(iso).toLocaleTimeString(getDefaultMoneyLocale(), {
        hour: "2-digit",
        minute: "2-digit",
        ...(timeZone ? { timeZone } : {}),
      });
    } catch { return "—"; }
  };
  const fmtDateLong = (iso?: string | null, timeZone?: string) => {
    if (!iso || !hasMounted) return "—";
    try {
      return new Date(iso).toLocaleDateString(getDefaultMoneyLocale(), {
        weekday: "short",
        month: "short",
        day: "numeric",
        ...(timeZone ? { timeZone } : {}),
      });
    } catch { return "—"; }
  };

  // Deterministic avatar color derived from the customer name so the same
  // client always gets the same chip color in the table. Avoids random seed
  // differences between SSR and CSR.
  const getAvatarPalette = (name: string): { bg: string; text: string } => {
    const palettes = [
      { bg: "bg-pink-100", text: "text-pink-700" },
      { bg: "bg-purple-100", text: "text-purple-700" },
      { bg: "bg-indigo-100", text: "text-indigo-700" },
      { bg: "bg-blue-100", text: "text-blue-700" },
      { bg: "bg-teal-100", text: "text-teal-700" },
      { bg: "bg-emerald-100", text: "text-emerald-700" },
      { bg: "bg-amber-100", text: "text-amber-700" },
      { bg: "bg-rose-100", text: "text-rose-700" },
    ];
    let hash = 0;
    for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) | 0;
    return palettes[Math.abs(hash) % palettes.length];
  };
  const getInitials = (name: string): string => {
    const parts = (name || "?").trim().split(/\s+/).slice(0, 2);
    return parts.map((p) => p.charAt(0).toUpperCase()).join("") || "?";
  };

  // ─── Render bookings list (either table or cards) ──────────────────────────
  const renderBookingsList = (items: ProviderBookingListItem[]) => {
    const paged = getPagedItems(items);
    const totalPages = Math.ceil(items.length / pageSize);

    if (items.length === 0) {
      return (
        <EmptyState
          title={t("web.provider.bookings.emptyTitle")}
          description={t("web.provider.bookings.emptyDescription")}
        />
      );
    }

    return (
      <>
        {viewMode === "table" ? (
          /* Modern desktop table — sticky header, zebra-ish hover, avatars,
             status pill column, inline primary action + overflow. */
          <div className="provider-table">
            <div className="provider-table-scroll overflow-x-auto" style={{ maxHeight: "calc(100vh - 340px)" }}>
              <Table className="min-w-[960px]">
                <TableHeader className="sticky top-0 z-10 bg-gray-50/95 backdrop-blur supports-[backdrop-filter]:bg-gray-50/70 shadow-[inset_0_-1px_0_rgba(0,0,0,0.06)]">
                  <TableRow className="hover:bg-transparent">
                    <TableHead className="w-10 py-3">
                      <span className="sr-only">{t("web.provider.bookings.list.select")}</span>
                    </TableHead>
                    <TableHead className="py-3 text-[11px] font-semibold uppercase tracking-wide text-gray-500">{t("web.provider.bookings.list.ref")}</TableHead>
                    <TableHead className="py-3 text-[11px] font-semibold uppercase tracking-wide text-gray-500">{t("web.provider.appointmentReview.client")}</TableHead>
                    <TableHead className="py-3 text-[11px] font-semibold uppercase tracking-wide text-gray-500">{t("web.provider.common.service")}</TableHead>
                    <TableHead className="py-3 text-[11px] font-semibold uppercase tracking-wide text-gray-500">{t("web.provider.bookings.groupView.when")}</TableHead>
                    <TableHead className="py-3 text-[11px] font-semibold uppercase tracking-wide text-gray-500">{t("web.provider.bookings.list.mode")}</TableHead>
                    <TableHead className="py-3 text-[11px] font-semibold uppercase tracking-wide text-gray-500">{t("web.provider.sidebar.sections.team")}</TableHead>
                    <TableHead className="py-3 text-[11px] font-semibold uppercase tracking-wide text-gray-500 text-end">{t("web.provider.catalogueProducts.price")}</TableHead>
                    <TableHead className="py-3 text-[11px] font-semibold uppercase tracking-wide text-gray-500">{t("web.provider.common.statusLabel")}</TableHead>
                    <TableHead className="py-3 text-[11px] font-semibold uppercase tracking-wide text-gray-500 text-end">{t("web.provider.common.actions")}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {paged.map((b, idx) => {
                    const name = b.customer_name || t("web.provider.common.customer");
                    const palette = getAvatarPalette(name);
                    const isSel = selectedBookings.has(b.id);
                    const primaryAction = primaryBookingAction(b);
                    return (
                      <TableRow
                        key={b.id}
                        data-selected={isSel ? "true" : undefined}
                        className={
                          "cursor-pointer transition-colors border-b border-gray-100 " +
                          (idx % 2 === 0 ? "bg-white " : "bg-gray-50/40 ") +
                          "hover:bg-primary/[0.035] data-[selected=true]:bg-primary/[0.06]"
                        }
                        onClick={() => handleBookingClick(b)}
                      >
                        <TableCell className="py-3" onClick={(e) => e.stopPropagation()}>
                          <button
                            onClick={() => {
                              const s = new Set(selectedBookings);
                              s.has(b.id) ? s.delete(b.id) : s.add(b.id);
                              setSelectedBookings(s);
                            }}
                            className="p-1 rounded hover:bg-gray-100"
                            aria-label={isSel ? t("web.provider.bookings.deselectBooking") : t("web.provider.bookings.selectBooking")}
                          >
                            {isSel ? (
                              <CheckSquare className="w-4 h-4 text-primary" />
                            ) : (
                              <Square className="w-4 h-4 text-gray-300" />
                            )}
                          </button>
                        </TableCell>
                        <TableCell className="py-3 font-mono text-xs text-gray-700">
                          {b.booking_number || "—"}
                        </TableCell>
                        <TableCell className="py-3">
                          <div className="flex items-center gap-2.5 min-w-0">
                            <div className={`flex-shrink-0 h-8 w-8 rounded-full flex items-center justify-center text-[11px] font-semibold ${palette.bg} ${palette.text}`}>
                              {getInitials(name)}
                            </div>
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <div className="font-medium text-sm text-gray-900 truncate">{name}</div>
                                {(b as any).is_group_booking ? (
                                  <span className="inline-flex items-center rounded-full border border-violet-200 bg-violet-50 px-1.5 py-0.5 text-[10px] font-semibold text-violet-800">
                                    {t("web.provider.bookings.detail.badges.group")}
                                  </span>
                                ) : null}
                              </div>
                              {b.location_name && (
                                <div className="text-[11px] text-gray-500 truncate">{b.location_name}</div>
                              )}
                            </div>
                          </div>
                        </TableCell>
                        <TableCell className="py-3">
                          <div className="max-w-[220px] truncate text-sm text-gray-800" title={getServiceNames(b)}>
                            {getServiceNames(b)}
                          </div>
                        </TableCell>
                        <TableCell className="py-3">
                          <div className="leading-tight" suppressHydrationWarning>
                            <div className="text-sm font-medium text-gray-900">{fmtDate(b.scheduled_at, bookingZone(b))}</div>
                            <div className="text-[11px] text-gray-500">{fmtTime(b.scheduled_at, bookingZone(b))}</div>
                          </div>
                        </TableCell>
                        <TableCell className="py-3">
                          <span className={
                            "inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium " +
                            (b.location_type === "at_home"
                              ? "bg-indigo-50 text-indigo-700 border border-indigo-100"
                              : "bg-slate-50 text-slate-700 border border-slate-100")
                          }>
                            {getServiceMode(b)}
                          </span>
                        </TableCell>
                        <TableCell className="py-3">
                          <span className={"text-sm " + (b.staff_name ? "font-medium text-gray-800" : "text-gray-400 italic")}>
                            {b.staff_name || t("web.provider.common.unassigned")}
                          </span>
                        </TableCell>
                        <TableCell className="py-3 text-end">
                          <Money amount={b.total_amount || 0} className="font-semibold text-gray-900 tabular-nums" />
                          {(b as { till_payment_label?: string | null }).till_payment_label ? (
                            <p className="text-[11px] text-slate-500 mt-0.5">
                              {tillPaymentText(b)}
                            </p>
                          ) : null}
                        </TableCell>
                        <TableCell className="py-3">
                          <AppointmentStatusBadge
                            status={b.status}
                            dbStatus={(b as { db_status?: string | null }).db_status}
                            depositDueAt={(b as { deposit_due_at?: string | null }).deposit_due_at}
                          />
                        </TableCell>
                        <TableCell className="py-3 text-end" onClick={(e) => e.stopPropagation()}>
                          <div className="flex items-center justify-end gap-1">
                            {primaryAction && (
                              <Button
                                size="sm"
                                onClick={() => runPrimaryBookingAction(b, primaryAction)}
                                className="bg-violet-600 hover:bg-violet-700 text-white text-[11px] h-7 px-2.5"
                              >
                                {primaryAction.label}
                              </Button>
                            )}
                            {shouldShowPayButton(b) && (paycloudEnabled || yocoEnabled) ? (
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => handleCardMachinePayment(b)}
                                className="text-[11px] h-7 px-2 border-gray-200 text-gray-700 hover:bg-gray-50"
                                title={t("web.provider.bookings.takePayment")}
                                aria-label={t("web.provider.bookings.takePayment")}
                              >
                                <CreditCard className="w-3.5 h-3.5" />
                              </Button>
                            ) : null}
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => openBookingDetails(b)}
                              className="text-[11px] h-7 px-2 text-gray-600"
                              aria-label={t("web.provider.bookings.details")}
                            >
                              {t("web.provider.bookings.details")}
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          </div>
        ) : (
          /* Card view */
          <div className="space-y-3">
            {paged.map((b) => {
              const primaryAction = primaryBookingAction(b);
              return (
              <div
                key={b.id}
                className={`bg-white border rounded-xl p-4 sm:p-5 hover:shadow-md transition-all cursor-pointer ${selectedBookings.has(b.id) ? "ring-2 ring-primary" : ""}`}
                onClick={() => handleBookingClick(b)}
              >
                <div className="flex items-start justify-between gap-3 mb-3">
                  <div className="flex items-center gap-2 flex-1 min-w-0" onClick={(e) => e.stopPropagation()}>
                    <button
                      onClick={() => {
                        const s = new Set(selectedBookings);
                        s.has(b.id) ? s.delete(b.id) : s.add(b.id);
                        setSelectedBookings(s);
                      }}
                      className="flex-shrink-0 p-1"
                    >
                      {selectedBookings.has(b.id) ? (
                        <CheckSquare className="w-4 h-4 text-primary" />
                      ) : (
                        <Square className="w-4 h-4 text-gray-400" />
                      )}
                    </button>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <h3 className="font-semibold text-gray-900 truncate">{b.customer_name || t("web.provider.common.customer")}</h3>
                        {b.customer_identity_verified ? (
                          <VerifiedBadge verified iconOnly />
                        ) : null}
                        {(b as any).is_group_booking ? (
                          <span className="inline-flex items-center rounded-full border border-violet-200 bg-violet-50 px-1.5 py-0.5 text-[10px] font-semibold text-violet-800">
                            {t("web.provider.bookings.detail.badges.group")}
                          </span>
                        ) : null}
                      </div>
                      <p className="text-xs text-gray-500">#{b.booking_number}</p>
                    </div>
                  </div>
                  <AppointmentStatusBadge
                    status={b.status}
                    dbStatus={(b as { db_status?: string | null }).db_status}
                    depositDueAt={(b as { deposit_due_at?: string | null }).deposit_due_at}
                  />
                </div>

                <div className="grid grid-cols-2 gap-2 text-sm py-2 border-t border-gray-100">
                  <div>
                    <span className="text-gray-500 text-xs">{t("web.provider.common.service")}</span>
                    <p className="font-medium truncate" title={getServiceNames(b)}>{getServiceNames(b)}</p>
                  </div>
                  <div>
                    <span className="text-gray-500 text-xs">{t("web.provider.portal.newSaleDialog.teamMember")}</span>
                    <p className={b.staff_name ? "font-medium" : "text-gray-400 italic"}>
                      {b.staff_name || t("web.provider.common.unassigned")}
                    </p>
                  </div>
                  <div>
                    <span className="text-gray-500 text-xs">{t("web.provider.common.date")}</span>
                    <p className="font-medium" suppressHydrationWarning>
                      {fmtDateLong(b.scheduled_at, bookingZone(b))}
                    </p>
                  </div>
                  <div>
                    <span className="text-gray-500 text-xs">{t("web.provider.common.time")}</span>
                    <p className="font-medium" suppressHydrationWarning>
                      {fmtTime(b.scheduled_at, bookingZone(b))}
                    </p>
                  </div>
                  <div>
                    <span className="text-gray-500 text-xs">{t("web.provider.bookings.list.serviceMode")}</span>
                    <p className="font-medium">{getServiceMode(b)}</p>
                  </div>
                  {b.location_name && (
                    <div>
                      <span className="text-gray-500 text-xs">{t("web.provider.common.location")}</span>
                      <p className="font-medium truncate">{b.location_name}</p>
                    </div>
                  )}
                </div>

                <div className="flex items-center justify-between pt-3 border-t border-gray-100" onClick={(e) => e.stopPropagation()}>
                  <div>
                    <span className="text-xs text-gray-500">{t("web.provider.bookings.groupFinancials.total")}</span>
                    <p className="font-bold text-lg"><Money amount={b.total_amount || 0} /></p>
                    {(b as { till_payment_label?: string | null }).till_payment_label ? (
                      <p className="text-[11px] text-slate-500">
                        {tillPaymentText(b)}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex gap-1.5">
                    {primaryAction && (
                      <Button size="sm" onClick={() => runPrimaryBookingAction(b, primaryAction)} className="bg-purple-600 hover:bg-purple-700 text-white text-xs h-9">
                        {primaryAction.label}
                      </Button>
                    )}
                    {shouldShowPayButton(b) && (paycloudEnabled || yocoEnabled) ? (
                      <Button variant="outline" size="sm" onClick={() => handleCardMachinePayment(b)} className="gap-1 text-xs h-9">
                        <CreditCard className="w-3 h-3" /> {t("web.provider.bookings.pay")}
                      </Button>
                    ) : null}
                    <Button variant="ghost" size="sm" onClick={() => openBookingDetails(b)} className="text-xs h-9">
                      {t("web.provider.bookings.details")}
                    </Button>
                  </div>
                </div>
              </div>
              );
            })}
          </div>
        )}

        {totalPages > 1 && (
          <div className="mt-4">
            <Pagination currentPage={page} totalPages={totalPages} onPageChange={setPage} />
          </div>
        )}
      </>
    );
  };

  // ─── Render ────────────────────────────────────────────────────────────────
  if (isLoading) {
    return (
      <div className="container mx-auto px-4 py-8">
        <LoadingTimeout loadingMessage={t("web.provider.bookings.loading")} />
      </div>
    );
  }

  return (
    <RoleGuard allowedRoles={["provider_owner", "provider_staff"]}>
      <div className="w-full max-w-full overflow-x-hidden">
        <div className="flex items-center justify-between mb-2">
          <PageHeader
            title={t("web.provider.bookings.pageTitle")}
            subtitle={t("web.provider.bookings.pageSubtitle")}
            breadcrumbs={[
              { label: t("web.provider.common.breadcrumbHome"), href: "/" },
              { label: t("web.provider.common.breadcrumbProvider"), href: "/provider" },
              { label: t("web.provider.common.breadcrumbBookings") },
            ]}
          />
          {canCreateAppointments && (
            <Button
              onClick={() => {
                const nowInSalon = wallClockPartsInTz(new Date(), resolveTz(provider?.timezone));
                openCreateMode({
                  staffId: "",
                  date: nowInSalon.scheduled_date,
                  startTime: nowInSalon.scheduled_time,
                });
              }}
              className="provider-btn-brand px-5"
            >
              <Plus className="w-4 h-4 me-2" />
              <span className="hidden sm:inline">{t("web.provider.bookings.newAppointment")}</span>
              <span className="sm:hidden">{t("web.provider.bookings.newShort")}</span>
            </Button>
          )}
        </div>

        {/* Snapshot stats strip with its own time-period filter. Revenue
            card inherits brand accent. Mobile: 2 cols; ≥sm: 4 cols. */}
        <div className="mb-3 flex items-center justify-between gap-2">
          <div className="inline-flex items-center gap-1.5 rounded-xl border border-gray-200 bg-white p-1 shadow-sm">
            {([
              ["today", t("web.provider.common.dateRange.today")],
              ["week", t("web.provider.common.dateRange.week")],
              ["month", t("web.provider.common.dateRange.month")],
              ["all", t("web.provider.common.all")],
            ] as Array<[StatsRange, string]>).map(([value, label]) => (
              <button
                key={value}
                type="button"
                onClick={() => handleStatsRangeChange(value)}
                className={
                  "rounded-md px-2.5 py-1 text-xs font-medium transition-colors " +
                  (statsRange === value
                    ? "bg-gray-900 text-white shadow-sm"
                    : "text-gray-600 hover:bg-gray-50")
                }
                aria-pressed={statsRange === value}
              >
                {label}
              </button>
            ))}
          </div>
          {isRefreshing && (
            <span className="hidden sm:inline-flex items-center gap-1.5 text-[11px] text-gray-500">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
              {t("web.provider.common.live")}
            </span>
          )}
        </div>
        <div className="mb-4 grid grid-cols-2 sm:grid-cols-4 gap-2 sm:gap-3">
          <StatTile
            icon={<CalendarCheck className="w-4 h-4" />}
            label={statsRangeLabel}
            value={statsSnapshot.count.toLocaleString()}
            tone="slate"
          />
          <StatTile
            icon={<CalendarClock className="w-4 h-4" />}
            label={t("web.provider.common.status.pending")}
            value={statsSnapshot.pendingCount.toLocaleString()}
            tone={statsSnapshot.pendingCount > 0 ? "amber" : "slate"}
          />
          <StatTile
            icon={<PlayCircle className="w-4 h-4" />}
            label={t("web.provider.bookings.inProgressLabel")}
            value={statsSnapshot.inProgressCount.toLocaleString()}
            tone={statsSnapshot.inProgressCount > 0 ? "violet" : "slate"}
          />
          <StatTile
            icon={<Banknote className="w-4 h-4" />}
            label={t("web.provider.common.statsRange.revenue", { range: statsRangeLabel })}
            value={<Money amount={statsSnapshot.revenue} />}
            tone="brand"
          />
        </div>

        {/* Sync + View toggle */}
        <div className="mb-4 flex items-center justify-between">
          <SyncIndicator isSyncing={isRefreshing} lastSynced={lastSynced} size="sm" />
          <div className="flex items-center border rounded-lg overflow-hidden">
            {mobileBookingShell ? (
              <button
                onClick={() => handleViewChange("day")}
                className={`p-2 ${viewMode === "day" ? "bg-gray-100 text-gray-900" : "text-gray-400 hover:text-gray-600"}`}
                title={t("web.provider.common.viewMode.day")}
                aria-label={t("web.provider.common.viewMode.day")}
                aria-pressed={viewMode === "day"}
              >
                <Calendar className="w-4 h-4" />
              </button>
            ) : null}
            <button
              onClick={() => handleViewChange("table")}
              className={`p-2 ${viewMode === "table" ? "bg-gray-100 text-gray-900" : "text-gray-400 hover:text-gray-600"}`}
              title={t("web.provider.common.viewMode.table")}
              aria-label={t("web.provider.common.viewMode.table")}
              aria-pressed={viewMode === "table"}
            >
              <List className="w-4 h-4" />
            </button>
            <button
              onClick={() => handleViewChange("cards")}
              className={`p-2 ${viewMode === "cards" ? "bg-gray-100 text-gray-900" : "text-gray-400 hover:text-gray-600"}`}
              title={t("web.provider.common.viewMode.cards")}
              aria-label={t("web.provider.common.viewMode.cards")}
              aria-pressed={viewMode === "cards"}
            >
              <LayoutGrid className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Conflict Alert */}
        {conflictError && (
          <BookingConflictAlert
            conflictMessage={conflictError}
            onRefresh={() => { setConflictError(null); loadBookings(); }}
            onDismiss={() => setConflictError(null)}
          />
        )}

        {mobileBookingShell ? (
          <RealtimeFlashBanner message={flashMessage} onDismiss={dismissFlash} />
        ) : null}

        {viewMode === "day" && mobileBookingShell ? (
          <BookingsDayHub
            className="-mx-4"
            bookings={hubBookings}
            statsRange={
              statsRange === "today" || statsRange === "week" || statsRange === "month"
                ? statsRange
                : "all"
            }
            locationId={selectedLocationId ?? undefined}
            stats={{
              ...statsSnapshot,
              waitingRoomCount,
            }}
            onOpenBooking={(booking) => {
              const full = bookings.find((b) => b.id === booking.id);
              if (full) handleBookingClick(full);
            }}
            getPrimaryAction={(booking) => {
              const full = bookings.find((b) => b.id === booking.id);
              return full ? primaryBookingAction(full) : null;
            }}
            onPrimaryAction={(booking, action) => {
              const full = bookings.find((b) => b.id === booking.id);
              if (full) runPrimaryBookingAction(full, action);
            }}
            onBookingsRefresh={() => loadBookings(true)}
            stalePendingCount={stalePendingCount}
            pendingActionIds={pendingActionIds}
            openCloseOutQueue={openCloseOutQueue}
            canEditAppointments={canEditAppointments}
            providerTimezone={provider?.timezone ?? null}
          />
        ) : (
          <>
        {/* Bulk Actions */}
        <BulkBookingActions
          selectedIds={selectedBookings}
          onSelectionChange={setSelectedBookings}
          onBulkAction={handleBulkAction}
          totalCount={filteredBookings.length}
          visibleIds={filteredBookings.map((b) => b.id)}
        />

        {/* Filters bar */}
        <div className="mb-6 flex flex-col md:flex-row gap-3 bg-white p-4 rounded-xl shadow-sm border border-gray-200">
          <div className="relative flex-1">
            <Search className="absolute start-3 top-1/2 transform -translate-y-1/2 text-gray-400 w-4 h-4" />
            <Input
              placeholder={t("web.provider.bookings.searchPlaceholder")}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="ps-10 min-h-[44px]"
            />
          </div>
          <Select value={dateRange} onValueChange={(v) => setDateRange(v as DateRange)}>
            <SelectTrigger className="w-full md:w-48 min-h-[44px]">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="today">{t("web.provider.common.dateRange.today")}</SelectItem>
              <SelectItem value="week">{t("web.provider.common.dateRange.thisWeek")}</SelectItem>
              <SelectItem value="month">{t("web.provider.common.dateRange.monthToDate")}</SelectItem>
              <SelectItem value="all_time">{t("web.provider.common.dateRange.allTime")}</SelectItem>
            </SelectContent>
          </Select>
          <Select value={statusFilter} onValueChange={(v) => setStatusFilter(v as BookingStatus)}>
            <SelectTrigger className="w-full md:w-48 min-h-[44px]">
              <SelectValue placeholder={t("web.provider.bookings.statusPlaceholder")} />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">{t("web.provider.common.allStatuses")}</SelectItem>
              <SelectItem value="pending">{t("web.provider.common.status.pending")}</SelectItem>
              <SelectItem value="confirmed">{t("web.provider.common.status.confirmed")}</SelectItem>
              <SelectItem value="in_progress">{t("web.provider.common.status.inProgress")}</SelectItem>
              <SelectItem value="completed">{t("web.provider.common.status.completed")}</SelectItem>
              <SelectItem value="cancelled">{t("web.provider.common.status.cancelled")}</SelectItem>
              <SelectItem value="no_show">{t("web.provider.common.status.noShow")}</SelectItem>
            </SelectContent>
          </Select>
          {locations.length > 0 && (
            <Select value={locationFilter} onValueChange={setLocationFilter}>
              <SelectTrigger className="w-full md:w-56 min-h-[44px]">
                <SelectValue placeholder={t("web.provider.bookings.locationPlaceholder")} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t("web.provider.common.allLocations")}</SelectItem>
                {locations.map((loc) => (
                  <SelectItem key={loc.id} value={loc.id}>{loc.name || t("web.provider.common.location")}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>

        {/* Bookings with status tabs */}
        {error ? (
          <EmptyState
            title={t("web.provider.bookings.loadFailed")}
            description={error}
            action={{ label: t("web.provider.common.retry"), onClick: () => loadBookings() }}
          />
        ) : (
          <Tabs defaultValue="all" className="w-full max-w-full overflow-x-hidden" onValueChange={() => setPage(1)}>
            <div
              className="w-full overflow-x-auto -mx-4 px-4 sm:mx-0 sm:px-0 [&::-webkit-scrollbar]:hidden [-ms-overflow-style:none] [scrollbar-width:none]"
              style={{ WebkitOverflowScrolling: "touch" }}
            >
              <div className="min-w-max sm:min-w-0">
                <TabsList className="inline-flex h-auto w-full sm:w-auto gap-1 sm:gap-2 bg-transparent p-0 sm:p-1 sm:bg-muted rounded-none sm:rounded-md border-b border-gray-200 sm:border-b-0">
                  {([
                    ["all", t("web.provider.common.all"), filteredBookings.length],
                    ["pending", t("web.provider.common.status.pending"), groupedBookings.pending.length],
                    ["confirmed", t("web.provider.common.status.confirmed"), groupedBookings.confirmed.length],
                    ["in_progress", t("web.provider.common.status.inProgress"), groupedBookings.in_progress.length],
                    ["completed", t("web.provider.common.status.completed"), groupedBookings.completed.length],
                    ["cancelled", t("web.provider.common.status.cancelled"), groupedBookings.cancelled.length],
                    ["no_show", t("web.provider.common.status.noShows"), groupedBookings.no_show.length],
                  ] as const).map(([value, label, count]) => (
                    <TabsTrigger
                      key={value}
                      value={value}
                      className="group flex-shrink-0 px-4 sm:px-3 py-3 sm:py-1.5 text-sm font-medium rounded-none sm:rounded-sm border-b-2 border-transparent data-[state=active]:border-primary data-[state=active]:bg-transparent sm:data-[state=active]:bg-primary data-[state=active]:text-primary sm:data-[state=active]:text-white transition-all duration-200 hover:text-primary sm:hover:text-white whitespace-nowrap"
                    >
                      <span className="inline-flex items-center gap-1.5">
                        {label}
                        <span
                          className="inline-flex h-5 min-w-[1.25rem] items-center justify-center rounded-full bg-gray-100 px-1.5 text-[11px] font-semibold text-gray-600 group-data-[state=active]:bg-primary/10 group-data-[state=active]:text-primary sm:group-data-[state=active]:bg-white/20 sm:group-data-[state=active]:text-white"
                        >
                          {count}
                        </span>
                      </span>
                    </TabsTrigger>
                  ))}
                </TabsList>
              </div>
            </div>

            <TabsContent value="all" className="mt-6">
              {renderBookingsList(filteredBookings)}
            </TabsContent>
            <TabsContent value="pending" className="mt-6">
              {renderBookingsList(groupedBookings.pending)}
            </TabsContent>
            <TabsContent value="confirmed" className="mt-6">
              {renderBookingsList(groupedBookings.confirmed)}
            </TabsContent>
            <TabsContent value="in_progress" className="mt-6">
              {renderBookingsList(groupedBookings.in_progress)}
            </TabsContent>
            <TabsContent value="completed" className="mt-6">
              {renderBookingsList(groupedBookings.completed)}
            </TabsContent>
            <TabsContent value="cancelled" className="mt-6">
              {renderBookingsList(groupedBookings.cancelled)}
            </TabsContent>
            <TabsContent value="no_show" className="mt-6">
              {renderBookingsList(groupedBookings.no_show)}
            </TabsContent>
          </Tabs>
        )}
          </>
        )}

        <Dialog open={journeyDialog != null} onOpenChange={(open) => !open && setJourneyDialog(null)}>
          <DialogContent className="rounded-2xl max-w-sm">
            <DialogHeader>
              <DialogTitle>{t("web.provider.bookings.startJourneyTitle")}</DialogTitle>
            </DialogHeader>
            <EtaPicker value={journeyEtaMinutes} onChange={setJourneyEtaMinutes} />
            <DialogFooter>
              <Button variant="outline" onClick={() => setJourneyDialog(null)}>
                {t("web.provider.common.cancel")}
              </Button>
              <Button
                onClick={() => {
                  if (!journeyDialog) return;
                  const target = journeyDialog;
                  setJourneyDialog(null);
                  void handleStatusChange(target.id, "start_journey", target.version);
                }}
              >
                {t("web.provider.bookings.startJourneyAction")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {completeBlock ? (
          <BookingCompleteConfirmDialog
            open
            onOpenChange={(open) => {
              if (!open) setCompleteBlock(null);
            }}
            reason={completeBlock.reason}
            message={completeBlock.message}
            blockers={completeBlock.reason === "checklist" ? completeBlock.blockers : undefined}
            handoverBusy={handoverBusy}
            onHandoverAction={(blocker, actionId) => void handleListHandoverAction(blocker, actionId)}
            canCompleteWithBalance={isOwner || isManager}
            busy={completeBlockBusy}
            onCollectPayment={
              completeBlock.reason === "checklist" || completeBlock.reason === "outstanding"
                ? () => {
                    const id = completeBlock.bookingId;
                    setCompleteBlock(null);
                    router.push(`/provider/bookings/${id}?focusPayment=1`);
                  }
                : undefined
            }
            onCompleteAnyway={async (unpaidReason) => {
              setCompleteBlockBusy(true);
              try {
                await handleStatusChange(
                  completeBlock.bookingId,
                  "completed",
                  undefined,
                  unpaidReason
                    ? { allow_unpaid: true, unpaid_reason: unpaidReason, handoverConfirmed: true }
                    : { handoverConfirmed: true },
                );
              } finally {
                setCompleteBlockBusy(false);
              }
            }}
          />
        ) : null}

        {pendingCompletion ? (
          <PostCompletionSheet
            open
            bookingId={pendingCompletion.id}
            primaryServiceName={pendingCompletion.service_name}
            primaryOfferingId={pendingCompletion.offering_id}
            customerName={pendingCompletion.customer_name}
            walkInOrUnpaidComplete={pendingCompletion.walk_in_or_unpaid ?? true}
            onDismiss={() => setPendingCompletion(null)}
          />
        ) : null}

        {cardMachineBooking ? (
          <CardMachineCollectDialog
            open={cardMachineOpen}
            onOpenChange={setCardMachineOpen}
            amount={collectableAmount(cardMachineBooking)}
            autoStart
            tipIncludedInAmount={paycloudTipIncludedInChargeAmount(
              Number((cardMachineBooking as { tip_amount?: number }).tip_amount ?? 0),
            )}
            entity={{
              entityType: "booking",
              entityId: cardMachineBooking.id,
              bookingId: cardMachineBooking.id,
              bookingLocationId: (cardMachineBooking as { location_id?: string | null }).location_id ?? null,
            }}
            onSuccess={() => {
              loadBookings();
              setCardMachineOpen(false);
            }}
          />
        ) : null}

        {/* Appointment sidebar for full detail view */}
        <BookingSheetHost
          teamMembers={teamMembers}
          services={services}
          locations={locations}
          onAppointmentCreated={() => {
            clearFetcherCache();
            loadBookings();
          }}
          onAppointmentUpdated={handleAppointmentUpdated}
          onAppointmentDeleted={handleAppointmentDeleted}
          onRefresh={() => {
            clearFetcherCache();
            loadBookingsRef.current?.(true);
          }}
        />
      </div>
    </RoleGuard>
  );
}

/** Compact snapshot tile for the bookings page header strip. Mobile-first; brand accent for the
 *  revenue tile so the money metric stands out. */
type StatTileTone = "slate" | "amber" | "violet" | "brand";

function StatTile({
  icon,
  label,
  value,
  tone,
}: {
  icon: React.ReactNode;
  label: string;
  value: React.ReactNode;
  tone: StatTileTone;
}) {
  const palette: Record<StatTileTone, { wrap: string; iconWrap: string; label: string }> = {
    slate: {
      wrap: "border-gray-200 bg-white",
      iconWrap: "bg-gray-100 text-gray-600",
      label: "text-gray-500",
    },
    amber: {
      wrap: "border-amber-200 bg-amber-50/70",
      iconWrap: "bg-amber-100 text-amber-700",
      label: "text-amber-700",
    },
    violet: {
      wrap: "border-violet-200 bg-violet-50/70",
      iconWrap: "bg-violet-100 text-violet-700",
      label: "text-violet-700",
    },
    brand: {
      wrap: "border-primary/20 bg-gradient-to-br from-primary/5 to-primary/[0.02]",
      iconWrap: "bg-primary/10 text-primary",
      label: "text-primary",
    },
  };
  const c = palette[tone];
  return (
    <div className={`rounded-2xl border ${c.wrap} p-3 sm:p-4 shadow-sm`}>
      <div className="flex items-center gap-2 sm:gap-3">
        <div className={`flex h-8 w-8 sm:h-9 sm:w-9 items-center justify-center rounded-lg ${c.iconWrap}`}>
          {icon}
        </div>
        <div className="min-w-0 flex-1">
          <div className={`text-[11px] sm:text-xs font-medium uppercase tracking-wide ${c.label}`}>{label}</div>
          <div className="text-base sm:text-lg font-semibold text-gray-900 truncate">{value}</div>
        </div>
      </div>
    </div>
  );
}
