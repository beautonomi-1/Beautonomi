import type { BookingStatement } from "./build-booking-statement";

export type StatementMismatchSurface = "customer_receipt" | "provider_receipt" | "customer_booking_detail";

type LegacyMoney = {
  balance_due?: number | null;
  amount_paid?: number | null;
  total_refunded?: number | null;
};

const TOLERANCE = 0.01;

/**
 * The legacy receipt fields and the canonical statement are computed from the
 * same rows. When they disagree by more than one cent, one surface is showing
 * a different number from another. Report it with the booking id only.
 * Never throws and never changes the response.
 */
export function reportStatementMismatch(
  surface: StatementMismatchSurface,
  bookingId: string,
  statement: Pick<BookingStatement, "totals">,
  legacy: LegacyMoney,
): string[] {
  const mismatched: string[] = [];
  const check = (field: string, legacyValue: number | null | undefined, statementValue: number) => {
    if (legacyValue == null || !Number.isFinite(Number(legacyValue))) return;
    if (Math.abs(Number(legacyValue) - statementValue) > TOLERANCE) mismatched.push(field);
  };
  check("balance_due", legacy.balance_due, statement.totals.balance_due);
  check("amount_paid", legacy.amount_paid, statement.totals.gross_paid);
  check("total_refunded", legacy.total_refunded, statement.totals.refunded);
  if (mismatched.length === 0) return mismatched;

  const extra = {
    bookingId,
    surface,
    fields: mismatched,
    legacy: {
      balance_due: legacy.balance_due ?? null,
      amount_paid: legacy.amount_paid ?? null,
      total_refunded: legacy.total_refunded ?? null,
    },
    statement: {
      balance_due: statement.totals.balance_due,
      gross_paid: statement.totals.gross_paid,
      refunded: statement.totals.refunded,
    },
  };
  console.warn(`[booking-statement] mismatch ${surface} booking=${bookingId} fields=${mismatched.join(",")}`);
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const Sentry = require("@sentry/nextjs") as { captureMessage?: (msg: string, ctx?: unknown) => void };
    Sentry.captureMessage?.("booking_statement_mismatch", { level: "warning", extra });
  } catch {
    /* Sentry optional in unit tests */
  }
  return mismatched;
}
