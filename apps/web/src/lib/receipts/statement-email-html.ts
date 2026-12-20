import { formatMoney } from "@beautonomi/utils";
import type { BookingStatement } from "./build-booking-statement";
import { chargeStatusLabel } from "./payment-state-labels";

function row(label: string, value: string): string {
  return `<div style="margin:4px 0;">${label}: ${value}</div>`;
}

/** Receipt email breakdown from the canonical booking statement. */
export function buildCustomerStatementBreakdownHtml(statement: BookingStatement): string {
  const currency = statement.currency || "ZAR";
  const fmt = (n: number) => formatMoney(n, currency);
  const t = statement.totals;
  const rows: string[] = [];

  for (const line of statement.lines) {
    rows.push(row(line.name, fmt(Number(line.total))));
  }
  if (t.subtotal > 0) rows.push(row("Subtotal", fmt(t.subtotal)));
  if (t.discount_total > 0) rows.push(row("Discounts", `−${fmt(t.discount_total)}`));
  if (t.travel_fee > 0) rows.push(row("Travel", fmt(t.travel_fee)));
  if (t.tax > 0) rows.push(row("Tax", fmt(t.tax)));
  if (t.platform_fee > 0) {
    const pct = t.platform_fee_percentage > 0 ? ` (${t.platform_fee_percentage}%)` : "";
    rows.push(row(`Booking protection${pct}`, fmt(t.platform_fee)));
  }
  if (t.tip_amount > 0) rows.push(row("Tip", fmt(t.tip_amount)));
  if (t.cancellation_fee > 0) rows.push(row("Cancellation fee", fmt(t.cancellation_fee)));
  rows.push(row("Total", fmt(t.booking_total)));

  for (const charge of statement.charges) {
    const refunded =
      charge.refunded_amount > 0 ? `, refunded ${fmt(charge.refunded_amount)}` : "";
    rows.push(
      row(
        charge.description || "Extra charge",
        `${fmt(charge.amount)} · ${chargeStatusLabel(charge.status)}${refunded}`,
      ),
    );
  }
  if (t.charges_total > 0) {
    rows.push(row("Grand total", fmt(t.booking_total + t.charges_total)));
  }

  for (const payment of statement.payments) {
    rows.push(row(payment.label, fmt(payment.amount)));
  }
  for (const refund of statement.refunds) {
    rows.push(row("Refund", `−${fmt(refund.amount)}`));
  }
  if (t.refunded > 0) rows.push(row("Refunded", `−${fmt(t.refunded)}`));
  rows.push(row("Net paid", fmt(t.net_paid)));
  if (t.balance_due > 0) rows.push(row("Balance due", fmt(t.balance_due)));

  if (rows.length === 0) return "";
  return `<div style="margin:16px 0 0;padding:14px 16px;border:1px solid #e5e7eb;border-radius:14px;background:#f8fafc;"><p style="margin:0 0 8px;color:#6b7280;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:1px;">Price breakdown</p>${rows.join("")}</div>`;
}
