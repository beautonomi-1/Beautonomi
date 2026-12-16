import { addDays, endOfMonth, endOfWeek, format, startOfDay, startOfMonth, startOfWeek } from "date-fns";
import {
  bookingScheduleYmd,
  formatBusinessDayYYYYMMDD,
  isPendingOrQueueBooking,
  isTerminalScheduleBooking,
  PROVIDER_BOOKINGS_STRIP_HALF_DAYS,
  resolveBookingDisplayTimezone,
  startOfBusinessDayLocalDate,
} from "@beautonomi/utils";

export type BookingsDateRange = "today" | "week" | "month" | "upcoming" | "all";

export type BookingsStatsRange = "today" | "week" | "month" | "all";

export type BookingsStatsTileKey =
  | "appointments"
  | "pending"
  | "confirmed"
  | "active"
  | "completed"
  | "earned";

export type BookingsStatsSnapshot = {
  count: number;
  bookedGmv: number;
  recognizedRevenue: number;
  pendingCount: number;
  confirmedCount: number;
  inProgressCount: number;
  completedCount: number;
  cancelledCount: number;
  noShowCount: number;
};

export type BookingsStatsApiPayload = {
  appointment_count: number;
  booked_gmv: number;
  recognized_revenue: number;
  pending_count: number;
  confirmed_count: number;
  in_progress_count: number;
  completed_count: number;
  cancelled_count: number;
  no_show_count: number;
};

/** Map stats API payload to Overview tiles; returns null when stats are unavailable. */
export function buildBookingsStatsSnapshot(
  api: BookingsStatsApiPayload | null | undefined,
): BookingsStatsSnapshot | null {
  if (!api) return null;
  return {
    count: api.appointment_count,
    bookedGmv: api.booked_gmv,
    recognizedRevenue: api.recognized_revenue,
    pendingCount: api.pending_count,
    confirmedCount: api.confirmed_count,
    inProgressCount: api.in_progress_count,
    completedCount: api.completed_count,
    cancelledCount: api.cancelled_count,
    noShowCount: api.no_show_count,
  };
}

export function formatBookingsStatsMetric(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return String(value);
}

/** Keep Overview list date chips aligned with the metrics strip range. */
export function statsRangeToDateRange(range: BookingsStatsRange): BookingsDateRange {
  if (range === "today") return "today";
  if (range === "week") return "week";
  if (range === "month") return "month";
  return "all";
}

/** Map a tapped Overview metric tile to the status chip value. */
export function statusFilterForStatsTile(tile: BookingsStatsTileKey): string {
  switch (tile) {
    case "pending":
      return BOOKINGS_TO_REVIEW_STATUS;
    case "confirmed":
      return "confirmed";
    case "active":
      return "in_progress";
    case "completed":
      return "completed";
    case "appointments":
    case "earned":
    default:
      return "";
  }
}

type BookingsListTranslate = (key: string, opts?: Record<string, unknown>) => string;

export function buildStatsReconciliationLine(
  stats: {
    pending_count: number;
    confirmed_count: number;
    in_progress_count: number;
    completed_count: number;
    cancelled_count: number;
    no_show_count: number;
  },
  bl?: BookingsListTranslate,
): string {
  if (bl) {
    const parts = [
      bl("statsLinePending", { count: stats.pending_count }),
      bl("statsLineConfirmed", { count: stats.confirmed_count }),
      bl("statsLineActive", { count: stats.in_progress_count }),
      bl("statsLineCompleted", { count: stats.completed_count }),
    ];
    const excluded = stats.cancelled_count + stats.no_show_count;
    if (excluded > 0) {
      parts.push(bl("statsLineExcludes", { count: excluded }));
    }
    return parts.join(" · ");
  }
  const parts = [
    `${stats.pending_count} pending`,
    `${stats.confirmed_count} confirmed`,
    `${stats.in_progress_count} active`,
    `${stats.completed_count} completed`,
  ];
  const excluded = stats.cancelled_count + stats.no_show_count;
  if (excluded > 0) {
    parts.push(`excludes ${excluded} cancelled/no-show`);
  }
  return parts.join(" · ");
}

/** Matches nav-counts stale/pending and the Overview "To review" deep link. */
export const BOOKINGS_TO_REVIEW_STATUS = "pending,pending_payment";

export type DateStripDayInfo = {
  bookings: number;
  hasPending: boolean;
  blocks: number;
  isClosed: boolean;
};

export type DateStripBookingRow = {
  id?: string;
  scheduled_at?: string | null;
  services?: { scheduled_start_at?: string | null }[] | null;
  status?: string | null;
  db_status?: string | null;
};

export type DateStripTimeBlock = {
  date: string;
  is_active?: boolean;
};

export type ClosedDayBlock = {
  start_at: string;
  end_at: string;
  block_type?: string | null;
  staff_id?: string | null;
  location_id?: string | null;
};

/** A full-day holiday is about 24 hours. A lunch break or a short closure is not. */
const CLOSED_DAY_MIN_MS = 12 * 60 * 60 * 1000;

/**
 * Days the bookings list should mark closed.
 * A break, a maintenance window, one stylist's time off, or another branch's closure does not close the day.
 */
export function closedDateKeysFromBlocks(
  blocks: ClosedDayBlock[],
  selectedLocationId?: string | null,
): Set<string> {
  const keys = new Set<string>();
  for (const block of blocks) {
    if (block.block_type && block.block_type !== "unavailable") continue;
    if (block.staff_id) continue;
    if (block.location_id && block.location_id !== selectedLocationId) continue;
    const start = new Date(block.start_at);
    const end = new Date(block.end_at);
    if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime())) continue;
    if (end.getTime() - start.getTime() < CLOSED_DAY_MIN_MS) continue;
    let cursor = startOfDay(start);
    const endDay = startOfDay(end);
    while (cursor <= endDay) {
      keys.add(format(cursor, "yyyy-MM-dd"));
      cursor = addDays(cursor, 1);
    }
  }
  return keys;
}

/** Build strip counter map from bookings, time blocks, and closed days. */
export function buildDateStripInfo(
  bookings: DateStripBookingRow[],
  timeBlocks: DateStripTimeBlock[],
  closedDateKeys: Iterable<string>,
  providerTimezone?: string | null,
): Map<string, DateStripDayInfo> {
  const map = new Map<string, DateStripDayInfo>();
  for (const b of bookings) {
    if (isTerminalScheduleBooking(b)) continue;
    const key = bookingScheduleYmd(b, providerTimezone);
    if (!key) continue;
    const prev = map.get(key) ?? { bookings: 0, hasPending: false, blocks: 0, isClosed: false };
    map.set(key, {
      bookings: prev.bookings + 1,
      hasPending: prev.hasPending || isPendingOrQueueBooking(b),
      blocks: prev.blocks,
      isClosed: prev.isClosed,
    });
  }
  for (const tb of timeBlocks) {
    if (!tb.is_active) continue;
    const prev = map.get(tb.date) ?? { bookings: 0, hasPending: false, blocks: 0, isClosed: false };
    map.set(tb.date, { ...prev, blocks: prev.blocks + 1 });
  }
  for (const key of closedDateKeys) {
    const prev = map.get(key) ?? { bookings: 0, hasPending: false, blocks: 0, isClosed: false };
    map.set(key, { ...prev, isClosed: true });
  }
  return map;
}

/** Day list rows for a selected calendar day (provider TZ). */
export function filterBookingsForDayKey<T extends DateStripBookingRow>(
  bookings: T[],
  selectedDateKey: string,
  providerTimezone?: string | null,
): T[] {
  return bookings.filter((b) => bookingScheduleYmd(b, providerTimezone) === selectedDateKey);
}

export function normalizeStripAnchorDate(date: Date): Date {
  const d = new Date(date);
  d.setHours(0, 0, 0, 0);
  return d;
}

/** ±30-day horizontal strip centered on `stripAnchorDate` (defaults to business today). */
export function buildStripDays(stripAnchorDate: Date): Date[] {
  const anchor = normalizeStripAnchorDate(stripAnchorDate);
  return Array.from({ length: PROVIDER_BOOKINGS_STRIP_HALF_DAYS * 2 + 1 }, (_, i) =>
    addDays(anchor, i - PROVIDER_BOOKINGS_STRIP_HALF_DAYS),
  );
}

export function isDateWithinStripWindow(date: Date, stripAnchorDate: Date): boolean {
  const anchor = normalizeStripAnchorDate(stripAnchorDate);
  const target = normalizeStripAnchorDate(date);
  const start = addDays(anchor, -PROVIDER_BOOKINGS_STRIP_HALF_DAYS);
  const end = addDays(anchor, PROVIDER_BOOKINGS_STRIP_HALF_DAYS);
  return target >= start && target <= end;
}

export function buildStripDateParams(
  providerTimezone?: string | null,
  stripAnchorDate?: Date | null,
): {
  start_date: string;
  end_date: string;
} {
  const tz = resolveBookingDisplayTimezone(providerTimezone);
  const anchor = stripAnchorDate
    ? normalizeStripAnchorDate(stripAnchorDate)
    : startOfBusinessDayLocalDate(providerTimezone);
  return {
    start_date: formatBusinessDayYYYYMMDD(addDays(anchor, -PROVIDER_BOOKINGS_STRIP_HALF_DAYS), tz),
    end_date: formatBusinessDayYYYYMMDD(addDays(anchor, PROVIDER_BOOKINGS_STRIP_HALF_DAYS), tz),
  };
}

export function buildOverviewDateParams(
  range: BookingsDateRange,
  providerTimezone?: string | null,
): { start_date?: string; end_date?: string } {
  const tz = resolveBookingDisplayTimezone(providerTimezone);
  const businessToday = startOfBusinessDayLocalDate(providerTimezone);
  if (range === "all") return {};
  if (range === "today") {
    const ymd = formatBusinessDayYYYYMMDD(businessToday, tz);
    return { start_date: ymd, end_date: ymd };
  }
  if (range === "week") {
    return {
      start_date: format(startOfWeek(businessToday, { weekStartsOn: 1 }), "yyyy-MM-dd"),
      end_date: format(endOfWeek(businessToday, { weekStartsOn: 1 }), "yyyy-MM-dd"),
    };
  }
  if (range === "upcoming") {
    return { start_date: formatBusinessDayYYYYMMDD(businessToday, tz) };
  }
  return {
    start_date: format(startOfMonth(businessToday), "yyyy-MM-dd"),
    end_date: format(endOfMonth(businessToday), "yyyy-MM-dd"),
  };
}

/** Human-readable caption for overview date-range chips (provider business day). */
export function buildOverviewDateRangeLabel(
  range: BookingsDateRange,
  providerTimezone?: string | null,
  opts?: { bl?: BookingsListTranslate; locale?: string },
): string {
  const businessToday = startOfBusinessDayLocalDate(providerTimezone);
  const locale = opts?.locale;
  const bl = opts?.bl;
  const fmt = (date: Date, options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(locale, options).format(date);
  switch (range) {
    case "today":
      return fmt(businessToday, { weekday: "short", month: "short", day: "numeric" });
    case "week": {
      const weekStart = startOfWeek(businessToday, { weekStartsOn: 1 });
      const weekLabel = fmt(weekStart, { month: "short", day: "numeric" });
      return bl ? bl("rangeWeekOf", { date: weekLabel }) : `Week of ${format(weekStart, "MMM d")}`;
    }
    case "month":
      return fmt(businessToday, { month: "long", year: "numeric" });
    case "upcoming":
      return bl ? bl("rangeUpcoming") : "Upcoming";
    case "all":
      return bl ? bl("rangeAllTime") : "All time";
  }
}

export function mergeAtHomeBookings<T extends { id?: string }>(main: T[], atHome: T[]): T[] {
  if (atHome.length === 0) return main;
  const seen = new Set(main.map((b) => b.id));
  return [...main, ...atHome.filter((b) => b.id && !seen.has(b.id))];
}

export function appendBookingsQueryParts(
  base: URLSearchParams,
  options: {
    start_date?: string;
    end_date?: string;
    status?: string;
    search?: string;
    sort?: "scheduled_at" | "created_at";
    order?: "asc" | "desc";
    location_id?: string | null;
    location_type?: "at_home";
  },
): string {
  const params = new URLSearchParams(base);
  if (options.start_date) params.set("start_date", options.start_date);
  if (options.end_date) params.set("end_date", options.end_date);
  if (options.status) params.set("status", options.status);
  if (options.search) params.set("search", options.search);
  if (options.sort) params.set("sort", options.sort);
  if (options.order) params.set("order", options.order);
  if (options.location_type === "at_home") {
    params.set("location_type", "at_home");
  } else if (options.location_id) {
    params.set("location_id", options.location_id);
  }
  return `/api/provider/bookings?${params.toString()}`;
}
