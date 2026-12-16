"use client";

import { useTranslation } from "@beautonomi/i18n";

import React, { useState, useEffect, useCallback, useRef } from "react";
import dynamic from "next/dynamic";
import { useRouter, useSearchParams } from "next/navigation";
import { providerApi } from "@/lib/provider-portal/api";
import type { Appointment, Shift, TeamMember } from "@/lib/provider-portal/types";
import { fetcher, PROVIDER_BOOTSTRAP_TIMEOUT_MS } from "@/lib/http/fetcher";
import { Button } from "@/components/ui/button";
import { ChevronLeft, ChevronRight, Plus, Settings, Users, RefreshCw, SlidersHorizontal, Printer, PersonStanding, X } from "lucide-react";
import { useProviderPortal } from "@/providers/provider-portal/ProviderPortalProvider";
import LoadingTimeout from "@/components/ui/loading-timeout";
import EmptyState from "@/components/ui/empty-state";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  DropdownMenuSeparator,
  DropdownMenuCheckboxItem,
} from "@/components/ui/dropdown-menu";
// Side-effect imports to register stub components with Turbopack (workaround for HMR bug)
import "@/components/provider-portal/AppointmentDialogMobile";
import "@/components/provider-portal/AppointmentDetailsModal";
import { format, startOfWeek, endOfWeek, addDays } from "date-fns";
import { deriveGridHourWindow, formatDateKeyInTimeZone, mergeOperatingHours, multiplyMoney, type WeeklyHours } from "@beautonomi/utils";
import { calendarDayFromYmd, dateRangeBoundsUtc, resolveTz, nowInTz } from "@/lib/dates/provider-tz";
import { useRoutePerformance } from "@/lib/performance/useRoutePerformance";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Calendar } from "@/components/ui/calendar";
import { cn } from "@/lib/utils";
import { computeBookingOutstandingDisplay } from "@/lib/bookings/display-invariants";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Badge } from "@/components/ui/badge";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Checkbox } from "@/components/ui/checkbox";
import { Separator } from "@/components/ui/separator";
import { PreferencesPanel, MangomintStatusLegend } from "@/components/calendar";
import { openViewMode, openCreateMode, openGroupSheet, openGroupViewMode } from "@/stores/appointment-sidebar-store";
import { filterStaffForServiceColumns } from "@/lib/provider/staff-public-bookable";
import { BookingSheetHost } from "@/components/provider/booking";
import { WaitingRoomButton, WaitingRoomPanel } from "@/components/waitingRoom";
import { useSupabaseRealtime } from "@/hooks/useSupabaseRealtime";
import { getSupabaseClient } from "@/lib/supabase/client";
import type { ServiceItem, TimeBlock, AvailabilityBlockDisplay } from "@/lib/provider-portal/types";
import {
  expandTimeBlocksForCalendarRange,
  resolveTimeBlockRecordId,
} from "@/components/provider-portal/calendar/expand-time-blocks";
import { AppointmentStatus, mapStatus } from "@/lib/scheduling/mangomintAdapter";
import { TimeBlockSidebar } from "@/components/calendar/TimeBlockSidebar";
import { useTimeBlockSidebar, openEditTimeBlockMode } from "@/stores/time-block-sidebar-store";
import { useCalendarPreferences } from "@/lib/settings/calendarPreferences";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Contrast, Eye, EyeOff, Grid3X3, Tag, DollarSign, Palette, Clock } from "lucide-react";
import { toast } from "sonner";
import { useMediaQueryMatch, TW_MD_MIN_QUERY } from "@/hooks/useMediaQueryMatch";
import type { CalendarInitialPayload } from "./fetch-calendar-initial";

const CalendarDesktopWithDnd = dynamic(
  () =>
    import("@/components/provider-portal/CalendarDesktopWithDnd").then(
      (m) => m.CalendarDesktopWithDnd
    ),
  {
    ssr: false,
    loading: () => (
      <div className="flex flex-1 min-h-[280px] items-center justify-center rounded-lg border border-dashed border-gray-200 bg-gray-50/80">
        <RefreshCw className="h-8 w-8 animate-spin text-primary/40" />
      </div>
    ),
  }
);

const CalendarMobileWithDnd = dynamic(
  () =>
    import("@/components/provider-portal/CalendarMobileWithDnd").then(
      (m) => m.CalendarMobileWithDnd
    ),
  {
    ssr: false,
    loading: () => (
      <div className="flex min-h-[40vh] items-center justify-center py-12">
        <RefreshCw className="h-7 w-7 animate-spin text-primary/40" />
      </div>
    ),
  }
);

const PrintScheduleDialog = dynamic(
  () =>
    import("@/components/provider-portal/PrintScheduleDialog").then(
      (m) => m.PrintScheduleDialog
    ),
  { ssr: false }
);

const SetDayOffDialog = dynamic(
  () =>
    import("@/components/provider-portal/SetDayOffDialog").then(
      (m) => m.SetDayOffDialog
    ),
  { ssr: false }
);

const EditWorkHoursDialog = dynamic(
  () =>
    import("@/components/provider-portal/EditWorkHoursDialog").then(
      (m) => m.EditWorkHoursDialog
    ),
  { ssr: false }
);

const CheckoutDialog = dynamic(
  () =>
    import("@/components/provider-portal/CheckoutDialog").then(
      (m) => m.CheckoutDialog
    ),
  { ssr: false }
);

const AppointmentStatusManager = dynamic(
  () =>
    import("@/components/provider-portal/AppointmentStatusManager").then(
      (m) => m.AppointmentStatusManager
    ),
  { ssr: false }
);

const RateCustomerModal = dynamic(
  () => import("@/components/reviews/rate-customer-modal"),
  { ssr: false }
);

/** Inline calendar display preferences for the mobile Filter sheet */
function MobileCalendarPreferencesSection() {
  const router = useRouter();
  const { t } = useTranslation();
  const {
    preferences,
    isLoaded,
    toggleHighContrastMode,
    toggleShowCanceledAppointments,
    toggleCompactMode,
    toggleShowIcons,
    updatePreference,
    reset,
  } = useCalendarPreferences();

  if (!isLoaded) return null;

  return (
    <div>
<h3 className="text-sm font-medium text-gray-700 mb-3">{t("web.provider.calendarPage.displayPreferences")}</h3>
      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Contrast className="w-4 h-4 text-muted-foreground flex-shrink-0" />
            <Label htmlFor="mobile-high-contrast" className="text-sm font-normal cursor-pointer truncate">
              {t("web.provider.calendarPage.highContrast")}
            </Label>
          </div>
          <Switch
            id="mobile-high-contrast"
            checked={preferences.highContrast}
            onCheckedChange={toggleHighContrastMode}
          />
        </div>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            {preferences.showCanceled ? (
              <Eye className="w-4 h-4 text-muted-foreground flex-shrink-0" />
            ) : (
              <EyeOff className="w-4 h-4 text-muted-foreground flex-shrink-0" />
            )}
            <Label htmlFor="mobile-show-canceled" className="text-sm font-normal cursor-pointer truncate">
              {t("web.provider.calendarPage.showCanceled")}
            </Label>
          </div>
          <Switch
            id="mobile-show-canceled"
            checked={preferences.showCanceled}
            onCheckedChange={toggleShowCanceledAppointments}
          />
        </div>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Grid3X3 className="w-4 h-4 text-muted-foreground flex-shrink-0" />
            <Label htmlFor="mobile-compact" className="text-sm font-normal cursor-pointer truncate">
              {t("web.provider.calendarPage.compactBlocks")}
            </Label>
          </div>
          <Switch
            id="mobile-compact"
            checked={preferences.compactMode}
            onCheckedChange={toggleCompactMode}
          />
        </div>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Tag className="w-4 h-4 text-muted-foreground flex-shrink-0" />
            <Label htmlFor="mobile-show-icons" className="text-sm font-normal cursor-pointer truncate">
              {t("web.provider.calendarPage.showIcons")}
            </Label>
          </div>
          <Switch
            id="mobile-show-icons"
            checked={preferences.showAppointmentIcons}
            onCheckedChange={toggleShowIcons}
          />
        </div>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <DollarSign className="w-4 h-4 text-muted-foreground flex-shrink-0" />
            <Label htmlFor="mobile-show-prices" className="text-sm font-normal cursor-pointer truncate">
              {t("web.provider.calendarPage.showPrices")}
            </Label>
          </div>
          <Switch
            id="mobile-show-prices"
            checked={preferences.showPrices}
            onCheckedChange={(checked) => updatePreference("showPrices", checked)}
          />
        </div>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Palette className="w-4 h-4 text-muted-foreground flex-shrink-0" />
<Label className="text-sm font-normal">{t("web.provider.calendarPage.colorBy")}</Label>
          </div>
          <Select
            value={preferences.colorBy}
            onValueChange={(value: "status" | "service" | "team_member") =>
              updatePreference("colorBy", value)
            }
          >
            <SelectTrigger className="w-24 h-8 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
<SelectItem value="status">{t("web.provider.common.statusLabel")}</SelectItem>
<SelectItem value="service">{t("web.provider.common.service")}</SelectItem>
<SelectItem value="team_member">{t("web.provider.calendarMobile.staff")}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Clock className="w-4 h-4 text-muted-foreground flex-shrink-0" />
            <Label htmlFor="mobile-scroll-now" className="text-sm font-normal cursor-pointer truncate">
              {t("web.provider.calendarPage.scrollToNowPref")}
            </Label>
          </div>
          <Switch
            id="mobile-scroll-now"
            checked={preferences.scrollToNow}
            onCheckedChange={(checked) => updatePreference("scrollToNow", checked)}
          />
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 mt-3">
        <Button
          variant="outline"
          size="sm"
          className="text-xs h-8"
          onClick={() => reset()}
        >
          {t("web.provider.calendarPage.resetToDefaults")}
        </Button>
        <Button
          variant="link"
          size="sm"
          className="text-xs text-muted-foreground p-0 h-auto"
          onClick={() => router.push("/provider/settings/calendar/display-preferences")}
        >
          {t("web.provider.calendarPage.moreDisplaySettings")}
        </Button>
      </div>
    </div>
  );
}

const parseTimeFromUnknown = (
  value: unknown,
  fallbackHour: number,
  fallbackMinute: number
): { hour: number; minute: number } => {
  if (typeof value !== "string") return { hour: fallbackHour, minute: fallbackMinute };
  const match = value.trim().match(/^(\d{1,2})(?::(\d{1,2}))?/);
  if (!match) return { hour: fallbackHour, minute: fallbackMinute };
  const hourRaw = Number(match[1]);
  const minuteRaw = Number(match[2] ?? "0");
  const hour = Number.isFinite(hourRaw) ? Math.max(0, Math.min(23, hourRaw)) : fallbackHour;
  const minute = Number.isFinite(minuteRaw) ? Math.max(0, Math.min(59, minuteRaw)) : fallbackMinute;
  return { hour, minute };
};

const isValidDateValue = (value: Date): boolean => !Number.isNaN(value.getTime());
const YMD_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const HYDRATION_FALLBACK_DATE = "2000-01-01";

const normalizeTimeForCalendar = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const match = value.trim().match(/^(\d{1,2}):(\d{1,2})/);
  if (!match) return null;
  const rawHour = Number(match[1]);
  const rawMinute = Number(match[2]);
  if (!Number.isFinite(rawHour) || !Number.isFinite(rawMinute)) return null;
  const hour = Math.max(0, Math.min(23, rawHour));
  const minute = Math.max(0, Math.min(59, rawMinute));
  return `${hour.toString().padStart(2, "0")}:${minute.toString().padStart(2, "0")}`;
};

const sanitizeAvailabilityBlocks = (blocks: AvailabilityBlockDisplay[]): AvailabilityBlockDisplay[] => {
  return blocks
    .map((block) => {
      const date = typeof block.date === "string" ? block.date.trim().slice(0, 10) : "";
      if (!YMD_PATTERN.test(date)) return null;
      const startTime = normalizeTimeForCalendar(block.start_time);
      const endTime = normalizeTimeForCalendar(block.end_time);
      if (!startTime || !endTime) return null;
      return {
        ...block,
        date,
        start_time: startTime,
        end_time: endTime,
      };
    })
    .filter((block): block is AvailabilityBlockDisplay => block !== null);
};

const CALENDAR_DAY_KEYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

const datesInRange = (dateFrom: string, dateTo: string): string[] => {
  const start = calendarDayFromYmd(dateFrom);
  const end = calendarDayFromYmd(dateTo);
  if (!isValidDateValue(start) || !isValidDateValue(end)) return [];

  const dates: string[] = [];
  for (let cursor = start; cursor <= end; cursor = addDays(cursor, 1)) {
    dates.push(format(cursor, "yyyy-MM-dd"));
  }
  return dates;
};

const weekStartsInRange = (dateFrom: string, dateTo: string): string[] => {
  const start = calendarDayFromYmd(dateFrom);
  const end = calendarDayFromYmd(dateTo);
  if (!isValidDateValue(start) || !isValidDateValue(end)) return [];

  const starts: string[] = [];
  for (
    let cursor = startOfWeek(start, { weekStartsOn: 1 });
    cursor <= end;
    cursor = addDays(cursor, 7)
  ) {
    starts.push(format(cursor, "yyyy-MM-dd"));
  }
  return starts;
};

const minutesFromTime = (time: string): number => {
  const [hourRaw, minuteRaw] = time.split(":");
  const hour = Number(hourRaw);
  const minute = Number(minuteRaw ?? "0");
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return 0;
  return hour * 60 + minute;
};

const applyEffectiveShiftHours = (
  members: TeamMember[],
  shifts: Shift[],
  dateFrom: string,
  dateTo: string,
  selectedStaffId: string,
): TeamMember[] => {
  const rangeDates = datesInRange(dateFrom, dateTo);
  if (rangeDates.length === 0) return members;

  const dateToDayKey = new Map(
    rangeDates.map((date) => [date, CALENDAR_DAY_KEYS[calendarDayFromYmd(date).getDay()]] as const),
  );
  const byStaffDay = new Map<string, { open: string; close: string }>();

  for (const shift of shifts) {
    if (!shift.date || shift.date < dateFrom || shift.date > dateTo) continue;
    if (selectedStaffId !== "all" && shift.team_member_id !== selectedStaffId) continue;

    const dayKey = dateToDayKey.get(shift.date);
    const open = normalizeTimeForCalendar(shift.start_time);
    const close = normalizeTimeForCalendar(shift.end_time);
    if (!dayKey || !open || !close) continue;

    const key = `${shift.team_member_id}::${dayKey}`;
    const existing = byStaffDay.get(key);
    if (!existing) {
      byStaffDay.set(key, { open, close });
      continue;
    }

    byStaffDay.set(key, {
      open: minutesFromTime(open) < minutesFromTime(existing.open) ? open : existing.open,
      close: minutesFromTime(close) > minutesFromTime(existing.close) ? close : existing.close,
    });
  }

  return members.map((member) => {
    const workingHours: NonNullable<TeamMember["working_hours"]> = { ...(member.working_hours ?? {}) };
    for (const [date, dayKey] of dateToDayKey) {
      const shiftHours = byStaffDay.get(`${member.id}::${dayKey}`);
      if (!shiftHours) continue;

      const existing = workingHours[dayKey];
      const existingRaw = existing as
        | (NonNullable<TeamMember["working_hours"]>[string] & {
            open_time?: string;
            close_time?: string;
            is_open?: boolean;
          })
        | undefined;
      const existingOpen = normalizeTimeForCalendar(existingRaw?.open ?? existingRaw?.open_time);
      const existingClose = normalizeTimeForCalendar(existingRaw?.close ?? existingRaw?.close_time);
      if (existingRaw && existingRaw.closed !== true && existingRaw.is_open !== false && existingOpen && existingClose) {
        workingHours[dayKey] = {
          open: minutesFromTime(shiftHours.open) < minutesFromTime(existingOpen) ? shiftHours.open : existingOpen,
          close: minutesFromTime(shiftHours.close) > minutesFromTime(existingClose) ? shiftHours.close : existingClose,
          closed: false,
        };
      } else {
        workingHours[dayKey] = { ...shiftHours, closed: false };
      }
    }

    return { ...member, working_hours: workingHours };
  });
};

type CheckoutSaleLine = {
  id: string;
  type: "service" | "product";
  name: string;
  quantity: number;
  unit_price: number;
  total: number;
  item_id?: string | null;
  product_variant_id?: string | null;
};

function rootBookingIdFromAppointment(apt: Appointment): string {
  const id = String(apt.booking_id ?? apt.id);
  return id.includes("-svc-") ? id.split("-svc-")[0]! : id;
}

/** Balance still owed. VAT, travel, and fees are already inside total_amount. */
function appointmentAmountDue(apt: Appointment): number {
  return computeBookingOutstandingDisplay({
    totalAmount: Number(apt.total_amount ?? apt.price ?? 0),
    totalPaid: Number(apt.total_paid ?? 0),
    totalRefunded: Number(apt.total_refunded ?? 0),
    walletAmount: Number(apt.wallet_amount ?? 0),
    giftCardAmount: Number(apt.gift_card_amount ?? 0),
    unpaidAdditionalCharges: 0,
    paymentStatus: apt.payment_status,
    pendingWalletGiftAmount: Number(
      (apt as { pending_wallet_gift_amount?: number }).pending_wallet_gift_amount ?? 0,
    ),
  });
}

/** Build POS sale lines from calendar appointment (multi-service + booking products). */
function buildSaleItemsFromAppointment(apt: Appointment, fallbacks: { service: string; product: string }): CheckoutSaleLine[] {
  const items: CheckoutSaleLine[] = [];
  const services = (apt as { services?: Array<Record<string, unknown>> }).services;
  if (Array.isArray(services) && services.length > 0) {
    services.forEach((s, idx) => {
      const name = String(s.offering_name ?? s.service_name ?? s.name ?? fallbacks.service);
      const unit = Number(s.price ?? 0);
      const oid = s.offering_id ?? s.service_id ?? s.id;
      items.push({
        id: String(oid ?? `svc-${idx}`),
        type: "service",
        name,
        quantity: 1,
        unit_price: unit,
        total: unit,
        item_id: typeof oid === "string" ? oid : oid != null ? String(oid) : null,
      });
    });
  }

  const products = (apt as { products?: Array<Record<string, unknown>> }).products;
  if (Array.isArray(products) && products.length > 0) {
    products.forEach((p, idx) => {
      const name = String(p.product_name ?? p.name ?? fallbacks.product);
      const qty = Math.max(1, Number(p.quantity ?? 1));
      const unit = Number(p.unit_price ?? 0);
      const lineTotal = Number(p.total_price ?? multiplyMoney(unit, qty));
      const pid = p.product_id ?? p.id;
      const pvid = (p as { product_variant_id?: string }).product_variant_id;
      items.push({
        id: String(pid ?? `prd-${idx}`),
        type: "product",
        name,
        quantity: qty,
        unit_price: unit,
        total: lineTotal,
        item_id: typeof pid === "string" ? pid : pid != null ? String(pid) : null,
        product_variant_id:
          typeof pvid === "string" && pvid.trim() ? pvid.trim() : null,
      });
    });
  }

  if (items.length === 0) {
    items.push({
      id: apt.service_id || apt.id,
      type: "service",
      name: apt.service_name || fallbacks.service,
      quantity: 1,
      unit_price: Number(apt.price ?? 0),
      total: Number(apt.price ?? 0),
      item_id: apt.service_id || null,
    });
  }

  return items;
}

export function CalendarClient({ initialCalendar }: { initialCalendar: CalendarInitialPayload }) {
  const router = useRouter();
  const { t } = useTranslation();
  const { dateView, setDateView, provider, isLoading: isLoadingProvider, salons, selectedLocationId } = useProviderPortal();
  const { preferences: calendarPreferences } = useCalendarPreferences();
  const businessTz = resolveTz(provider?.timezone);
  const calendarDateKey = useCallback((date: Date) => formatDateKeyInTimeZone(date, businessTz), [businessTz]);
  const [hasMounted, setHasMounted] = useState(false);
  const [appointments, setAppointments] = useState<Appointment[]>(() => initialCalendar?.appointments ?? []);
  const [teamMembers, setTeamMembers] = useState<TeamMember[]>(() => initialCalendar?.teamMembers ?? []);
  const serviceColumnStaff = React.useMemo(
    () => filterStaffForServiceColumns(teamMembers),
    [teamMembers],
  );
  const [services, setServices] = useState<ServiceItem[]>([]);
  const [timeBlocks, setTimeBlocks] = useState<TimeBlock[]>(() => initialCalendar?.timeBlocks ?? []);
  const [availabilityBlocks, setAvailabilityBlocks] = useState<AvailabilityBlockDisplay[]>(
    () => initialCalendar?.availabilityBlocks ?? [],
  );
  const [selectedDate, setSelectedDate] = useState<Date>(() => {
    // Initialise from URL ?date= param passed through SSR initialCalendar.dateFrom
    if (initialCalendar?.dateFrom) {
      try {
        const d = calendarDayFromYmd(initialCalendar.dateFrom);
        if (isValidDateValue(d)) return d;
      } catch { /* ignore */ }
    }
    return calendarDayFromYmd(HYDRATION_FALLBACK_DATE);
  });
  const selectedDateSafe = isValidDateValue(selectedDate) ? selectedDate : nowInTz(businessTz);
  const [locationOperatingHours, setLocationOperatingHours] = useState<Record<string, { open: string; close: string; closed: boolean }> | null>(null);

  // §Calendar-hours: delegate the visible-hour derivation to the shared
  // `deriveGridHourWindow` so the logic is unit-tested and identical across
  // web + mobile, including overnight shifts and staff-only weekend windows.
  const { startHour, endHour } = React.useMemo(() => {
    const toDateStr = (d: string) => (d && d.length >= 10 ? d.slice(0, 10) : d);
    const visibleDates: Date[] = [];
    if (dateView === "day") {
      visibleDates.push(new Date(selectedDateSafe));
    } else if (dateView === "3-days") {
      for (let i = 0; i < 3; i++) visibleDates.push(addDays(selectedDateSafe, i));
    } else {
      const weekStart = startOfWeek(selectedDateSafe, { weekStartsOn: 1 });
      for (let i = 0; i < 7; i++) visibleDates.push(addDays(weekStart, i));
    }

    const events: { date: string; startMin: number; endMin: number }[] = [];
    appointments.forEach((apt) => {
      const d = toDateStr(apt.scheduled_date || "");
      if (!d) return;
      const { hour, minute } = parseTimeFromUnknown(apt.scheduled_time, 9, 0);
      const startMin = hour * 60 + minute;
      const duration = apt.duration_minutes || 60;
      events.push({ date: d, startMin, endMin: startMin + duration });
    });
    timeBlocks.forEach((block) => {
      const d = typeof block.date === "string" && block.date.length >= 10
        ? block.date.slice(0, 10)
        : "";
      if (!d) return;
      const start = parseTimeFromUnknown(block.start_time, 0, 0);
      const end = parseTimeFromUnknown(block.end_time, start.hour, 0);
      events.push({
        date: d,
        startMin: start.hour * 60 + start.minute,
        endMin: end.hour * 60 + end.minute,
      });
    });

    const { startHour: sh, endHour: eh } = deriveGridHourWindow({
      visibleDates,
      locationOperatingHours: locationOperatingHours as WeeklyHours | null,
      staffWorkingHours: teamMembers.map((m) => m.working_hours as WeeklyHours | null | undefined),
      events,
      defaultStartHour: calendarPreferences.workdayStartHour,
      defaultEndHour: calendarPreferences.workdayEndHour,
      paddingHours: 1,
      timeZone: businessTz,
    });
    return { startHour: sh, endHour: eh };
  }, [locationOperatingHours, selectedDateSafe, dateView, appointments, timeBlocks, teamMembers, calendarPreferences.workdayStartHour, calendarPreferences.workdayEndHour, businessTz]);
  
  const _timeBlockSidebarState = useTimeBlockSidebar();
  
  // Waiting room state
  const [isWaitingRoomOpen, setIsWaitingRoomOpen] = useState(false);
  
  // Compute waiting appointments (for badge count and panel)
  const waitingAppointments = React.useMemo(() => {
    return appointments.filter(apt => {
      const status = mapStatus(apt);
      return status === AppointmentStatus.WAITING;
    });
  }, [appointments]);
  const [isLoading, setIsLoading] = useState(false);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [calendarError, setCalendarError] = useState<string | null>(() => initialCalendar?.error ?? null);
  useRoutePerformance("calendar", !isLoadingProvider && !isLoading && teamMembers.length > 0);
  const calendarViewportMd = useMediaQueryMatch(TW_MD_MIN_QUERY);
  const [selectedTeamMember, setSelectedTeamMember] = useState<string>("all");
  const [selectedTeamMemberIds, setSelectedTeamMemberIds] = useState<string[]>([]);
  const [calendarScopeOwn, setCalendarScopeOwn] = useState(false);
  const [selfStaffId, setSelfStaffId] = useState<string | null>(null);
  const loadDataTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const lastForegroundRefreshRef = useRef(0);
  const [_isDetailsModalOpen, setIsDetailsModalOpen] = useState(false);
  const [isFilterSheetOpen, setIsFilterSheetOpen] = useState(false);
  const [isPrintDialogOpen, setIsPrintDialogOpen] = useState(false);
  const [printDialogStaffId, setPrintDialogStaffId] = useState<string | null>(null);
  const [isCheckoutDialogOpen, setIsCheckoutDialogOpen] = useState(false);
  const [postCheckoutRateOpen, setPostCheckoutRateOpen] = useState(false);
  const [postCheckoutRateBookingId, setPostCheckoutRateBookingId] = useState<string | null>(null);
  const [postCheckoutRateClientName, setPostCheckoutRateClientName] = useState<string>("");
  const [isStatusManagerOpen, setIsStatusManagerOpen] = useState(false);
  const [selectedAppointment, setSelectedAppointment] = useState<Appointment | null>(null);
  const [isSetDayOffDialogOpen, setIsSetDayOffDialogOpen] = useState(false);
  const [isEditWorkHoursDialogOpen, setIsEditWorkHoursDialogOpen] = useState(false);
  const [selectedStaffForDialog, setSelectedStaffForDialog] = useState<TeamMember | null>(null);
  const [defaultTimeSlot, setDefaultTimeSlot] = useState<string>("");
  const [defaultTeamMemberId, setDefaultTeamMemberId] = useState<string>("");
  const [isDatePickerOpen, setIsDatePickerOpen] = useState(false);
  const [selectedAppointmentsForGroup, setSelectedAppointmentsForGroup] = useState<Appointment[]>([]);
  const touchStartX = useRef<number | null>(null);
  const touchEndX = useRef<number | null>(null);
  const openGroupBookingFlow = useCallback(() => {
    const now = new Date();
    const h = now.getHours();
    const m = Math.ceil(now.getMinutes() / 15) * 15;
    setDefaultTimeSlot(`${String(m >= 60 ? h + 1 : h).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`);
    if (selectedTeamMember !== "all") setDefaultTeamMemberId(selectedTeamMember);
    openGroupSheet();
  }, [selectedTeamMember]);

  useEffect(() => {
    let cancelled = false;
    void fetcher
      .get<{ data?: { calendar_scope?: string; staff_id?: string | null } }>("/api/provider/team-access")
      .then((res) => {
        if (cancelled) return;
        const scope = res.data?.calendar_scope;
        const staffId = res.data?.staff_id ?? null;
        if (scope === "own" && staffId) {
          setCalendarScopeOwn(true);
          setSelfStaffId(staffId);
          setSelectedTeamMember(staffId);
          setSelectedTeamMemberIds([staffId]);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  // Self-heal invalid date state so format()/date-fns calls never throw.
  useEffect(() => {
    if (!isValidDateValue(selectedDate)) {
      setSelectedDate(nowInTz(businessTz));
    }
  }, [selectedDate, businessTz]);

  // Swipe detection for mobile navigation
  const minSwipeDistance = 50;

  useEffect(() => {
    setHasMounted(true);
  }, []);

  useEffect(() => {
    if (!hasMounted || initialCalendar?.dateFrom) return;
    setSelectedDate(nowInTz(businessTz));
  }, [hasMounted, initialCalendar?.dateFrom, businessTz]);

  const _handleTouchStart = (e: React.TouchEvent) => {
    touchStartX.current = e.targetTouches[0].clientX;
  };

  const _handleTouchMove = (e: React.TouchEvent) => {
    touchEndX.current = e.targetTouches[0].clientX;
  };

  const _handleTouchEnd = () => {
    if (!touchStartX.current || !touchEndX.current) return;
    
    const distance = touchStartX.current - touchEndX.current;
    const isLeftSwipe = distance > minSwipeDistance;
    const isRightSwipe = distance < -minSwipeDistance;

    if (isLeftSwipe) {
      navigateDate(1);
    } else if (isRightSwipe) {
      navigateDate(-1);
    }

    touchStartX.current = null;
    touchEndX.current = null;
  };

  // Cache for calendar data (appointments + blocks)
  const calendarCacheRef = useRef<Map<string, { data: Appointment[]; timeBlocks: TimeBlock[]; availabilityBlocks: AvailabilityBlockDisplay[]; teamMembers?: TeamMember[]; timestamp: number }>>(new Map());
  const CALENDAR_CACHE_DURATION = 60 * 1000; // 60 seconds (increased from 10s for better perf)
  const pendingCalendarRequests = useRef<Map<string, Promise<any>>>(new Map());

  // Cache for team members (longer duration since they change less frequently)
  const teamMembersCacheRef = useRef<{ data: TeamMember[]; locationId: string | null; timestamp: number } | null>(null);
  const TEAM_MEMBERS_CACHE_DURATION = 5 * 60 * 1000; // 5 minutes
  const pendingTeamMembersRequest = useRef<Promise<TeamMember[]> | null>(null);

  useEffect(() => {
    if (initialCalendar.error) return;
    if (initialCalendar.teamMembers.length > 0) {
      teamMembersCacheRef.current = {
        data: initialCalendar.teamMembers,
        locationId: null,
        timestamp: Date.now(),
      };
    }
  }, [initialCalendar]);

  // Load services using same API as /provider/bookings (listServices)
  const servicesLoadedRef = useRef(false);
  const loadServices = useCallback(async () => {
    if (servicesLoadedRef.current || services.length > 0) return;
    try {
      servicesLoadedRef.current = true;
      const svcs = await providerApi.listServices();
      setServices(svcs || []);
    } catch (error) {
      console.error("Failed to load services:", error);
      servicesLoadedRef.current = false;
    }
  }, []);

  // Load services on mount (same API as appointments page)
  useEffect(() => {
    loadServices();
  }, [loadServices]);

  // Track previous location ID to prevent unnecessary updates
  const prevLocationIdRef = useRef<string | null>(null);
  const locationHoursCacheRef = useRef<Map<string, Record<string, any> | null>>(new Map());
  
  // Get stable reference to first salon ID
  const firstSalonId = salons.length > 0 ? salons[0]?.id : null;
  const currentLocationId = selectedLocationId || firstSalonId;

  // Load location operating hours
  useEffect(() => {
    prevLocationIdRef.current = currentLocationId || null;

    const loadLocationHours = async () => {
      if (!selectedLocationId) {
        const merged = mergeOperatingHours(
          salons
            .map((s) => ((s as any).operating_hours || (s as any).working_hours) as unknown)
            .filter(Boolean),
        );
        setLocationOperatingHours(merged as Record<string, { open: string; close: string; closed: boolean }> | null);
        return;
      }

      if (!currentLocationId) {
        setLocationOperatingHours(null);
        return;
      }

      // Always read fresh from salons array (invalidated on operating hours save)
      const location = salons.find(s => s.id === currentLocationId) as any;
      const rawHours = location?.operating_hours || location?.working_hours;
      const hours = rawHours && typeof rawHours === "object" && Object.keys(rawHours).length > 0
        ? rawHours
        : null;
      
      if (hours) {
        locationHoursCacheRef.current.set(currentLocationId, hours);
        setLocationOperatingHours(hours);
      } else {
        // If not in salons array, try fetching all locations and find the one we need
        try {
          const response = await fetcher.get<{ data: any[] }>(`/api/provider/locations`);
          const allLocations = response.data || [];
          const foundLocation = allLocations.find((loc: any) => loc.id === currentLocationId);
          
          const foundHours = foundLocation?.operating_hours || foundLocation?.working_hours;
          const validHours = foundHours && typeof foundHours === "object" && Object.keys(foundHours).length > 0
            ? foundHours
            : null;
          if (validHours) {
            locationHoursCacheRef.current.set(currentLocationId, validHours);
            setLocationOperatingHours(validHours);
          } else {
            // No operating hours found, set to null (will use default 24-hour view)
            locationHoursCacheRef.current.set(currentLocationId, null);
            setLocationOperatingHours(null);
          }
        } catch (error) {
          console.error("Failed to load location operating hours:", error);
          // On error, set to null (will use default 24-hour view without greying)
          locationHoursCacheRef.current.set(currentLocationId, null);
          setLocationOperatingHours(null);
        }
      }
    };
    
    loadLocationHours();
  }, [currentLocationId, salons]); // Re-run when salon payload arrives to avoid fallback refetches

  // Load team members with caching
  const loadTeamMembers = useCallback(async (locationId?: string): Promise<TeamMember[]> => {
    // Check cache first
    const cached = teamMembersCacheRef.current;
    if (cached && 
        Date.now() - cached.timestamp < TEAM_MEMBERS_CACHE_DURATION &&
        cached.locationId === (locationId || null)) {
      return cached.data;
    }

    // Check for pending request
    if (pendingTeamMembersRequest.current) {
      return pendingTeamMembersRequest.current;
    }

    // Fetch team members
    const requestPromise = (async () => {
      try {
        const locationMembers = await providerApi.listTeamMembers(locationId);
        
        // Update cache
        teamMembersCacheRef.current = {
          data: locationMembers,
          locationId: locationId || null,
          timestamp: Date.now(),
        };
        
        return locationMembers;
      } finally {
        pendingTeamMembersRequest.current = null;
      }
    })();

    pendingTeamMembersRequest.current = requestPromise;
    return requestPromise;
  }, []);

  // Define loadDataFresh first (used by loadData)
  const loadDataFresh = useCallback(async (dateFrom: string, dateTo: string, cacheKey: string, showLoading: boolean) => {
    const requestPromise = (async () => {
      try {
        if (showLoading) {
          setIsLoading(true);
        } else {
          setIsRefreshing(true);
        }
        setCalendarError(null);

        // Load appointments, team members, and time blocks in parallel
        // Use cached team members if available, otherwise fetch
        const locationId = selectedLocationId || undefined;
        const currentTeamMembers = teamMembers.length > 0 ? teamMembers : null;
        const membersPromise = currentTeamMembers 
          ? Promise.resolve(currentTeamMembers) 
          : loadTeamMembers(locationId);
        
        const { fromIso, toIso } = dateRangeBoundsUtc(dateFrom, dateTo, businessTz);

        const shiftWeeks = weekStartsInRange(dateFrom, dateTo);
        const shiftsPromise = Promise.all(shiftWeeks.map((weekStart) => providerApi.listShifts(weekStart)));

        const [
          apptsResponse,
          membersResult,
          blocks,
          availBlocks,
          staffUnavail,
          bookingHolds,
          shiftWeeksResult,
        ] = await Promise.all([
          providerApi.listAppointments(
            {
              date_from: dateFrom,
              date_to: dateTo,
              expand_for_calendar: true,
              ...(selectedTeamMember !== "all" && { team_member_id: selectedTeamMember }),
            },
            { page: 1, limit: 1000, fetchAll: true }
          ),
          membersPromise,
          providerApi.listTimeBlocks({
            date_from: dateFrom,
            date_to: dateTo,
            ...(selectedTeamMember !== "all" && { team_member_id: selectedTeamMember }),
            ...(selectedLocationId && { location_id: selectedLocationId }),
          }),
          providerApi.listAvailabilityBlocks({ from: fromIso, to: toIso }),
          providerApi.listStaffCalendarUnavailability({
            date_from: dateFrom,
            date_to: dateTo,
          }),
          providerApi.listProviderBookingHolds({
            date_from: dateFrom,
            date_to: dateTo,
          }),
          shiftsPromise,
        ]);

        const effectiveShifts = shiftWeeksResult.flat();
        const members = applyEffectiveShiftHours(
          membersResult,
          effectiveShifts,
          dateFrom,
          dateTo,
          selectedTeamMember,
        );

        // Filter availability blocks by current location when set (block applies to all locations or this location)
        const filteredAvailBlocks = selectedLocationId
          ? availBlocks.filter((b) => b.location_id == null || b.location_id === selectedLocationId)
          : availBlocks;
        const sanitizedAvailBlocks = sanitizeAvailabilityBlocks(filteredAvailBlocks);
        const filteredStaffUnavail =
          selectedTeamMember !== "all"
            ? staffUnavail.filter((b) => b.team_member_id === selectedTeamMember)
            : staffUnavail;
        // B8: filter active booking_holds the same way (team / location).
        const filteredBookingHolds = bookingHolds.filter((b) => {
          if (selectedTeamMember !== "all" && b.team_member_id && b.team_member_id !== selectedTeamMember) {
            return false;
          }
          if (selectedLocationId && b.location_id && b.location_id !== selectedLocationId) {
            return false;
          }
          return true;
        });
        const sanitizedBookingHolds = sanitizeAvailabilityBlocks(filteredBookingHolds);
        const mergedAvailOverlay = [
          ...filteredStaffUnavail,
          ...sanitizedAvailBlocks,
          ...sanitizedBookingHolds,
        ];

        const expandedBlocks = expandTimeBlocksForCalendarRange(blocks, dateFrom, dateTo);

        // Update cache (include blocks so cached restores don't leave them stale)
        calendarCacheRef.current.set(cacheKey, {
          data: apptsResponse.data,
          timeBlocks: expandedBlocks,
          availabilityBlocks: mergedAvailOverlay,
          teamMembers: members,
          timestamp: Date.now(),
        });

        setAppointments(apptsResponse.data);
        setTimeBlocks(expandedBlocks);
        setAvailabilityBlocks(mergedAvailOverlay);
        setTeamMembers((prevMembers) => {
          // Initialize selectedTeamMemberIds when members are loaded
          if (members.length > 0) {
            // If no members were selected before, select all
            if (prevMembers.length === 0) {
              setSelectedTeamMemberIds(members.map(m => m.id));
            } else {
              // Keep existing selections, but add any new members
              setSelectedTeamMemberIds((prevIds) => {
                const existingIds = new Set(prevIds);
                const newIds = members.map(m => m.id).filter(id => !existingIds.has(id));
                // If no previous selections, select all; otherwise add new ones
                return prevIds.length === 0 
                  ? members.map(m => m.id)
                  : newIds.length > 0 
                    ? [...prevIds, ...newIds]
                    : prevIds;
              });
            }
          }
          return members;
        });
      } catch (error: any) {
        console.error("Failed to load calendar data:", error);
        setCalendarError(error?.message || t("web.provider.calendarPage.loadFailed"));
      } finally {
        setIsLoading(false);
        setIsRefreshing(false);
        pendingCalendarRequests.current.delete(cacheKey);
      }
    })();

    pendingCalendarRequests.current.set(cacheKey, requestPromise);
    await requestPromise;
  }, [selectedTeamMember, teamMembers, selectedLocationId, loadTeamMembers, businessTz]);

  // Force refresh by clearing cache and loading fresh data
  const forceRefresh = useCallback(async () => {
    const safeSelectedDate = isValidDateValue(selectedDate) ? selectedDate : nowInTz(businessTz);
    if (!isValidDateValue(selectedDate)) {
      setSelectedDate(safeSelectedDate);
    }

    // Calculate date range based on view
    let dateFrom: string;
    let dateTo: string;
    
    if (dateView === "day") {
      dateFrom = calendarDateKey(safeSelectedDate);
      dateTo = dateFrom;
    } else if (dateView === "3-days") {
      dateFrom = calendarDateKey(safeSelectedDate);
      const endDate = addDays(safeSelectedDate, 2);
      dateTo = calendarDateKey(endDate);
    } else {
      // Week view
      const weekStart = startOfWeek(safeSelectedDate, { weekStartsOn: 1 });
      const weekEnd = endOfWeek(safeSelectedDate, { weekStartsOn: 1 });
      dateFrom = calendarDateKey(weekStart);
      dateTo = calendarDateKey(weekEnd);
    }

    // Create cache key (include location for location-specific caching)
    const locationKey = selectedLocationId || 'all';
    const cacheKey = `${dateFrom}-${dateTo}-${selectedTeamMember}-${locationKey}`;
    
    // Clear cache for this key to force fresh load
    calendarCacheRef.current.delete(cacheKey);
    
    // Force fresh load
    await loadDataFresh(dateFrom, dateTo, cacheKey, false);
  }, [selectedDate, businessTz, dateView, selectedTeamMember, selectedLocationId, loadDataFresh, calendarDateKey]);

  const loadData = useCallback(async (showLoading = false) => {
    // Clear any pending timeouts
    if (loadDataTimeoutRef.current) {
      clearTimeout(loadDataTimeoutRef.current);
      loadDataTimeoutRef.current = null;
    }

    const safeSelectedDate = isValidDateValue(selectedDate) ? selectedDate : nowInTz(businessTz);
    if (!isValidDateValue(selectedDate)) {
      setSelectedDate(safeSelectedDate);
    }

    // Calculate date range based on view
    let dateFrom: string;
    let dateTo: string;

    if (dateView === "day") {
      dateFrom = calendarDateKey(safeSelectedDate);
      dateTo = dateFrom;
    } else if (dateView === "3-days") {
      dateFrom = calendarDateKey(safeSelectedDate);
      const endDate = addDays(safeSelectedDate, 2);
      dateTo = calendarDateKey(endDate);
    } else {
      // Week view
      const weekStart = startOfWeek(safeSelectedDate, { weekStartsOn: 1 });
      const weekEnd = endOfWeek(safeSelectedDate, { weekStartsOn: 1 });
      dateFrom = calendarDateKey(weekStart);
      dateTo = calendarDateKey(weekEnd);
    }

    // Create cache key (include location for location-specific caching)
    const locationKey = selectedLocationId || "all";
    const cacheKey = `${dateFrom}-${dateTo}-${selectedTeamMember}-${locationKey}`;

    // Check cache first
    const cached = calendarCacheRef.current.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < CALENDAR_CACHE_DURATION) {
      setAppointments(cached.data);
      if (cached.timeBlocks) setTimeBlocks(cached.timeBlocks);
      if (cached.availabilityBlocks) setAvailabilityBlocks(cached.availabilityBlocks);
      if (cached.teamMembers) {
        setTeamMembers(cached.teamMembers);
      }
      // Load team members if needed (using cached version if available)
      if (!cached.teamMembers && teamMembers.length === 0) {
        loadTeamMembers(selectedLocationId || undefined)
          .then((members) => {
            setTeamMembers((prevMembers) => {
              // Initialize selectedTeamMemberIds when members are loaded
              if (members.length > 0 && prevMembers.length === 0) {
                setSelectedTeamMemberIds(members.map((m) => m.id));
              }
              return members;
            });
          })
          .catch(() => {
            // Ignore errors for background team member load
          });
      }
      setIsLoading(false);
      setIsRefreshing(false);

      // Refresh in background if cache is > 30 seconds old (increased from 5s)
      if (Date.now() - cached.timestamp > 30 * 1000) {
        loadDataFresh(dateFrom, dateTo, cacheKey, false).catch(() => {
          // Silently fail background refresh
        });
      }
      return;
    }

    // Check for pending request
    if (pendingCalendarRequests.current.has(cacheKey)) {
      try {
        await pendingCalendarRequests.current.get(cacheKey);
        return;
      } catch {
        // Continue with new request if previous failed
      }
    }

    await loadDataFresh(dateFrom, dateTo, cacheKey, showLoading);
  }, [selectedDate, businessTz, dateView, selectedTeamMember, teamMembers.length, selectedLocationId, loadDataFresh, loadTeamMembers, calendarDateKey]);

  // Optimistically update appointments when status/current_stage changes (instant block color change)
  const handleAppointmentUpdated = useCallback(
    (updatedAppointment: Appointment) => {
      const bookingId =
        updatedAppointment.booking_id ??
        (updatedAppointment.id?.includes("-svc-")
          ? updatedAppointment.id.split("-svc-")[0]
          : updatedAppointment.id);
      if (!bookingId) {
        void loadData(false);
        return;
      }

      setAppointments((prev) =>
        prev.map((apt) => {
          const belongsToBooking =
            apt.booking_id === bookingId ||
            apt.id === bookingId ||
            (typeof apt.id === "string" && apt.id.startsWith(bookingId + "-svc-"));
          if (!belongsToBooking) return apt;
          return {
            ...apt,
            status: updatedAppointment.status,
            current_stage: updatedAppointment.current_stage,
          };
        })
      );

      const safeSelectedDate = isValidDateValue(selectedDate) ? selectedDate : nowInTz(businessTz);
      let dateFrom: string;
      let dateTo: string;
      if (dateView === "day") {
        dateFrom = calendarDateKey(safeSelectedDate);
        dateTo = dateFrom;
      } else if (dateView === "3-days") {
        dateFrom = calendarDateKey(safeSelectedDate);
        dateTo = calendarDateKey(addDays(safeSelectedDate, 2));
      } else {
        const weekStart = startOfWeek(safeSelectedDate, { weekStartsOn: 1 });
        const weekEnd = endOfWeek(safeSelectedDate, { weekStartsOn: 1 });
        dateFrom = calendarDateKey(weekStart);
        dateTo = calendarDateKey(weekEnd);
      }
      const locationKey = selectedLocationId || "all";
      const cacheKey = `${dateFrom}-${dateTo}-${selectedTeamMember}-${locationKey}`;
      calendarCacheRef.current.delete(cacheKey);
      void loadData(false);
    },
    [selectedDate, businessTz, dateView, selectedTeamMember, selectedLocationId, loadData, calendarDateKey]
  );

  const supabaseClient = getSupabaseClient();

  const debouncedRealtimeRefreshRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const debouncedRealtimeRefresh = useCallback(() => {
    if (debouncedRealtimeRefreshRef.current) {
      clearTimeout(debouncedRealtimeRefreshRef.current);
    }
    debouncedRealtimeRefreshRef.current = setTimeout(() => {
      forceRefresh();
    }, 500);
  }, [forceRefresh]);

  // §Provider-launch (audit 2026-04): each call to `useSupabaseRealtime`
  // with a booking_* event subscribes to the SAME underlying `bookings`
  // channel (see subscribeToBookings). Registering four of them created
  // four duplicate channels that all fire the same handler, wasting
  // Realtime quota and causing 4x debounced refreshes per change. One
  // subscription is sufficient because the handler already refreshes the
  // whole calendar when any booking row changes.
  useSupabaseRealtime(supabaseClient, provider?.id, 'booking_updated', debouncedRealtimeRefresh);

  // Initial load - wait for provider data (skip blocking spinner when RSC hydrated cache)
  useEffect(() => {
    if (!isLoadingProvider && provider) {
      const hydrated = Boolean(initialCalendar.cacheKey && !initialCalendar.error);
      loadData(!hydrated);
    }
  }, [isLoadingProvider, provider, loadData, initialCalendar.cacheKey, initialCalendar.error]);

  // Invalidate team members cache when location changes
  useEffect(() => {
    // Clear team members cache when location changes
    teamMembersCacheRef.current = null;
    pendingTeamMembersRequest.current = null;
  }, [selectedLocationId]);

  // Reload data when date or view changes (filters are applied client-side)
  // Use debouncing to prevent excessive calls
  useEffect(() => {
    // Clear any pending timeout
    if (loadDataTimeoutRef.current) {
      clearTimeout(loadDataTimeoutRef.current);
    }

    loadDataTimeoutRef.current = setTimeout(() => {
      loadData(false);
    }, 0);

    return () => {
      if (loadDataTimeoutRef.current) {
        clearTimeout(loadDataTimeoutRef.current);
      }
    };
  }, [selectedDate, dateView, selectedTeamMember, loadData]);

  useEffect(() => {
    const maybeRefresh = () => {
      const nowTs = Date.now();
      if (nowTs - lastForegroundRefreshRef.current < 30000) return;
      lastForegroundRefreshRef.current = nowTs;
      loadData(false);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        maybeRefresh();
      }
    };

    const handleFocus = () => {
      maybeRefresh();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleFocus);

    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleFocus);
    };
  }, [loadData]);

  const navigateDate = (days: number) => {
    const baseDate = isValidDateValue(selectedDate) ? selectedDate : nowInTz(businessTz);
    const newDate = new Date(baseDate);
    if (dateView === "week") {
      newDate.setDate(newDate.getDate() + days * 7);
    } else if (dateView === "3-days") {
      newDate.setDate(newDate.getDate() + days * 3);
    } else {
      newDate.setDate(newDate.getDate() + days);
    }
    // Clear calendar cache so the next loadData call fetches fresh data
    calendarCacheRef.current.clear();
    setSelectedDate(newDate);
  };

  const goToToday = () => {
    calendarCacheRef.current.clear();
    setSelectedDate(nowInTz(businessTz));
  };

  const handleAppointmentClick = useCallback(async (appointment: Appointment) => {
    const raw = appointment as unknown as Record<string, unknown>;
    const isGroup =
      Boolean(raw.is_group_booking) ||
      (typeof appointment.id === "string" && appointment.id.startsWith("group:"));
    if (isGroup) {
      const groupId =
        typeof raw.group_booking_id === "string" && raw.group_booking_id.length > 0
          ? raw.group_booking_id
          : appointment.id.startsWith("group:")
            ? appointment.id.slice("group:".length)
            : appointment.booking_id?.startsWith("group:")
              ? appointment.booking_id.slice("group:".length)
              : appointment.id;
      openGroupViewMode(groupId);
      return;
    }

    const bookingId = appointment.booking_id
      ? appointment.booking_id
      : appointment.id.includes("-svc-")
        ? appointment.id.split("-svc-")[0]
        : appointment.id;
    try {
      const full = await providerApi.getAppointment(bookingId);
      openViewMode(full);
    } catch {
      openViewMode(appointment);
    }
  }, []);

  const handleTimeSlotClick = (date: Date, time: string, teamMemberId: string) => {
    const currentLocation = selectedLocationId 
      ? salons.find(s => s.id === selectedLocationId)
      : salons[0];
    openCreateMode({
      staffId: teamMemberId,
      staffName: teamMembers.find(m => m.id === teamMemberId)?.name,
      date: calendarDateKey(date),
      startTime: time,
      locationId: currentLocation?.id,
      locationName: currentLocation?.name,
    });
  };

  // Staff dropdown menu handlers
  const handleViewWeekSchedule = (staffMember: TeamMember) => {
    // Filter calendar to show only this staff member and switch to week view
    setSelectedTeamMember(staffMember.id);
    setSelectedTeamMemberIds([staffMember.id]);
    setDateView("week");
    // Optionally scroll to current week
    goToToday();
  };

  const handlePrintDaySchedule = (staffMember: TeamMember) => {
    // Open print dialog filtered to this staff member
    setPrintDialogStaffId(staffMember.id);
    setIsPrintDialogOpen(true);
  };

  const handleEditWorkHours = (staffMember: TeamMember) => {
    setSelectedStaffForDialog(staffMember);
    setIsEditWorkHoursDialogOpen(true);
  };

  const handleSetDayOff = (staffMember: TeamMember) => {
    setSelectedStaffForDialog(staffMember);
    setIsSetDayOffDialogOpen(true);
  };

  const handleCreateAppointment = () => {
    const currentLocation = selectedLocationId 
      ? salons.find(s => s.id === selectedLocationId)
      : salons[0];
    const staffId = selectedTeamMember !== "all" 
      ? selectedTeamMember 
      : filteredTeamMembers[0]?.id || "";
    const staffMember = teamMembers.find(m => m.id === staffId);
    
    if (!staffId && filteredTeamMembers.length === 0) {
      console.warn("No staff members available to create appointment");
      return;
    }
    
    if (!currentLocation?.id) {
      console.warn("No location available to create appointment");
      return;
    }
    
    // Use the currently-viewed calendar date (falls back to today if invalid)
    const targetDate = isValidDateValue(selectedDate) ? selectedDate : nowInTz(businessTz);
    openCreateMode({
      staffId,
      staffName: staffMember?.name,
      date: calendarDateKey(targetDate),
      startTime: "",
      locationId: currentLocation.id,
      locationName: currentLocation.name,
    });
  };

  const handleCreateAppointmentRef = useRef(handleCreateAppointment);
  handleCreateAppointmentRef.current = handleCreateAppointment;

  useEffect(() => {
    const handler = () => handleCreateAppointmentRef.current();
    window.addEventListener("openAppointmentDialog", handler);
    return () => window.removeEventListener("openAppointmentDialog", handler);
  }, []);

  // Read URL search params for prefill from waitlist / client profile / external navigation
  const searchParams = useSearchParams();
  const prefillHandledRef = useRef(false);
  useEffect(() => {
    if (prefillHandledRef.current) return;
    const shouldOpenNew = searchParams.get("new") === "1";
    const customerId = searchParams.get("customerId");
    if (!shouldOpenNew && !customerId) return;
    if (salons.length === 0 || teamMembers.length === 0) return;
    prefillHandledRef.current = true;

    const currentLocation = selectedLocationId
      ? salons.find(s => s.id === selectedLocationId)
      : salons[0];
    const prefillStaffId = searchParams.get("staff_id") || "";
    const staffId = prefillStaffId || (filteredTeamMembers[0]?.id ?? "");
    const staffMember = teamMembers.find(m => m.id === staffId);
    const prefillDate = searchParams.get("date") || calendarDateKey(nowInTz(businessTz));
    const prefillTime = searchParams.get("time") || "";

    const appointmentKind = searchParams.get("walk_in") === "true"
      ? "walk_in" as const
      : undefined;

    openCreateMode({
      staffId,
      staffName: staffMember?.name,
      date: prefillDate,
      startTime: prefillTime,
      locationId: currentLocation?.id,
      locationName: currentLocation?.name,
      appointmentKind,
      prefillClientName: searchParams.get("client_name") || undefined,
      prefillClientEmail: searchParams.get("client_email") || undefined,
      prefillClientPhone: searchParams.get("client_phone") || undefined,
      prefillCustomerId: customerId || undefined,
      prefillServiceId: searchParams.get("service_id") || undefined,
      prefillWaitlistEntryId: searchParams.get("waitlist_entry_id") || undefined,
    });

    // Clean up the URL params so a page refresh doesn't re-trigger
    const url = new URL(window.location.href);
    url.searchParams.delete("new");
    url.searchParams.delete("customerId");
    url.searchParams.delete("client_name");
    url.searchParams.delete("client_email");
    url.searchParams.delete("client_phone");
    url.searchParams.delete("service_id");
    url.searchParams.delete("staff_id");
    url.searchParams.delete("time");
    url.searchParams.delete("walk_in");
    url.searchParams.delete("waitlist_entry_id");
    window.history.replaceState({}, "", url.pathname + (url.search || ""));
  }, [searchParams, salons, teamMembers, selectedLocationId, businessTz]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keyboard shortcuts for front-desk rapid booking
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      const isInputFocused = target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable;
      if (isInputFocused) return;

      if ((e.ctrlKey || e.metaKey) && e.key === "n") {
        e.preventDefault();
        handleCreateAppointmentRef.current();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, []);

  const _handleEditAppointment = () => {
    if (selectedAppointment) {
      setIsDetailsModalOpen(false);
      openViewMode(selectedAppointment);
    }
  };

  const _handleDeleteAppointment = async () => {
    if (!selectedAppointment) return;
    
    if (confirm(t("web.provider.calendarPage.deleteConfirm", { ref: selectedAppointment.ref_number }))) {
      try {
        await providerApi.deleteAppointment(selectedAppointment.id);
        setIsDetailsModalOpen(false);
        setSelectedAppointment(null);
        loadData();
      } catch (error) {
        console.error("Failed to delete appointment:", error);
        alert(t("web.provider.calendarPage.deleteFailed"));
      }
    }
  };

  const _handleStatusChange = async (newStatus: Appointment["status"]) => {
    if (!selectedAppointment) return;
    
    try {
      await providerApi.updateAppointment(selectedAppointment.id, {
        status: newStatus,
        ...((selectedAppointment as any).version !== undefined && { version: (selectedAppointment as any).version }),
      });
      setIsDetailsModalOpen(false);
      setSelectedAppointment(null);
      loadData();
    } catch (error) {
      console.error("Failed to update appointment status:", error);
      alert(t("web.provider.calendarPage.statusUpdateFailed"));
    }
  };

  const _handleAppointmentSuccess = () => {
    // Force a refresh by calling loadData
    // Use a small delay to ensure the database has been updated
    setTimeout(() => {
      loadData();
    }, 500);
  };

  // Handle checkout flow
  const _handleCheckout = () => {
    if (selectedAppointment) {
      setIsDetailsModalOpen(false);
      setIsCheckoutDialogOpen(true);
    }
  };

  // Handle checkout from appointment creation
  const _handleAppointmentCheckout = (appointment: Appointment) => {
    setSelectedAppointment(appointment);
    setIsCheckoutDialogOpen(true);
  };

  // Handle checkout completion
  const handleCheckoutComplete = async (
    paymentMethod: string,
    tipAmount: number,
    discountAmount: number,
    notes: string,
    options?: {
      sendReceipt?: boolean;
      paycloudSettled?: boolean;
      yocoSettled?: boolean;
      gift_card_code?: string;
      gift_card_amount?: number;
      payments?: Array<{ method: string; amount: number }>;
      secondary_payment_method?: "cash" | "card";
    },
  ) => {
    if (!selectedAppointment) {
      throw new Error(t("web.provider.calendarPage.noAppointmentSelected"));
    }

    const apt = selectedAppointment;
    const bookingIdForRating = rootBookingIdFromAppointment(apt);
    const clientIdForRating = apt.client_id?.trim() || "";
    const clientNameForRating = apt.client_name?.trim() || t("web.provider.calendarPage.clientFallback");

    try {
      // Record payment before completing: complete-service rejects an outstanding balance.
      const skipSaleRecord =
        options?.paycloudSettled === true ||
        options?.yocoSettled === true ||
        (paymentMethod === "card" &&
          (apt.payment_status === "paid" || options?.paycloudSettled || options?.yocoSettled));

      if (!skipSaleRecord) {
        try {
          const collectedMethod =
            paymentMethod === "split"
              ? options?.secondary_payment_method || "cash"
              : paymentMethod === "mobile"
                ? "other"
                : paymentMethod;

          if (
            bookingIdForRating &&
            apt.payment_status !== "paid" &&
            !options?.paycloudSettled &&
            !options?.yocoSettled
          ) {
            const { fetcher } = await import("@/lib/http/fetcher");
            await fetcher.post(`/api/provider/bookings/${bookingIdForRating}/mark-paid`, {
              payment_method: collectedMethod,
              checkout_tip: tipAmount,
              checkout_discount: discountAmount,
              gift_card_code: options?.gift_card_code,
              gift_card_amount: options?.gift_card_amount,
            });
          }
        } catch (error) {
          console.error("Failed to record booking payment:", error);
          throw new Error(t("web.provider.calendarPage.saleRecordFailed"));
        }
      } else if (options?.sendReceipt && bookingIdForRating && !options?.paycloudSettled) {
        // PayCloud settle emails via handlePaycloudPostSettle when receipt_auto_send is on.
        // Skip after card-machine checkout to avoid duplicate customer emails.
        try {
          await providerApi.sendReceiptEmail(
            bookingIdForRating,
            apt.client_email || undefined,
          );
        } catch (receiptError) {
          console.error("Failed to send checkout receipt:", receiptError);
        }
      }

      await providerApi.completeService(apt.id);
      if (notes && notes !== apt.notes) {
        await providerApi.updateAppointment(apt.id, { notes }).catch(() => {});
      }

      setIsCheckoutDialogOpen(false);
      setSelectedAppointment(null);
      loadData();

      if (clientIdForRating && bookingIdForRating) {
        setPostCheckoutRateBookingId(bookingIdForRating);
        setPostCheckoutRateClientName(clientNameForRating);
        setPostCheckoutRateOpen(true);
      }
    } catch (error) {
      console.error("Checkout failed:", error);
      throw error;
    }
  };

  const handleStatusManagerUpdate = async (
    appointmentId: string,
    newStatus: string,
    _reason?: string,
    _notes?: string
  ) => {
    try {
      if (newStatus === "completed" || newStatus === "in_progress" || newStatus === "started") {
        if (newStatus === "completed") {
          await providerApi.completeService(appointmentId);
        } else {
          await providerApi.startService(appointmentId);
        }
      } else {
        const apt = appointments.find((a) => a.id === appointmentId || (a as any).booking_id === appointmentId);
        await providerApi.updateAppointment(appointmentId, {
          status: newStatus as Appointment["status"],
          ...(apt && (apt as any).version !== undefined && { version: (apt as any).version }),
        });
      }
      setIsStatusManagerOpen(false);
      setSelectedAppointment(null);
      loadData();
    } catch (error) {
      console.error("Failed to update status:", error);
      throw error;
    }
  };

  // Handle drag-and-drop reschedule
  const handleReschedule = async (
    appointmentId: string,
    newDate: string,
    newTime: string,
    newStaffId: string
  ) => {
    try {
      const apt = appointments.find((a) => a.id === appointmentId || a.booking_id === appointmentId);
      const patch: Partial<Appointment> = {
        scheduled_date: newDate,
        scheduled_time: newTime,
        team_member_id: newStaffId,
        notify_customer: calendarPreferences.notifyCustomerOnDrag !== false,
      };
      if (apt?.version !== undefined) {
        patch.version = apt.version;
      }
      await providerApi.updateAppointment(appointmentId, patch);
      loadData();
    } catch (error) {
      const status = (error as { status?: number })?.status;
      if (status === 409) {
        toast.error(t("web.provider.calendarPage.bookingChangedReload"));
      } else {
        toast.error(t("web.provider.rescheduleDialog.failed"));
      }
      console.error("Failed to reschedule appointment:", error);
      throw error;
    }
  };

  // Filter team members based on selection
  // If selectedTeamMemberIds is empty but teamMembers exist, show all members
  const filteredTeamMembers =
    calendarScopeOwn && selfStaffId
      ? teamMembers.filter((m) => m.id === selfStaffId)
      : selectedTeamMember === "all"
        ? (selectedTeamMemberIds.length > 0
            ? serviceColumnStaff.filter((m) => selectedTeamMemberIds.includes(m.id))
            : serviceColumnStaff)
        : serviceColumnStaff.filter((m) => m.id === selectedTeamMember);

  // Toggle team member in filter (always resets to "all" API mode so
  // checkbox filtering stays client-side and doesn't conflict with
  // the single-staff API filter used by "View Week Schedule")
  const toggleTeamMemberFilter = (memberId: string) => {
    if (selectedTeamMember !== "all") {
      setSelectedTeamMember("all");
    }
    setSelectedTeamMemberIds(prev => 
      prev.includes(memberId) 
        ? prev.filter(id => id !== memberId)
        : [...prev, memberId]
    );
  };

  // Select all team members
  const selectAllTeamMembers = () => {
    setSelectedTeamMember("all");
    setSelectedTeamMemberIds(serviceColumnStaff.map(m => m.id));
  };

  // Deselect all team members (clear the filter)
  const deselectAllTeamMembers = () => {
    setSelectedTeamMember("all");
    setSelectedTeamMemberIds([]);
  };

  // Clear single staff filter (when viewing one staff member's schedule)
  const clearStaffFilter = () => {
    setSelectedTeamMember("all");
    setSelectedTeamMemberIds(serviceColumnStaff.map(m => m.id));
  };

  // Ensure selectedTeamMemberIds is initialized when team members are loaded
  useEffect(() => {
    if (serviceColumnStaff.length > 0 && selectedTeamMemberIds.length === 0) {
      setSelectedTeamMemberIds(serviceColumnStaff.map(m => m.id));
    }
  }, [serviceColumnStaff, selectedTeamMemberIds.length]);

  // Team member checkbox filtering is client-side only; do not refetch calendar data here.

  // Show loading only on initial load (before we have any data).
  // Once team members are loaded, keep the calendar mounted to preserve local state
  // (e.g. layout mode, selected staff) and show a subtle refresh indicator instead.
  if (isLoadingProvider || (isLoading && teamMembers.length === 0 && !calendarError)) {
    return (
      <LoadingTimeout
        loadingMessage={isLoadingProvider ? t("web.provider.calendarPage.loadingProvider") : t("web.provider.calendarPage.loadingCalendar")}
        timeoutMs={PROVIDER_BOOTSTRAP_TIMEOUT_MS}
      />
    );
  }

  if (calendarError && teamMembers.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[60vh] gap-4 px-4">
        <div className="rounded-full bg-red-50 p-4">
          <X className="h-8 w-8 text-red-500" />
        </div>
<h2 className="text-lg font-semibold text-gray-900">{t("web.provider.calendarPage.failedToLoadCalendar")}</h2>
        <p className="text-sm text-gray-500 text-center max-w-sm">{calendarError}</p>
        <Button onClick={() => loadData(true)} className="min-h-[44px]">
          {t("web.provider.common.tryAgain")}
        </Button>
      </div>
    );
  }

  return (
    <div className="bg-gray-50 sm:mx-0 sm:mt-0 max-w-full flex flex-col md:h-full md:overflow-x-hidden">
      {/*
        §Provider-launch (audit 2026-04): if a background refresh fails
        while the calendar is already populated, previously `calendarError`
        was set but never surfaced (the blocking error UI only fires when
        teamMembers is empty). We now show a dismissible inline banner so
        the provider knows the grid may be stale and can retry without
        losing their place.
      */}
      {calendarError && teamMembers.length > 0 && (
        <div
          role="alert"
          className="mx-3 mt-3 flex flex-col gap-2 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900 sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="flex-1">
<span className="font-medium">{t("web.provider.calendarPage.refreshFailed")}</span>{" "}
            <span className="text-amber-800">{calendarError}</span>
          </div>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" onClick={() => loadData(true)}>
              {t("web.provider.common.retry")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setCalendarError(null)}>
              {t("web.provider.common.dismiss")}
            </Button>
          </div>
        </div>
      )}
      {calendarViewportMd === null && (
        <div
          className="flex flex-1 min-h-[50vh] md:min-h-[min(100vh,720px)] w-full items-center justify-center"
          aria-busy="true"
aria-label={t("web.provider.calendarPage.loadingLayout")}
        >
          <RefreshCw className="h-9 w-9 animate-spin text-primary/40" />
        </div>
      )}
      {calendarViewportMd === true && (
      <div className="flex flex-col w-full max-w-full overflow-hidden flex-1 min-h-0 relative">
        {/*
          §Provider-launch (audit 2026-04): the "Refreshing..." affordance
          lived only inside the mobile layout, so desktop providers saw no
          feedback during background revalidations. Mirror it here in the
          top-right overlay so both surfaces communicate the stale state.
        */}
        {isRefreshing && (
          <div className="absolute top-3 end-3 z-40 bg-white/95 backdrop-blur-sm rounded-lg shadow-lg px-3 py-1.5 flex items-center gap-2 border border-gray-200 pointer-events-none">
            <RefreshCw className="w-3.5 h-3.5 text-primary animate-spin" />
<span className="text-xs text-gray-600">{t("web.provider.calendarPage.refreshingEllipsis")}</span>
          </div>
        )}
        {/* Desktop Header - Mangomint Style */}
        <div className="bg-gradient-to-r from-gray-900 to-gray-800 sticky top-0 z-20 px-3 lg:px-6 py-3 overflow-x-auto shadow-sm">
          <div className="flex items-center justify-between gap-2 lg:gap-4 min-w-max">
            {/* Left: Today + Navigation + Date */}
            <div className="flex items-center gap-1 lg:gap-2 flex-shrink-0">
              <Button 
                variant="ghost" 
                size="sm"
                onClick={goToToday}
                className="font-semibold text-white hover:bg-white/10 h-9 px-2 lg:px-3 text-xs lg:text-sm"
              >
                {t("web.provider.dashboard.widgets.today")}
              </Button>
              
              <div className="flex items-center bg-white/10 rounded-lg">
                <Button 
                  variant="ghost" 
                  size="icon" 
                  onClick={() => navigateDate(-1)}
                  className="h-8 w-8 lg:h-9 lg:w-9 text-white hover:bg-white/10 rounded-l-lg rounded-r-none"
                >
                  <ChevronLeft className="w-4 h-4 lg:w-5 lg:h-5" />
                </Button>
                <Button 
                  variant="ghost" 
                  size="icon" 
                  onClick={() => navigateDate(1)}
                  className="h-8 w-8 lg:h-9 lg:w-9 text-white hover:bg-white/10 rounded-r-lg rounded-l-none"
                >
                  <ChevronRight className="w-4 h-4 lg:w-5 lg:h-5" />
                </Button>
              </div>

              <Popover open={isDatePickerOpen} onOpenChange={setIsDatePickerOpen}>
                <PopoverTrigger asChild>
                  <Button
                    variant="ghost"
                    className="font-semibold text-white text-sm lg:text-base hover:bg-white/10 h-9 px-2 lg:px-3 whitespace-nowrap"
                  >
                    {dateView === "week" 
                      ? `${format(startOfWeek(selectedDateSafe, { weekStartsOn: 1 }), "MMM d")} - ${format(endOfWeek(selectedDateSafe, { weekStartsOn: 1 }), "d, yyyy")}`
                      : format(selectedDateSafe, "EEE, MMM d, yyyy")}
                  </Button>
                </PopoverTrigger>
                <PopoverContent className="w-auto p-0" align="start">
                  <Calendar
                    mode="single"
                    selected={selectedDateSafe}
                    onSelect={(date) => {
                      if (date) {
                        calendarCacheRef.current.clear();
                        setSelectedDate(date);
                        setIsDatePickerOpen(false);
                      }
                    }}
                    initialFocus
                  />
                </PopoverContent>
              </Popover>
            </div>

            {/* Center: Filters */}
            {!calendarScopeOwn ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="sm"
                  className="gap-1 lg:gap-2 text-white hover:bg-white/10 h-9 px-2 lg:px-4 flex-shrink-0"
                  title={t("web.provider.calendarPage.filterByTeam")}
                  aria-label={t("web.provider.calendarPage.filterByTeam")}
                  aria-haspopup="true"
                >
                  <SlidersHorizontal className="w-4 h-4" />
<span className="hidden lg:inline">{t("web.provider.calendarPage.filters")}</span>
                  {(selectedTeamMember !== "all" || selectedTeamMemberIds.length < teamMembers.length) && (
                    <Badge className="text-[10px] h-4 px-1.5 bg-primary text-white ms-1">
                      {selectedTeamMember !== "all" ? "1" : selectedTeamMemberIds.length}
                    </Badge>
                  )}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="center" className="w-64">
                {selectedTeamMember !== "all" && (
                  <>
                    <div className="px-2 py-2 bg-blue-50 border-b border-blue-100">
                      <div className="text-xs font-medium text-blue-900 mb-1">
{t("web.provider.calendarMobile.viewing", { name: teamMembers.find(m => m.id === selectedTeamMember)?.name })}
                      </div>
                      <Button 
                        variant="ghost" 
                        size="sm" 
                        className="text-xs h-7 text-blue-700 hover:text-blue-900 hover:bg-blue-100 w-full justify-start"
                        onClick={clearStaffFilter}
                      >
                        {t("web.provider.calendarPage.showAllStaff")}
                      </Button>
                    </div>
                    <Separator />
                  </>
                )}
                <div className="px-2 py-1.5 text-xs font-medium text-gray-500 uppercase">
                  {t("web.provider.calendarPage.teamMembers")}
                </div>
                <div className="flex gap-2 px-2 pb-2">
                  <Button variant="ghost" size="sm" className="text-xs h-7" onClick={selectAllTeamMembers}>
                    {t("web.provider.calendarPage.selectAll")}
                  </Button>
                  <Button variant="ghost" size="sm" className="text-xs h-7" onClick={deselectAllTeamMembers}>
                    {t("web.provider.common.reset")}
                  </Button>
                </div>
                <Separator />
                {serviceColumnStaff.map((member) => (
                  <DropdownMenuCheckboxItem
                    key={member.id}
                    checked={selectedTeamMemberIds.includes(member.id)}
                    onCheckedChange={() => toggleTeamMemberFilter(member.id)}
                  >
                    <div className="flex items-center gap-2">
                      <Avatar className="w-6 h-6">
                        <AvatarImage src={member.avatar_url} />
                        <AvatarFallback className="text-xs bg-gradient-to-br from-primary to-[#FF6B35] text-white">
                          {member.name.charAt(0)}
                        </AvatarFallback>
                      </Avatar>
                      <span>{member.name}</span>
                    </div>
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            ) : null}

            {/* Right: View Toggle + Actions */}
            <div className="flex items-center gap-1 lg:gap-3 flex-shrink-0">
              {/* Day/Week Toggle - Prominent like Mangomint */}
              <div className="flex items-center bg-white/10 rounded-lg p-0.5">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setDateView("day")}
                  className={cn(
                    "h-8 px-2 lg:px-4 text-xs lg:text-sm font-semibold rounded-md transition-all",
                    dateView === "day" 
                      ? "bg-white text-[#1a1f3c] hover:bg-white shadow-sm" 
                      : "text-white/70 hover:bg-white/10 hover:text-white"
                  )}
                >
                  {t("web.provider.calendarPage.day")}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => setDateView("week")}
                  className={cn(
                    "h-8 px-2 lg:px-4 text-xs lg:text-sm font-semibold rounded-md transition-all",
                    dateView === "week" 
                      ? "bg-white text-[#1a1f3c] hover:bg-white shadow-sm" 
                      : "text-white/70 hover:bg-white/10 hover:text-white"
                  )}
                >
                  {t("web.provider.calendarPage.week")}
                </Button>
              </div>

              {/* Status Legend (Mangomint-style) */}
              <MangomintStatusLegend
                variant="popover"
                showKinds={false}
                showBlocks={false}
                showAvailabilityOverlays
                compact
                className="text-white hover:bg-white/10"
              />

              {/* Preferences Panel */}
              <PreferencesPanel
                variant="icon"
                className="text-white hover:bg-white/10"
                align="end"
              />

              {/* Settings Menu */}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon" className="h-8 w-8 lg:h-9 lg:w-9 text-white hover:bg-white/10">
                    <Settings className="w-4 h-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-48">
                  <DropdownMenuItem onClick={() => router.push("/provider/settings/calendar/display-preferences")}>
                    {t("web.provider.settings.pages.calendar/display-preferences.displayPreferences")}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => router.push("/provider/settings/calendar/colors-icons")}>
                    {t("web.provider.settings.pages.calendar/colors-icons.colorsIcons")}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => router.push("/provider/settings/calendar/links")}>
                    {t("web.provider.settings.pages.calendar/links.calendarLinks")}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => router.push("/provider/settings/calendar-integration")}>
                    {t("web.provider.settings.pages.calendar-integration.calendarIntegration")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>

              {/* Print Schedule - visible on md+ screens, mobile uses Filter Sheet */}
              <Button
                variant="ghost"
                size="icon"
                onClick={() => setIsPrintDialogOpen(true)}
                className="h-8 w-8 lg:h-9 lg:w-9 text-white hover:bg-white/10 hidden md:flex"
                title={t("web.provider.printSchedule.title")}
                aria-label={t("web.provider.calendarPage.printScheduleAria")}
              >
                <Printer className="w-4 h-4" />
              </Button>

              {/* Group Booking - visible on md+ screens, mobile uses Filter Sheet */}
              <Button
                variant="ghost"
                size="icon"
                onClick={openGroupBookingFlow}
                className="h-8 w-8 lg:h-9 lg:w-9 text-white hover:bg-white/10 hidden md:flex"
                title={t("web.provider.calendarPage.groupBooking")}
                aria-label={t("web.provider.calendarPage.createGroupBookingAria")}
              >
                <Users className="w-4 h-4" />
              </Button>

              {/* New appointment dropdown - Add (schedule any time) + Walk-in (quick add now) */}
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon"
                    className="h-8 w-8 lg:h-9 lg:w-9 text-white hover:bg-primary/20 hover:text-white border border-white/20 hidden md:flex"
                    title={t("web.provider.calendarPage.newAppointment")}
                    aria-label={t("web.provider.calendarPage.newAppointment")}
                  >
                    <Plus className="w-4 h-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-52">
                  <DropdownMenuItem
                    onClick={handleCreateAppointment}
                    className="gap-2 cursor-pointer"
                  >
                    <Plus className="w-4 h-4" />
                    {t("web.provider.calendarMobile.addAppointment")}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => {
                      const bizNow = nowInTz(businessTz);
                      const minutes = bizNow.getMinutes();
                      const snappedMinutes = Math.ceil(minutes / 15) * 15;
                      bizNow.setMinutes(snappedMinutes, 0, 0);
                      const timeString = `${bizNow.getHours().toString().padStart(2, "0")}:${bizNow.getMinutes().toString().padStart(2, "0")}`;
                      const staffId = selectedTeamMember !== "all"
                        ? selectedTeamMember
                        : filteredTeamMembers[0]?.id || "";
                      const staffMember = teamMembers.find(m => m.id === staffId);
                      const currentLocation = selectedLocationId
                        ? salons.find(s => s.id === selectedLocationId)
                        : salons[0];
                      openCreateMode({
                        staffId,
                        staffName: staffMember?.name,
                        date: calendarDateKey(bizNow),
                        startTime: timeString,
                        locationId: currentLocation?.id,
                        locationName: currentLocation?.name,
                        appointmentKind: "walk_in",
                      });
                    }}
                    className="gap-2 cursor-pointer"
                  >
                    <PersonStanding className="w-4 h-4 text-amber-600" />
                    {t("web.provider.appointmentReview.kindWalkIn")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          </div>
        </div>

        {/* Desktop Calendar + Sidebar Container */}
        <div className={cn(
          "flex h-[calc(100vh-64px)] w-full max-w-full overflow-hidden box-border"
        )}>
          {/* Desktop Calendar */}
          <div className="flex-1 overflow-auto min-w-0 flex flex-col box-border p-4 transition-all duration-200">
            {teamMembers.length === 0 ? (
              <EmptyState
                title={t("web.provider.calendarPage.noTeamMembers")}
                description={t("web.provider.calendarPage.noTeamMembersHint")}
                action={{
                  label: t("web.provider.calendarPage.addTeamMember"),
                  onClick: () => router.push("/provider/team/members"),
                }}
              />
            ) : (
              <div className="flex flex-1 flex-col min-h-0 min-w-0">
                <div
                  className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground pb-2 border-b border-border/60 mb-2 shrink-0"
aria-label={t("web.provider.calendarPage.scheduleLegend")}
                >
                  <span className="flex items-center gap-1.5">
                    <span className="inline-block h-2.5 w-2.5 rounded-sm bg-primary" aria-hidden />
                    {t("web.provider.common.breadcrumbBookings")}
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="inline-block h-2.5 w-2.5 rounded-sm bg-amber-400/90" aria-hidden />
                    {t("web.provider.calendarPage.blocksAndBreaks")}
                  </span>
                  <span className="flex items-center gap-1.5">
                    <span className="inline-block h-2.5 w-2.5 rounded-sm bg-slate-400/70" aria-hidden />
                    {t("web.provider.calendarPage.shiftsClosed")}
                  </span>
                </div>
                <CalendarDesktopWithDnd
                  allAppointments={appointments}
                  onReschedule={handleReschedule}
                  enableConflictValidation
                  appointments={appointments}
                  teamMembers={filteredTeamMembers}
                  timeBlocks={timeBlocks}
                  availabilityBlocks={availabilityBlocks}
                  selectedDate={selectedDateSafe}
                  view={dateView}
                  onAppointmentClick={handleAppointmentClick}
                  onTimeSlotClick={handleTimeSlotClick}
                  onTimeBlockClick={(block) => {
                    openEditTimeBlockMode({
                      ...block,
                      id: resolveTimeBlockRecordId(block),
                    });
                  }}
                  onCheckout={(apt) => {
                    setSelectedAppointment(apt);
                    setIsCheckoutDialogOpen(true);
                  }}
                  onStatusChange={async (apt, status) => {
                    try {
                      await providerApi.updateAppointment(apt.id, { status });
toast.success(t("web.provider.calendarPage.statusUpdated"));
                      loadData();
                      if (selectedAppointment && selectedAppointment.id === apt.id) {
                        const updated = await providerApi.getAppointment(apt.id);
                        setSelectedAppointment(updated);
                      }
                    } catch (error: any) {
                      console.error("Failed to update status:", error);
                      const errorMessage = error?.message || error?.details || t("web.provider.calendarPage.statusUpdateToFailed", { status });
                      toast.error(errorMessage, {
                        description: error?.code ? t("web.provider.calendarPage.errorCode", { code: error.code }) : undefined,
                      });
                    }
                  }}
                  onRefresh={loadData}
                  startHour={startHour}
                  endHour={endHour}
                  locationOperatingHours={locationOperatingHours}
                  onViewWeekSchedule={handleViewWeekSchedule}
                  onPrintDaySchedule={handlePrintDaySchedule}
                  onEditWorkHours={handleEditWorkHours}
                  onSetDayOff={handleSetDayOff}
                  businessTimezone={businessTz}
                />
              </div>
            )}
          </div>

          {/* Time Block Sidebar */}
          <TimeBlockSidebar
            teamMembers={teamMembers}
            onTimeBlockCreated={(_block) => {
              loadData();
            }}
            onTimeBlockUpdated={(_block) => {
              loadData();
            }}
            onTimeBlockDeleted={(_id) => {
              loadData();
            }}
            onRefresh={loadData}
          />
        </div>
      </div>
      )}

      {calendarViewportMd === false && (
      <div className="relative max-w-[100vw] w-full flex-1 min-w-0 min-h-0">
        {teamMembers.length === 0 ? (
          <div className="p-4">
            <EmptyState
              title={t("web.provider.calendarPage.noTeamMembers")}
              description={t("web.provider.calendarPage.noTeamMembersHint")}
              action={{
                label: t("web.provider.calendarPage.addTeamMember"),
                  onClick: () => router.push("/provider/team/members"),
                }}
              />
          </div>
        ) : (
          <>
            {isRefreshing && (
              <div className="absolute top-20 end-4 z-50 bg-white/95 backdrop-blur-sm rounded-lg shadow-lg px-3 py-2 flex items-center gap-2 border border-gray-200">
                <RefreshCw className="w-4 h-4 text-primary animate-spin" />
<span className="text-xs text-gray-600">{t("web.provider.calendarPage.refreshing")}</span>
              </div>
            )}
            <div
              className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 pt-2 text-[11px] text-muted-foreground border-b border-border/50"
              aria-label={t("web.provider.calendarPage.scheduleLegend")}
            >
              <span className="flex items-center gap-1">
                <span className="inline-block h-2 w-2 rounded-sm bg-primary" aria-hidden />
                {t("web.provider.common.breadcrumbBookings")}
              </span>
              <span className="flex items-center gap-1">
                <span className="inline-block h-2 w-2 rounded-sm bg-amber-400/90" aria-hidden />
                {t("web.provider.calendarPage.blocksAndBreaks")}
              </span>
              <span className="flex items-center gap-1">
                <span className="inline-block h-2 w-2 rounded-sm bg-slate-400/70" aria-hidden />
                {t("web.provider.calendarPage.shiftsClosed")}
              </span>
            </div>
            <CalendarMobileWithDnd
              allAppointments={appointments}
              timeBlocks={timeBlocks}
              onReschedule={handleReschedule}
              enableConflictValidation
              appointments={appointments}
              teamMembers={filteredTeamMembers}
              selectedDate={selectedDateSafe}
              view={dateView}
              onRefresh={loadData}
              onDateChange={(date) => {
                if (date instanceof Date && !isNaN(date.getTime())) {
                  calendarCacheRef.current.clear();
                  setSelectedDate(date);
                }
              }}
              onAppointmentClick={handleAppointmentClick}
              onTimeBlockClick={(block) => {
                openEditTimeBlockMode({
                  ...block,
                  id: resolveTimeBlockRecordId(block),
                });
              }}
              onTimeSlotClick={(date, time, teamMemberId) => {
                const currentLocation = selectedLocationId
                  ? salons.find(s => s.id === selectedLocationId)
                  : salons[0];
                const staffMember = teamMembers.find(m => m.id === teamMemberId);
                openCreateMode({
                  staffId: teamMemberId,
                  staffName: staffMember?.name,
                  date: calendarDateKey(date),
                  startTime: time,
                  locationId: currentLocation?.id,
                  locationName: currentLocation?.name,
                });
              }}
              onCheckout={(apt) => {
                setSelectedAppointment(apt);
                setIsCheckoutDialogOpen(true);
              }}
              onStatusChange={async (apt, status) => {
                try {
                  await providerApi.updateAppointment(apt.id, { status });
                  toast.success(t("web.provider.calendarPage.statusUpdated"));
                  loadData();
                  if (selectedAppointment && selectedAppointment.id === apt.id) {
                    const updated = await providerApi.getAppointment(apt.id);
                    setSelectedAppointment(updated);
                  }
                } catch (error: any) {
                  console.error("Failed to update status:", error);
                  const errorMessage = error?.message || error?.details || t("web.provider.calendarPage.statusUpdateToFailed", { status });
                  toast.error(errorMessage, {
                    description: error?.code ? t("web.provider.calendarPage.errorCode", { code: error.code }) : undefined,
                  });
                }
              }}
              startHour={startHour}
              endHour={endHour}
              locationOperatingHours={locationOperatingHours}
              availabilityBlocks={availabilityBlocks}
              onViewWeekSchedule={handleViewWeekSchedule}
              onPrintDaySchedule={handlePrintDaySchedule}
              onEditWorkHours={handleEditWorkHours}
              onSetDayOff={handleSetDayOff}
              selectedTeamMemberId={selectedTeamMember === "all" ? null : selectedTeamMember}
              onClearStaffFilter={clearStaffFilter}
              onAddAppointment={handleCreateAppointment}
              onFilterClick={() => setIsFilterSheetOpen(true)}
              onViewChange={(v) => {
                setDateView(v);
              }}
              businessTimezone={businessTz}
            />

            {/* Scroll-to-now floating button — only visible when viewing today */}
            {hasMounted && calendarDateKey(selectedDateSafe) === calendarDateKey(nowInTz(businessTz)) && (
              <button
                type="button"
                onClick={() => window.dispatchEvent(new CustomEvent("calendar-scroll-to-now"))}
                className="fixed bottom-20 start-4 z-40 flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-primary text-white text-xs font-semibold shadow-lg active:scale-95 transition-transform"
aria-label={t("web.provider.calendarPage.scrollToNow")}
              >
                <Clock className="w-3.5 h-3.5" />
                {t("web.provider.common.now")}
              </button>
            )}
          </>
        )}
        
        {/* Appointment Dialog shared with desktop - no separate mobile sidebar */}
        
        {/* Time Block Sidebar - Mobile */}
        <TimeBlockSidebar
          teamMembers={teamMembers}
          onTimeBlockCreated={(_block) => {
            loadData();
          }}
          onTimeBlockUpdated={(_block) => {
            loadData();
          }}
          onTimeBlockDeleted={(_id) => {
            loadData();
          }}
          onRefresh={loadData}
        />
      </div>
      )}

      {/* Mobile Filter Sheet */}
      <Sheet open={isFilterSheetOpen} onOpenChange={setIsFilterSheetOpen}>
        <SheetContent side="start" className="w-80 flex flex-col p-0 overflow-hidden">
          <SheetHeader className="flex-shrink-0 px-6 pt-6 pb-3 border-b border-gray-100">
<SheetTitle>{t("web.provider.calendarPage.filtersTitle")}</SheetTitle>
          </SheetHeader>
          <div className="flex-1 overflow-y-auto min-h-0 px-6 pb-8 mt-4 space-y-6">
            {/* View Selector */}
            <div>
<h3 className="text-sm font-medium text-gray-700 mb-3">{t("web.provider.calendarPage.viewLabel")}</h3>
              <div className="flex gap-2">
                <Button
                  variant={dateView === "day" ? "default" : "outline"}
                  size="sm"
                  onClick={() => setDateView("day")}
                  className={dateView === "day" ? "bg-[#1a1f3c]" : ""}
                >
                  {t("web.provider.settings.pages.calendar/display-preferences.day")}
                </Button>
                <Button
                  variant={dateView === "3-days" ? "default" : "outline"}
                  size="sm"
                  onClick={() => setDateView("3-days")}
                  className={dateView === "3-days" ? "bg-[#1a1f3c]" : ""}
                >
                  {t("web.provider.calendarPage.threeDays")}
                </Button>
                <Button
                  variant={dateView === "week" ? "default" : "outline"}
                  size="sm"
                  onClick={() => setDateView("week")}
                  className={dateView === "week" ? "bg-[#1a1f3c]" : ""}
                >
                  {t("web.provider.common.dateRange.week")}
                </Button>
              </div>
            </div>

            {/* Team Members */}
            <div>
              {selectedTeamMember !== "all" && (
                <div className="mb-4 p-3 bg-blue-50 border border-blue-200 rounded-lg">
                  <div className="text-sm font-medium text-blue-900 mb-2">
{t("web.provider.calendarMobile.viewing", { name: teamMembers.find(m => m.id === selectedTeamMember)?.name })}
                  </div>
                  <Button 
                    variant="outline" 
                    size="sm" 
                    className="text-xs h-7 w-full text-blue-700 border-blue-300 hover:bg-blue-100"
                    onClick={() => {
                      clearStaffFilter();
                      setIsFilterSheetOpen(false);
                    }}
                  >
                    {t("web.provider.calendarPage.showAllStaff")}
                  </Button>
                </div>
              )}
              <div className="flex items-center justify-between mb-3">
<h3 className="text-sm font-medium text-gray-700">{t("web.provider.calendarPage.teamMembers")}</h3>
                <div className="flex gap-2">
                  <Button 
                    variant="ghost" 
                    size="sm" 
                    className="text-xs h-7"
                    onClick={selectAllTeamMembers}
                  >
                    {t("web.provider.calendarPage.selectAll")}
                  </Button>
                  <Button 
                    variant="ghost" 
                    size="sm" 
                    className="text-xs h-7"
                    onClick={deselectAllTeamMembers}
                  >
                    {t("web.provider.common.clear")}
                  </Button>
                </div>
              </div>
              <div className="space-y-2">
                {serviceColumnStaff.map((member) => (
                  <label
                    key={member.id}
                    className="flex items-center gap-3 p-2 rounded-lg hover:bg-gray-50 cursor-pointer"
                  >
                    <Checkbox
                      checked={selectedTeamMemberIds.includes(member.id)}
                      onCheckedChange={(_checked) => {
                        toggleTeamMemberFilter(member.id);
                      }}
                    />
                    <Avatar className="w-8 h-8">
                      <AvatarImage src={member.avatar_url} />
                      <AvatarFallback className="bg-[#1a1f3c] text-white text-xs">
                        {member.name.charAt(0)}
                      </AvatarFallback>
                    </Avatar>
                    <span className="text-sm font-medium">{member.name}</span>
                  </label>
                ))}
              </div>
            </div>

            {/* Display preferences (mobile) */}
            <Separator />
            <MobileCalendarPreferencesSection />

            {/* Quick Actions - Print, Group Booking, Walk-in, Settings */}
            <Separator />
            <div>
<h3 className="text-sm font-medium text-gray-700 mb-3">{t("web.provider.sidebar.quickActions")}</h3>
              <div className="space-y-2">
                <Button
                  variant="outline"
                  className="w-full justify-start gap-2"
                  onClick={() => {
                    setIsFilterSheetOpen(false);
                    setIsPrintDialogOpen(true);
                  }}
                >
                  <Printer className="w-4 h-4" />
                  {t("web.provider.printSchedule.title")}
                </Button>
                <Button
                  variant="outline"
                  className="w-full justify-start gap-2"
                  onClick={() => {
                    setIsFilterSheetOpen(false);
                    openGroupBookingFlow();
                  }}
                >
                  <Users className="w-4 h-4" />
                  {t("web.provider.calendarPage.createGroupBooking")}
                </Button>
                <Button
                  variant="outline"
                  className="w-full justify-start gap-2"
                  onClick={() => {
                    setIsFilterSheetOpen(false);
                    const bizNow = nowInTz(businessTz);
                    const minutes = bizNow.getMinutes();
                    const snappedMinutes = Math.ceil(minutes / 15) * 15;
                    bizNow.setMinutes(snappedMinutes, 0, 0);
                    const timeString = `${bizNow.getHours().toString().padStart(2, "0")}:${bizNow.getMinutes().toString().padStart(2, "0")}`;
                    const staffId = selectedTeamMember !== "all"
                      ? selectedTeamMember
                      : teamMembers[0]?.id || "";
                    const staffMember = teamMembers.find(m => m.id === staffId);
                    const currentLocation = selectedLocationId
                      ? salons.find(s => s.id === selectedLocationId)
                      : salons[0];
                    openCreateMode({
                      staffId,
                      staffName: staffMember?.name,
                      date: calendarDateKey(bizNow),
                      startTime: timeString,
                      locationId: currentLocation?.id,
                      locationName: currentLocation?.name,
                      appointmentKind: "walk_in",
                    });
                  }}
                >
                  <PersonStanding className="w-4 h-4" />
                  {t("web.provider.calendarPage.quickWalkIn")}
                </Button>
                <Button
                  variant="outline"
                  className="w-full justify-start gap-2"
                  onClick={() => {
                    setIsFilterSheetOpen(false);
                    router.push("/provider/settings/calendar/display-preferences");
                  }}
                >
                  <Settings className="w-4 h-4" />
                  {t("web.provider.calendarPage.calendarSettings")}
                </Button>
              </div>
            </div>
          </div>
        </SheetContent>
      </Sheet>

      {/* Appointment sidebar modal for view/create/edit */}
      <BookingSheetHost
        teamMembers={teamMembers}
        services={services}
        locations={salons}
        onAppointmentCreated={forceRefresh}
        onAppointmentUpdated={handleAppointmentUpdated}
        onAppointmentDeleted={forceRefresh}
        onRefresh={forceRefresh}
      />

      {/* Print Schedule Dialog */}
      {isPrintDialogOpen && (
        <PrintScheduleDialog
          open
          onOpenChange={(open) => {
            setIsPrintDialogOpen(open);
            if (!open) {
              setPrintDialogStaffId(null);
            }
          }}
          appointments={appointments}
          teamMembers={teamMembers}
          selectedDate={selectedDateSafe}
          view={dateView}
          initialStaffId={printDialogStaffId || undefined}
        />
      )}

      {/* Set Day Off Dialog */}
      {isSetDayOffDialogOpen && (
        <SetDayOffDialog
          open
          onOpenChange={(open) => {
            setIsSetDayOffDialogOpen(open);
            if (!open) {
              setSelectedStaffForDialog(null);
            }
          }}
          staffMember={selectedStaffForDialog}
          selectedDate={selectedDateSafe}
          onSuccess={() => {
            loadData();
          }}
        />
      )}

      {/* Edit Work Hours Dialog */}
      {isEditWorkHoursDialogOpen && (
        <EditWorkHoursDialog
          open
          onOpenChange={(open) => {
            setIsEditWorkHoursDialogOpen(open);
            if (!open) {
              setSelectedStaffForDialog(null);
            }
          }}
          staffMember={selectedStaffForDialog}
          onSuccess={() => {
            loadData();
          }}
        />
      )}

      {/* Checkout Dialog */}
      {isCheckoutDialogOpen && selectedAppointment && (
        (() => {
const saleItems = buildSaleItemsFromAppointment(selectedAppointment, { service: t("web.provider.calendarPage.serviceFallback"), product: t("web.provider.calendarPage.productFallback") });
          return (
            <CheckoutDialog
              isOpen
              onClose={() => setIsCheckoutDialogOpen(false)}
              bookingLocationId={selectedAppointment.location_id ?? null}
              checkoutData={{
                appointment_id: rootBookingIdFromAppointment(selectedAppointment),
                client_id: selectedAppointment.client_id || "",
                client_name: selectedAppointment.client_name,
                client_email: selectedAppointment.client_email,
team_member_name: selectedAppointment.team_member_name || t("web.provider.calendarMobile.staff"),
                scheduled_date: selectedAppointment.scheduled_date,
                scheduled_time: selectedAppointment.scheduled_time,
                services: saleItems
                  .filter((item) => item.type === "service")
                  .map((item) => ({
                    id: item.id,
                    name: item.name,
                    price: item.unit_price,
                    duration_minutes: selectedAppointment.duration_minutes,
                    quantity: item.quantity,
                  })),
                products: saleItems
                  .filter((item) => item.type === "product")
                  .map((item) => ({
                    id: item.id,
                    name: item.name,
                    price: item.unit_price,
                    quantity: item.quantity,
                  })),
                amountDue: appointmentAmountDue(selectedAppointment),
              }}
              onBeforeCardCharge={async (tipAmount, discountAmount) => {
                const { fetcher } = await import("@/lib/http/fetcher");
                await fetcher.post(
                  `/api/provider/bookings/${rootBookingIdFromAppointment(selectedAppointment)}/mark-paid`,
                  {
                    payment_method: "card",
                    payment_provider: "paycloud",
                    bill_only: true,
                    checkout_tip: 0,
                    checkout_discount: discountAmount,
                  },
                );
              }}
              onPrepareSplitCard={async ({ discountAmount, giftCode, giftAmount }) => {
                const { fetcher } = await import("@/lib/http/fetcher");
                await fetcher.post(
                  `/api/provider/bookings/${rootBookingIdFromAppointment(selectedAppointment)}/mark-paid`,
                  {
                    payment_method: "cash",
                    gift_only: true,
                    checkout_tip: 0,
                    checkout_discount: discountAmount,
                    gift_card_code: giftCode,
                    gift_card_amount: giftAmount,
                  },
                );
              }}
              onRevertCardCharge={async (tipAmount, discountAmount) => {
                const { fetcher } = await import("@/lib/http/fetcher");
                await fetcher.post(
                  `/api/provider/bookings/${rootBookingIdFromAppointment(selectedAppointment)}/mark-paid`,
                  {
                    payment_method: "card",
                    payment_provider: "paycloud",
                    bill_only: true,
                    checkout_revert: true,
                    checkout_tip: 0,
                    checkout_discount: discountAmount,
                  },
                );
              }}
              onComplete={handleCheckoutComplete}
            />
          );
        })()
      )}

      {postCheckoutRateBookingId && (
        <RateCustomerModal
          open={postCheckoutRateOpen}
          onOpenChange={(open) => {
            setPostCheckoutRateOpen(open);
            if (!open) setPostCheckoutRateBookingId(null);
          }}
          bookingId={postCheckoutRateBookingId}
          customerName={postCheckoutRateClientName || t("web.provider.calendarPage.clientFallback")}
          onSuccess={() => {
            setPostCheckoutRateOpen(false);
            setPostCheckoutRateBookingId(null);
          }}
        />
      )}

      {/* Status Manager Dialog */}
      {isStatusManagerOpen && selectedAppointment && (
        <AppointmentStatusManager
          appointment={selectedAppointment}
          isOpen
          onClose={() => setIsStatusManagerOpen(false)}
          onStatusUpdate={handleStatusManagerUpdate}
        />
      )}

      {/* Waiting Room */}
      <WaitingRoomButton
        count={waitingAppointments.length}
        onClick={() => setIsWaitingRoomOpen(true)}
      />
      {isWaitingRoomOpen && (
        <WaitingRoomPanel
          waitingAppointments={waitingAppointments}
          onClose={() => setIsWaitingRoomOpen(false)}
          onRefresh={loadData}
          onAppointmentClick={async (apt) => {
            await handleAppointmentClick(apt);
            setIsWaitingRoomOpen(false);
          }}
        />
      )}
    </div>
  );
}
