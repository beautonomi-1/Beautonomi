import { addMoney, multiplyMoney, roundCurrency, subtractMoney } from "@beautonomi/utils";
/**
 * A booking can hold one gift-card redemption. A null remaining balance means the
 * reserve call did not take new money. Credit only a new hold, or the same hold
 * again when no gift payment has been recorded yet.
 */
export function giftRedemptionCreditDecision(input: {
  remainingBalance: number | null;
  redemptionAmount: number | null;
  redemptionStatus: string | null;
  giftApply: number;
  existingCheckoutPayment: boolean;
  recordedGiftPayments: number;
}): "credit" | "already_recorded" | "reject" {
  if (input.existingCheckoutPayment) return "already_recorded";
  if (input.remainingBalance != null && Number.isFinite(Number(input.remainingBalance))) {
    return "credit";
  }
  const held = Number(input.redemptionAmount);
  const status = input.redemptionStatus;
  const sameHold =
    Number.isFinite(held) &&
    Math.abs(held - Math.max(0, input.giftApply)) <= 0.02 &&
    (status === "reserved" || status === "captured") &&
    Math.max(0, input.recordedGiftPayments) <= 0.02;
  return sameHold ? "credit" : "reject";
}

/** How much of a gift card pays the balance, and how much of it pays the till tip. */
export function allocateCheckoutGift(input: {
  owedBase: number;
  checkoutTip: number;
  giftRequested: number;
  currency?: string | null;
}): { giftBase: number; giftTip: number } {
  const currency = input.currency ?? undefined;
  const owed = Math.max(0, Number(input.owedBase) || 0);
  const tip = Math.max(0, Number(input.checkoutTip) || 0);
  const requested = Math.max(0, Number(input.giftRequested) || 0);
  const giftApply = Math.min(requested, addMoney(owed, tip, currency));
  const giftBase = roundCurrency(Math.min(giftApply, owed), currency);
  return {
    giftBase,
    giftTip: roundCurrency(Math.max(0, subtractMoney(giftApply, giftBase, currency)), currency),
  };
}

export function applyCheckoutBillAdjustment(input: {
  totalAmount: number;
  tipAmount: number;
  discountAmount: number;
  checkoutTip: number;
  checkoutDiscount: number;
  /** Undo a till adjustment when the card machine is cancelled before it captures. */
  revert?: boolean;
  currency?: string | null;
}): { totalAmount: number; tipAmount: number; discountAmount: number } {
  const currency = input.currency ?? undefined;
  const sign = input.revert ? -1 : 1;
  const tip = multiplyMoney(Math.max(0, Number(input.checkoutTip) || 0), sign, currency);
  const discount = multiplyMoney(Math.max(0, Number(input.checkoutDiscount) || 0), sign, currency);
  return {
    totalAmount: Math.max(0, Number(input.totalAmount) + tip - discount),
    tipAmount: Math.max(0, Number(input.tipAmount) + tip),
    discountAmount: Math.max(0, Number(input.discountAmount) + discount),
  };
}
