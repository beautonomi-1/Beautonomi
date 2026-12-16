/**
 * Who holds each product-order tender, and how much of a cancel/refund
 * the platform may put back on the customer wallet.
 *
 * Platform-held (payoutable, refundable by Beautonomi): Paystack, Stripe,
 * Flutterwave, wallet, gift card.
 * Provider-collected (provider already has the cash): cash, card-on-delivery,
 * Yoco, PayCloud, EFT, manual. Cancelling those must not create a platform
 * wallet liability for money the platform never received.
 */
import { subtractMoney, roundCurrency } from "@beautonomi/utils";

export const PLATFORM_HELD_PRODUCT_PAYMENT_METHODS = [
  "paystack",
  "stripe",
  "flutterwave",
  "wallet",
  "gift_card",
] as const;

const PROVIDER_COLLECTED_PRODUCT_METHODS = new Set([
  "cash",
  "yoco",
  "paycloud",
  "card_on_delivery",
  "bank_transfer",
  "manual",
  "other",
  "eft",
]);

function tenderCurrency(currency?: string | null): string | undefined {
  const code = String(currency ?? "").trim().toUpperCase();
  return /^[A-Z]{3}$/.test(code) ? code : undefined;
}

export function roundProductOrderMoney(n: number, currency?: string | null): number {
  return roundCurrency(n, tenderCurrency(currency));
}

function num(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

export type ProductOrderTenderInput = {
  total_amount?: number | string | null;
  wallet_amount?: number | string | null;
  gift_card_amount?: number | string | null;
  payment_method?: string | null;
  currency?: string | null;
};

export function productOrderPaymentMethod(order: ProductOrderTenderInput): string {
  return String(order.payment_method ?? "").trim().toLowerCase();
}

export function isProviderCollectedProductMethod(method: string | null | undefined): boolean {
  return PROVIDER_COLLECTED_PRODUCT_METHODS.has(String(method ?? "").trim().toLowerCase());
}

/**
 * In-person cash refund is safe only when the provider already holds the till.
 * Paystack, Stripe, Flutterwave, wallet, gift card, and card go back through
 * store credit so the gateway and wallet legs are reversed. A blank method
 * is treated the same way: cash is not offered until a till tender is stamped.
 */
export function allowsInPersonProductOrderRefund(order: ProductOrderTenderInput): boolean {
  return isProviderCollectedProductMethod(productOrderPaymentMethod(order));
}

export function productOrderTenderSplit(order: ProductOrderTenderInput): {
  total: number;
  wallet: number;
  gift: number;
  /** Card/gateway or in-person remainder after wallet and gift card. */
  remainder: number;
} {
  const currency = tenderCurrency(order.currency);
  const total = roundProductOrderMoney(Math.max(0, num(order.total_amount)), currency);
  const gift = roundProductOrderMoney(Math.min(total, Math.max(0, num(order.gift_card_amount))), currency);
  const wallet = roundProductOrderMoney(
    Math.min(Math.max(0, num(order.wallet_amount)), Math.max(0, subtractMoney(total, gift, currency))),
    currency,
  );
  const remainder = roundProductOrderMoney(
    Math.max(0, subtractMoney(subtractMoney(total, gift, currency), wallet, currency)),
    currency,
  );
  return { total, wallet, gift, remainder };
}

/**
 * Cash handed back from the till. Store credit stays in the drawer; the
 * platform records that as a wallet liability instead.
 * Only a provider-collected refund method (cash, Yoco, PayCloud, EFT) reduces the till.
 */
export function productOrderTillRefundAmount(
  order: ProductOrderTenderInput & {
    refunded_amount?: number | string | null;
    refund_method?: string | null;
  },
): number {
  const currency = tenderCurrency(order.currency);
  const refunded = roundProductOrderMoney(Math.max(0, num(order.refunded_amount)), currency);
  if (refunded <= 0) return 0;
  if (!isProviderCollectedProductMethod(order.refund_method)) return 0;
  const remainder = productOrderTenderSplit(order).remainder;
  return roundProductOrderMoney(Math.min(remainder, refunded), currency);
}

/** Bill amount still kept after any refund, cash or store credit. */
export function productOrderKeptAmount(
  order: ProductOrderTenderInput & { refunded_amount?: number | string | null },
): number {
  const currency = tenderCurrency(order.currency);
  const total = roundProductOrderMoney(Math.max(0, num(order.total_amount)), currency);
  const refunded = roundProductOrderMoney(Math.min(total, Math.max(0, num(order.refunded_amount))), currency);
  return roundProductOrderMoney(Math.max(0, subtractMoney(total, refunded, currency)), currency);
}

/** Wallet gets the gift only when nothing is left on the card to restore. */
export function productOrderCancelIncludesGiftInWallet(
  voidResult: "restored" | "missing" | "failed",
): boolean {
  return voidResult === "missing";
}

/**
 * Wallet credit when a *paid* order is cancelled.
 * - Provider-collected: only the wallet leg the platform already debited.
 * - Gateway / wallet / gift / unknown: everything not already returned on the
 *   card. A failed gateway refund (`onlineRefundedAmount` 0) falls back to wallet.
 * Gift card is excluded here. The caller restores it onto the card and adds it
 * only when `productOrderCancelIncludesGiftInWallet` is true.
 */
export function computeProductOrderCancelWalletCredit(
  order: ProductOrderTenderInput,
  onlineRefundedAmount = 0,
): number {
  const currency = tenderCurrency(order.currency);
  const { total, wallet, gift } = productOrderTenderSplit(order);
  const onlineRefunded = roundProductOrderMoney(Math.max(0, onlineRefundedAmount), currency);
  if (isProviderCollectedProductMethod(productOrderPaymentMethod(order))) {
    return wallet;
  }
  const afterGift = roundProductOrderMoney(Math.max(0, subtractMoney(total, gift, currency)), currency);
  return roundProductOrderMoney(Math.max(0, subtractMoney(afterGift, onlineRefunded, currency)), currency);
}

/** Cash/terminal still in the provider's till after a platform cancel. */
export function computeInPersonProductOrderRefundDue(
  order: ProductOrderTenderInput,
): number {
  if (!isProviderCollectedProductMethod(productOrderPaymentMethod(order))) return 0;
  return productOrderTenderSplit(order).remainder;
}

/**
 * Store-credit on a provider-collected order creates a new platform wallet
 * liability. Claw the provider for that full credit (their till kept the cash).
 * Gateway orders are clawed from the capture rows instead — return 0 here.
 */
export function computeProviderCollectedStoreCreditClawback(
  order: ProductOrderTenderInput,
  walletCreditIssued: number,
): number {
  if (!isProviderCollectedProductMethod(productOrderPaymentMethod(order))) return 0;
  return roundProductOrderMoney(Math.max(0, walletCreditIssued), tenderCurrency(order.currency));
}

/**
 * Amount the provider actually collected in person. Wallet and gift card were
 * already taken by the platform at checkout and must not be recorded again as cash.
 */
export function computeInPersonCollectibleAmount(order: ProductOrderTenderInput): number {
  const { total, remainder } = productOrderTenderSplit(order);
  if (remainder > 0) return remainder;
  const hasSplit = num(order.wallet_amount) > 0 || num(order.gift_card_amount) > 0;
  return hasSplit ? 0 : total;
}

/**
 * Amount a screen may charge. Uses the server remainder after card payments
 * already recorded. A null value means that remainder could not be loaded, so
 * nothing is charged.
 */
export function displayedProductOrderAmountStillDue(
  order: ProductOrderTenderInput & { amount_still_due?: number | null },
): number {
  if (typeof order.amount_still_due === "number" && Number.isFinite(order.amount_still_due)) {
    return Math.max(0, roundCurrency(order.amount_still_due, tenderCurrency(order.currency)));
  }
  if (order.amount_still_due === null) return 0;
  return computeInPersonCollectibleAmount(order);
}
