import {
  endOfMonth,
  format,
  startOfMonth,
  subDays,
  startOfWeek,
  endOfWeek,
} from "date-fns";
import { formatInTimeZone } from "date-fns-tz";

export type PayPeriodTypePreset =
  | "weekly"
  | "biweekly"
  | "semi_monthly"
  | "monthly"
  | "custom";

export function shiftPayPeriodYmd(ymd: string, days: number): string {
  const [year, month, day] = ymd.split("-").map(Number);
  const utc = new Date(Date.UTC(year, month - 1, day + days));
  const y = utc.getUTCFullYear();
  const m = String(utc.getUTCMonth() + 1).padStart(2, "0");
  const d = String(utc.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/** A stored paycheck date is a calendar day. Noon keeps that day on any phone. */
export function payPeriodCalendarDate(value: string): Date {
  return new Date(`${value.slice(0, 10)}T12:00:00`);
}

/** Salon calendar day, shifted by whole days. Noon on that day stays the same date on any phone. */
export function payPeriodYmdInTimezone(now: Date, timezone: string, dayOffset = 0): string {
  const today = formatInTimeZone(now, timezone, "yyyy-MM-dd");
  return dayOffset === 0 ? today : shiftPayPeriodYmd(today, dayOffset);
}

/** Inclusive calendar bounds for a preset type from an anchor date (end of period). */
export function boundsForPayPeriodPreset(
  periodType: PayPeriodTypePreset,
  anchor: Date,
): { start: string; end: string } {
  const end = anchor;
  if (periodType === "monthly") {
    return {
      start: format(startOfMonth(end), "yyyy-MM-dd"),
      end: format(endOfMonth(end), "yyyy-MM-dd"),
    };
  }
  if (periodType === "weekly") {
    return {
      start: format(startOfWeek(end, { weekStartsOn: 1 }), "yyyy-MM-dd"),
      end: format(endOfWeek(end, { weekStartsOn: 1 }), "yyyy-MM-dd"),
    };
  }
  if (periodType === "biweekly") {
    return {
      start: format(subDays(end, 13), "yyyy-MM-dd"),
      end: format(end, "yyyy-MM-dd"),
    };
  }
  if (periodType === "semi_monthly") {
    const day = end.getDate();
    if (day <= 15) {
      return {
        start: format(new Date(end.getFullYear(), end.getMonth(), 1), "yyyy-MM-dd"),
        end: format(new Date(end.getFullYear(), end.getMonth(), 15), "yyyy-MM-dd"),
      };
    }
    return {
      start: format(new Date(end.getFullYear(), end.getMonth(), 16), "yyyy-MM-dd"),
      end: format(endOfMonth(end), "yyyy-MM-dd"),
    };
  }
  return {
    start: format(subDays(end, 6), "yyyy-MM-dd"),
    end: format(end, "yyyy-MM-dd"),
  };
}
