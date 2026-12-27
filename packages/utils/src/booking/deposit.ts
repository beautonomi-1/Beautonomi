import { roundCurrency, subtractMoney } from "../money";

export function computeDepositDue(i: {
  paymentOption?: string | null;
  depositRequired?: boolean | null;
  depositAmount?: number | null;
  covered: number;
  outstanding: number;
  currency?: string | null;
}): number {
  if (i.paymentOption !== "deposit" || !i.depositRequired) return 0;
  const currency = i.currency ?? undefined;
  const left = subtractMoney(Number(i.depositAmount) || 0, Math.max(0, i.covered), currency);
  if (left <= 0.01) return 0;
  return roundCurrency(Math.min(left, Math.max(0, i.outstanding)), currency);
}

export function isAwaitingDeposit(b: {
  status?: string | null;
  deposit_due_at?: string | null;
}): boolean {
  return b.status === "pending" && Boolean(b.deposit_due_at);
}

const HOUR = 3_600_000;

/** null = too close to the visit to hold. */
export function computeDepositDueAt(i: {
  now: Date;
  scheduledAt: Date;
  holdHours: number;
}): Date | null {
  const latest = i.scheduledAt.getTime() - 2 * HOUR;
  const due = Math.min(i.now.getTime() + i.holdHours * HOUR, latest);
  return due - i.now.getTime() >= HOUR / 2 ? new Date(due) : null;
}