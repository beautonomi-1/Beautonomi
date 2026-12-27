import { addMoney, computeDepositDue, subtractMoney } from "@beautonomi/utils";

/** Keys merged into `booking_payments.payment_provider_data` when a charge settles a deposit. */
export function depositSettlementProviderData(booking: {
  payment_option?: string | null;
  deposit_required?: boolean | null;
  deposit_amount?: number | null;
  total_amount?: number | null;
  total_paid?: number | null;
  total_refunded?: number | null;
  wallet_amount?: number | null;
  gift_card_amount?: number | null;
  currency?: string | null;
  payment_status?: string | null;
}, paymentAmount: number): Record<string, unknown> | null {
  const currency = booking.currency ?? undefined;
  const totalAmount = Number(booking.total_amount ?? 0);
  const totalPaid = Number(booking.total_paid ?? 0);
  const totalRefunded = Number(booking.total_refunded ?? 0);
  const walletAmount = Number(booking.wallet_amount ?? 0);
  const giftCardAmount = Number(booking.gift_card_amount ?? 0);
  const effectivePaid = Math.max(0, subtractMoney(totalPaid, totalRefunded, currency));
  const walletGiftCoverage = addMoney(walletAmount, giftCardAmount, currency);
  const covered = Math.max(effectivePaid, walletGiftCoverage);
  const outstanding = Math.max(0, subtractMoney(totalAmount, covered, currency));

  const depositStillDue = computeDepositDue({
    paymentOption: booking.payment_option,
    depositRequired: booking.deposit_required,
    depositAmount: booking.deposit_amount,
    covered,
    outstanding,
    currency,
  });
  if (depositStillDue <= 0.01) return null;
  const amount = Math.max(0, Number(paymentAmount) || 0);
  if (amount > depositStillDue + 0.02) return null;

  return {
    requires_deposit: true,
    payment_option: "deposit",
    deposit_amount: Number(booking.deposit_amount ?? 0),
  };
}

export function isDepositFromPendingPaymentMetadata(
  pending: Record<string, unknown> | null | undefined,
): boolean {
  if (!pending) return false;
  const meta =
    pending.metadata && typeof pending.metadata === "object" && !Array.isArray(pending.metadata)
      ? (pending.metadata as Record<string, unknown>)
      : {};
  if (meta.is_deposit === true) return true;
  if (meta.amount_type === "deposit") return true;
  const paymentOption = String(meta.payment_option ?? "full");
  const requiresDeposit = Boolean(meta.requires_deposit);
  return requiresDeposit && paymentOption === "deposit";
}