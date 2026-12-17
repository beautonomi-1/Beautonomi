import { differenceInCalendarDays, endOfMonth, isSameMonth, startOfMonth } from "date-fns";
import { multiplyMoney, roundCurrency } from "@beautonomi/utils";

export type PayPeriodType = "weekly" | "biweekly" | "semi_monthly" | "monthly" | "custom";

export type EmploymentWindow = {
  employmentStart?: string | null;
  employmentEnd?: string | null;
};

const parseYmd = (s: string) => {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d);
};

function countDaysNotYetPaid(
  start: string,
  end: string,
  alreadyPaid: ReadonlyArray<{ startYmd: string; endYmd: string }>,
): number {
  if (alreadyPaid.length === 0) {
    return differenceInCalendarDays(parseYmd(end), parseYmd(start)) + 1;
  }
  let unpaid = 0;
  const cursor = parseYmd(start);
  const last = parseYmd(end);
  while (cursor.getTime() <= last.getTime()) {
    const ymd = formatYmd(cursor);
    const covered = alreadyPaid.some((window) => window.startYmd <= ymd && window.endYmd >= ymd);
    if (!covered) unpaid += 1;
    cursor.setDate(cursor.getDate() + 1);
  }
  return unpaid;
}

function clipPeriodToEmployment(
  periodStart: string,
  periodEnd: string,
  employment: EmploymentWindow,
): { start: string; end: string; payableDays: number } {
  let start = periodStart;
  let end = periodEnd;
  if (employment.employmentStart && employment.employmentStart > start) {
    start = employment.employmentStart;
  }
  if (employment.employmentEnd && employment.employmentEnd < end) {
    end = employment.employmentEnd;
  }
  if (end < start) {
    return { start, end, payableDays: 0 };
  }
  const payableDays = differenceInCalendarDays(parseYmd(end), parseYmd(start)) + 1;
  return { start, end, payableDays };
}

/**
 * Prorate monthly salary for arbitrary pay periods.
 * Full calendar month → full salary; otherwise salary * 12/365 * payable days (clipped to employment).
 */
export function prorateMonthlySalary(
  monthlySalary: number,
  periodStart: string,
  periodEnd: string,
  employment: EmploymentWindow = {},
  alreadyPaid: ReadonlyArray<{ startYmd: string; endYmd: string }> = [],
  currency?: string | null,
): number {
  if (monthlySalary <= 0) return 0;

  const { start, end, payableDays } = clipPeriodToEmployment(
    periodStart,
    periodEnd,
    employment,
  );
  if (payableDays <= 0) return 0;

  const unpaidDays = countDaysNotYetPaid(start, end, alreadyPaid);
  if (unpaidDays <= 0) return 0;

  const ps = parseYmd(start);
  const pe = parseYmd(end);
  const fullMonth =
    unpaidDays === payableDays &&
    isSameMonth(ps, pe) &&
    start === formatYmd(startOfMonth(ps)) &&
    end === formatYmd(endOfMonth(pe));

  if (fullMonth) return roundCurrency(monthlySalary, currency ?? undefined);

  return multiplyMoney(monthlySalary, (12 * unpaidDays) / 365, currency ?? undefined);
}

export function formatYmd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** @deprecated Use prorateMonthlySalary — kept for transitional callers. */
export function legacyWeeklySalarySlice(monthlySalary: number, periodType: PayPeriodType): number {
  if (monthlySalary <= 0) return 0;
  if (periodType === "monthly") return monthlySalary;
  return multiplyMoney(monthlySalary, 1 / 4);
}
