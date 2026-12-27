import { describe, expect, it } from "vitest";
import { computeDepositDue, computeDepositDueAt, isAwaitingDeposit } from "./deposit";

describe("computeDepositDue", () => {
  it("returns 0 when not a deposit booking", () => {
    expect(
      computeDepositDue({
        paymentOption: "full",
        depositRequired: true,
        depositAmount: 100,
        covered: 0,
        outstanding: 500,
      }),
    ).toBe(0);
  });

  it("returns remaining deposit capped by outstanding", () => {
    expect(
      computeDepositDue({
        paymentOption: "deposit",
        depositRequired: true,
        depositAmount: 300,
        covered: 50,
        outstanding: 200,
        currency: "ZAR",
      }),
    ).toBe(200);
  });

  it("returns 0 when deposit fully covered", () => {
    expect(
      computeDepositDue({
        paymentOption: "deposit",
        depositRequired: true,
        depositAmount: 100,
        covered: 100,
        outstanding: 400,
      }),
    ).toBe(0);
  });
});

describe("isAwaitingDeposit", () => {
  it("is true only for pending with due date", () => {
    expect(isAwaitingDeposit({ status: "pending", deposit_due_at: "2026-01-01T00:00:00Z" })).toBe(true);
    expect(isAwaitingDeposit({ status: "confirmed", deposit_due_at: "2026-01-01T00:00:00Z" })).toBe(false);
    expect(isAwaitingDeposit({ status: "pending", deposit_due_at: null })).toBe(false);
  });
});

describe("computeDepositDueAt", () => {
  it("returns null when visit is too soon", () => {
    const now = new Date("2026-06-01T10:00:00Z");
    const scheduledAt = new Date("2026-06-01T11:00:00Z");
    expect(computeDepositDueAt({ now, scheduledAt, holdHours: 24 })).toBeNull();
  });

  it("caps due at two hours before visit", () => {
    const now = new Date("2026-06-01T10:00:00Z");
    const scheduledAt = new Date("2026-06-03T14:00:00Z");
    const due = computeDepositDueAt({ now, scheduledAt, holdHours: 72 });
    expect(due).not.toBeNull();
    expect(due!.getTime()).toBe(new Date("2026-06-03T12:00:00Z").getTime());
  });
});