import { subtractMoney } from "@beautonomi/utils";

export type DueBeforeVisit = "nothing" | "deposit" | "full";
export type CollectHow = "link" | "card_machine" | "received_cash" | "received_card";

export type CreatePaymentPlanResult = {
  paymentMethod: string;
  paymentOption: "deposit" | "full";
  dueNow: number;
  dueAtVisit: number;
  holdUntilDeposit: boolean;
};

export function resolveCreatePaymentPlan(i: {
  due: DueBeforeVisit;
  how: CollectHow | null;
  total: number;
  depositAmount: number;
  terminalMethod: "paycloud_terminal" | "yoco_pos" | "paystack_terminal" | null;
  canHold: boolean;
  currency: string;
}): CreatePaymentPlanResult {
  const dueNow =
    i.due === "nothing" ? 0 : i.due === "full" ? i.total : Math.min(i.depositAmount, i.total);
  const paymentMethod =
    i.due === "nothing"
      ? "pay_later"
      : i.how === "link"
        ? "payment_link"
        : i.how === "received_cash"
          ? "cash"
          : i.how === "received_card"
            ? "card"
            : i.terminalMethod;
  const received = paymentMethod === "cash" || paymentMethod === "card";
  return {
    paymentMethod: paymentMethod ?? "pay_later",
    paymentOption: i.due === "deposit" ? "deposit" : "full",
    dueNow,
    dueAtVisit: subtractMoney(i.total, dueNow, i.currency),
    holdUntilDeposit: i.due === "deposit" && !received && i.canHold,
  };
}

export function terminalMethodFromPaymentMethod(
  paymentMethod: string,
): "paycloud_terminal" | "yoco_pos" | "paystack_terminal" | null {
  if (paymentMethod === "paycloud_terminal") return "paycloud_terminal";
  if (paymentMethod === "yoco_pos") return "yoco_pos";
  if (paymentMethod === "paystack_terminal") return "paystack_terminal";
  return null;
}

export function collectHowFromLegacyPayment(
  paymentMethod: string,
): CollectHow | null {
  if (paymentMethod === "payment_link") return "link";
  if (paymentMethod === "cash") return "received_cash";
  if (paymentMethod === "card") return "received_card";
  if (
    paymentMethod === "yoco_pos" ||
    paymentMethod === "paycloud_terminal" ||
    paymentMethod === "paystack_terminal"
  ) {
    return "card_machine";
  }
  return null;
}