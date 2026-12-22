import { addMoney, calculateBookingTotals, multiplyMoney, roundCurrency, subtractMoney } from "@beautonomi/utils";

/**
 * Booking edit totals. Tax follows the provider VAT snapshot for this save.
 * The service fee already stored on the booking is added once and is not taxed again.
 */
export function recomputeProviderBookingEditTotals(input: {
  subtotal: number;
  discountAmount: number;
  promotionDiscountAmount: number;
  membershipDiscountAmount: number;
  loyaltyDiscountAmount: number;
  travelFee: number;
  tipAmount: number;
  serviceFeeAmount: number;
  registered: boolean;
  ratePercent: number;
  inclusive: boolean;
  currency?: string | null;
  /** Settled additional charges already included in `bookings.total_amount`. */
  additionalChargesAmount?: number;
}): { taxAmount: number; taxRatePercent: number; totalAmount: number } {
  const ratePercent = input.registered && input.ratePercent > 0 ? input.ratePercent : 0;
  const currency = input.currency ?? undefined;
  const totals = calculateBookingTotals({
    subtotal: roundCurrency(Math.max(0, input.subtotal), currency),
    discountAmount: roundCurrency(Math.max(0, input.discountAmount), currency),
    promotionDiscountAmount: roundCurrency(Math.max(0, input.promotionDiscountAmount), currency),
    membershipDiscountAmount: roundCurrency(Math.max(0, input.membershipDiscountAmount), currency),
    loyaltyDiscountAmount: roundCurrency(Math.max(0, input.loyaltyDiscountAmount), currency),
    taxRate: ratePercent / 100,
    taxInclusive: input.inclusive,
    travelFee: roundCurrency(Math.max(0, input.travelFee), currency),
    serviceFeePercentage: 0,
    tipAmount: roundCurrency(Math.max(0, input.tipAmount), currency),
    currency,
  });
  const additionalChargesAmount = roundCurrency(
    Math.max(0, Number(input.additionalChargesAmount ?? 0)),
    currency,
  );
  return {
    taxAmount: roundCurrency(totals.taxAmount, currency),
    taxRatePercent: ratePercent,
    totalAmount: addMoney(
      addMoney(
        totals.totalAmount,
        roundCurrency(Math.max(0, input.serviceFeeAmount), currency),
        currency,
      ),
      additionalChargesAmount,
      currency,
    ),
  };
}

/** Service line prices plus add-on and retail product money. Discounts stay outside this sum. */
export function sumProviderBookingLineSubtotal(input: {
  servicePrices: Array<number | string | null | undefined>;
  addons: Array<{ price?: number | string | null; quantity?: number | string | null }>;
  productTotals: Array<number | string | null | undefined>;
  currency?: string | null;
}): number {
  const currency = input.currency ?? undefined;
  let subtotal = 0;
  for (const price of input.servicePrices) {
    subtotal = addMoney(subtotal, Number(price) || 0, currency);
  }
  for (const addon of input.addons) {
    const qty = Math.max(1, Math.floor(Number(addon.quantity) || 1));
    subtotal = addMoney(subtotal, multiplyMoney(Number(addon.price) || 0, qty, currency), currency);
  }
  for (const total of input.productTotals) {
    subtotal = addMoney(subtotal, Number(total) || 0, currency);
  }
  return roundCurrency(subtotal, currency);
}

function roundedPercentFee(base: number, percentage: number, currency?: string): number {
  return roundCurrency((Math.max(0, base) * Math.max(0, percentage)) / 100, currency);
}

function feesMatch(actual: number, expected: number): boolean {
  return Math.abs(actual - expected) <= 0.01;
}

/**
 * Platform fee after the subtotal changes. Keeps the same base the stored fee
 * already used (full subtotal, after discounts, or after discounts plus travel)
 * so the booking fee trigger still accepts the row.
 */
export function serviceFeeForUpdatedSubtotal(input: {
  previousSubtotal: number;
  nextSubtotal: number;
  discountAmount: number;
  promotionDiscountAmount: number;
  membershipDiscountAmount: number;
  loyaltyDiscountAmount: number;
  travelFee: number;
  percentage: number;
  currentFeeAmount: number;
  currency?: string | null;
}): number {
  const currency = input.currency ?? undefined;
  const percentage = Number(input.percentage) || 0;
  const currentFee = Math.max(0, Number(input.currentFeeAmount) || 0);
  if (percentage <= 0) return currentFee;

  const discounts =
    Math.max(0, Number(input.discountAmount) || 0) +
    Math.max(0, Number(input.promotionDiscountAmount) || 0) +
    Math.max(0, Number(input.membershipDiscountAmount) || 0) +
    Math.max(0, Number(input.loyaltyDiscountAmount) || 0);
  const travel = Math.max(0, Number(input.travelFee) || 0);
  const previousSubtotal = Math.max(0, Number(input.previousSubtotal) || 0);
  const nextSubtotal = Math.max(0, Number(input.nextSubtotal) || 0);
  const previousAfterDiscounts = Math.max(0, subtractMoney(previousSubtotal, discounts, currency));
  const nextAfterDiscounts = Math.max(0, subtractMoney(nextSubtotal, discounts, currency));

  if (feesMatch(currentFee, roundedPercentFee(previousSubtotal, percentage, currency))) {
    return roundedPercentFee(nextSubtotal, percentage, currency);
  }
  if (feesMatch(currentFee, roundedPercentFee(addMoney(previousAfterDiscounts, travel, currency), percentage, currency))) {
    return roundedPercentFee(addMoney(nextAfterDiscounts, travel, currency), percentage, currency);
  }
  return roundedPercentFee(nextAfterDiscounts, percentage, currency);
}

/**
 * A product added after checkout keeps the platform fee already charged on the
 * online payment. Cash or card then collects only the new retail balance.
 * The percentage is cleared when that historical fee no longer matches the
 * larger subtotal, which is what the booking fee check requires.
 */
export function platformFeeKeptOnRetailAdd(input: {
  currentFeeAmount: number;
  currentPercentage: number;
  nextSubtotal: number;
  discountAmount: number;
  promotionDiscountAmount: number;
  membershipDiscountAmount: number;
  loyaltyDiscountAmount: number;
  travelFee: number;
  currency?: string | null;
}): { feeAmount: number; percentage: number } {
  const currency = input.currency ?? undefined;
  const fee = Math.max(0, Number(input.currentFeeAmount) || 0);
  const percentage = Math.max(0, Number(input.currentPercentage) || 0);
  if (percentage <= 0) return { feeAmount: fee, percentage: 0 };

  const discounts =
    Math.max(0, Number(input.discountAmount) || 0) +
    Math.max(0, Number(input.promotionDiscountAmount) || 0) +
    Math.max(0, Number(input.membershipDiscountAmount) || 0) +
    Math.max(0, Number(input.loyaltyDiscountAmount) || 0);
  const travel = Math.max(0, Number(input.travelFee) || 0);
  const nextSubtotal = Math.max(0, Number(input.nextSubtotal) || 0);
  const afterDiscounts = Math.max(0, subtractMoney(nextSubtotal, discounts, currency));
  const stillMatches =
    feesMatch(fee, roundedPercentFee(nextSubtotal, percentage, currency)) ||
    feesMatch(fee, roundedPercentFee(afterDiscounts, percentage, currency)) ||
    feesMatch(fee, roundedPercentFee(addMoney(afterDiscounts, travel, currency), percentage, currency));
  if (stillMatches) return { feeAmount: fee, percentage };
  return { feeAmount: fee, percentage: 0 };
}

/**
 * Payment status after the booking total changes. Coverage is money already
 * collected minus refunds. A retail add that pushes the total past that
 * coverage becomes partially paid.
 */
export function paymentStatusAfterBookingTotal(input: {
  totalAmount: number;
  totalPaid: number;
  totalRefunded: number;
  currentStatus?: string | null;
}): string {
  const current = String(input.currentStatus ?? "").toLowerCase();
  if (current === "refunded" || current === "failed") return current;
  const paid = Math.max(0, Number(input.totalPaid) || 0);
  const refunded = Math.max(0, Number(input.totalRefunded) || 0);
  const coverage = Math.max(0, subtractMoney(paid, refunded));
  const total = Math.max(0, Number(input.totalAmount) || 0);
  if (coverage <= 0.009) return "pending";
  if (refunded + 0.009 >= paid && paid > 0) return "refunded";
  if (coverage + 0.01 >= total) {
    return refunded > 0.009 ? "partially_refunded" : "paid";
  }
  return "partially_paid";
}
