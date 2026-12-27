import { roundCurrency, addMoney, computeDepositDue } from "@beautonomi/utils";
/** Deposit-aware charge amount for a booking (shared web/mobile semantics). */
export function computePaycloudBookingChargeAmount(params: {
  outstanding: number;
  depositRequired?: boolean;
  depositAmount?: number | null;
  totalPaid?: number;
  unpaidAdditionalCharges?: number;
  /** Wallet and gift already reserved but not yet included in totalPaid. */
  pendingWalletGiftAmount?: number;
  currency?: string | null;
}): { chargeAmount: number; depositAmount: number | null; fullOutstanding: number } {
  const currency = params.currency ?? undefined;
  const fullOutstanding = roundCurrency(Math.max(0, Number(params.outstanding) || 0), currency);
  const totalPaid = Math.max(0, Number(params.totalPaid) || 0);
  const pendingWalletGift = Math.max(0, Number(params.pendingWalletGiftAmount) || 0);
  const depositCovered = addMoney(totalPaid, pendingWalletGift, currency);
  const configuredDeposit = Math.max(0, Number(params.depositAmount) || 0);
  const unpaidAdditional = Math.max(0, Number(params.unpaidAdditionalCharges) || 0);

  const depositStillDue =
    unpaidAdditional <= 0.01
      ? computeDepositDue({
          paymentOption: params.depositRequired ? "deposit" : "full",
          depositRequired: params.depositRequired,
          depositAmount: configuredDeposit,
          covered: depositCovered,
          outstanding: fullOutstanding,
          currency,
        })
      : 0;

  const depositAmount = depositStillDue > 0.01 ? roundCurrency(depositStillDue, currency) : null;

  const chargeAmount =
    depositAmount != null && depositAmount > 0.01 ? depositAmount : fullOutstanding;

  return { chargeAmount, depositAmount, fullOutstanding };
}

/** When a booking/group already has checkout tip, terminal collect must not add tip again. */
export function paycloudTipIncludedInChargeAmount(tipAmount: number | null | undefined): boolean {
  return Number(tipAmount ?? 0) > 0.01;
}
