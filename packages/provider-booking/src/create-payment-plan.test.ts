import { describe, expect, it } from "vitest";
import { resolveCreatePaymentPlan } from "./create-payment-plan";

describe("resolveCreatePaymentPlan", () => {
  it("maps nothing due to pay later without hold", () => {
    const plan = resolveCreatePaymentPlan({
      due: "nothing",
      how: null,
      total: 1000,
      depositAmount: 300,
      terminalMethod: null,
      canHold: true,
      currency: "ZAR",
    });
    expect(plan.paymentMethod).toBe("pay_later");
    expect(plan.dueNow).toBe(0);
    expect(plan.dueAtVisit).toBe(1000);
    expect(plan.holdUntilDeposit).toBe(false);
    expect(plan.paymentOption).toBe("full");
  });

  it("maps deposit link with hold", () => {
    const plan = resolveCreatePaymentPlan({
      due: "deposit",
      how: "link",
      total: 1000,
      depositAmount: 300,
      terminalMethod: null,
      canHold: true,
      currency: "ZAR",
    });
    expect(plan.paymentMethod).toBe("payment_link");
    expect(plan.dueNow).toBe(300);
    expect(plan.dueAtVisit).toBe(700);
    expect(plan.holdUntilDeposit).toBe(true);
    expect(plan.paymentOption).toBe("deposit");
  });

  it("does not hold when deposit already received", () => {
    const plan = resolveCreatePaymentPlan({
      due: "deposit",
      how: "received_cash",
      total: 1000,
      depositAmount: 300,
      terminalMethod: null,
      canHold: true,
      currency: "ZAR",
    });
    expect(plan.paymentMethod).toBe("cash");
    expect(plan.holdUntilDeposit).toBe(false);
  });

  it("does not hold walk-in or other bookings that cannot keep a deposit deadline", () => {
    const plan = resolveCreatePaymentPlan({
      due: "deposit",
      how: "link",
      total: 1000,
      depositAmount: 300,
      terminalMethod: null,
      canHold: false,
      currency: "ZAR",
    });
    expect(plan.holdUntilDeposit).toBe(false);
  });
});