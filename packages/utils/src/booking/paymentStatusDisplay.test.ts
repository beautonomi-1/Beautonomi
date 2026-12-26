import { describe, expect, it } from "vitest";
import {
  getBookingLifecycleDisplay,
  getBookingPaymentDisplay,
  resolveEffectiveBookingLifecycleStatus,
} from "./paymentStatusDisplay";

describe("resolveEffectiveBookingLifecycleStatus", () => {
  it("treats pending_payment + paid as pending (awaiting provider confirmation)", () => {
    expect(
      resolveEffectiveBookingLifecycleStatus({
        status: "pending_payment",
        paymentStatus: "paid",
      }),
    ).toBe("pending");
  });

  it("treats pending_payment + partially_paid as pending", () => {
    expect(
      resolveEffectiveBookingLifecycleStatus({
        status: "pending_payment",
        paymentStatus: "partially_paid",
      }),
    ).toBe("pending");
  });

  it("treats pending_payment with outstanding_balance=0 as pending even when payment_status is stale", () => {
    expect(
      resolveEffectiveBookingLifecycleStatus({
        status: "pending_payment",
        paymentStatus: "pending",
        outstandingBalance: 0,
      }),
    ).toBe("pending");
  });

  it("keeps pending_payment when payment is not settled", () => {
    expect(
      resolveEffectiveBookingLifecycleStatus({
        status: "pending_payment",
        paymentStatus: "pending",
        outstandingBalance: 100,
      }),
    ).toBe("pending_payment");
  });

  it("does not modify other statuses", () => {
    expect(resolveEffectiveBookingLifecycleStatus({ status: "confirmed" })).toBe("confirmed");
    expect(resolveEffectiveBookingLifecycleStatus({ status: "cancelled" })).toBe("cancelled");
    expect(resolveEffectiveBookingLifecycleStatus({ status: "in_progress" })).toBe("in_progress");
  });
});

describe("getBookingLifecycleDisplay with payment context", () => {
  it("shows 'Awaiting provider confirmation' for stuck pending_payment + paid (data-drift safety)", () => {
    const lifecycle = getBookingLifecycleDisplay({
      status: "pending_payment",
      paymentStatus: "paid",
      providerName: "Bantu",
    });
    expect(lifecycle.label).toBe("Awaiting provider confirmation");
    expect(lifecycle.isAwaitingProviderConfirmation).toBe(true);
    expect(lifecycle.isPaymentInProgress).toBe(false);
  });

  it("preserves 'Payment pending' for genuine pending_payment with no payment context", () => {
    const lifecycle = getBookingLifecycleDisplay({ status: "pending_payment" });
    expect(lifecycle.label).toBe("Payment pending");
    expect(lifecycle.isPaymentInProgress).toBe(true);
  });

  it("shows 'Awaiting deposit' when a pending booking still has a deposit deadline", () => {
    const lifecycle = getBookingLifecycleDisplay({
      status: "pending",
      providerName: "Bantu",
      depositDueAt: "2026-12-25T10:00:00.000Z",
    });
    expect(lifecycle.label).toBe("Awaiting deposit");
    expect(lifecycle.isPaymentInProgress).toBe(true);
    expect(lifecycle.isAwaitingProviderConfirmation).toBe(false);
  });

  it("does not keep 'Awaiting deposit' after the deposit is already covered", () => {
    const lifecycle = getBookingLifecycleDisplay({
      status: "pending",
      providerName: "Bantu",
      depositDueAt: "2026-12-25T10:00:00.000Z",
      depositStillDue: false,
    });
    expect(lifecycle.label).toBe("Awaiting provider confirmation");
  });
});

describe("booking payment and lifecycle display", () => {
  it("separates paid payment truth from pending provider confirmation", () => {
    const lifecycle = getBookingLifecycleDisplay({
      status: "pending",
      providerName: "Bantu",
    });
    const payment = getBookingPaymentDisplay({
      paymentStatus: "paid",
      outstandingBalance: 0,
    });

    expect(lifecycle.label).toBe("Awaiting provider confirmation");
    expect(lifecycle.isAwaitingProviderConfirmation).toBe(true);
    expect(payment.label).toBe("Paid in full");
    expect(payment.isPaymentSettled).toBe(true);
  });

  it("does not call a booking paid in full while a balance is still due", () => {
    const payment = getBookingPaymentDisplay({
      paymentStatus: "paid",
      outstandingBalance: 165,
    });

    expect(payment.label).toBe("Partially paid");
    expect(payment.isPaymentSettled).toBe(false);
  });

  it("does not treat a missing outstanding balance as paid", () => {
    const payment = getBookingPaymentDisplay({
      paymentStatus: "pending",
    });

    expect(payment.label).toBe("Payment pending");
    expect(payment.isPaymentPending).toBe(true);
  });

  it("labels deposit payments separately from full payments", () => {
    const payment = getBookingPaymentDisplay({
      paymentStatus: "partially_paid",
      paymentOption: "deposit",
      outstandingBalance: 100,
    });

    expect(payment.label).toBe("Deposit paid");
    expect(payment.isDepositPaid).toBe(true);
  });

  it("labels a failed charge as payment failed, not pending", () => {
    const payment = getBookingPaymentDisplay({
      paymentStatus: "failed",
      outstandingBalance: 250,
    });

    expect(payment.label).toBe("Payment failed");
    expect(payment.tone).toBe("danger");
    expect(payment.isPaymentSettled).toBe(false);
  });

  it("labels awaiting close-out from lifecycle_hint even when status is still confirmed", () => {
    const lifecycle = getBookingLifecycleDisplay({
      status: "confirmed",
      providerName: "Bantu",
      lifecycleHint: "awaiting_close_out",
    });
    expect(lifecycle.label).toBe("Waiting for salon to close out");
    expect(lifecycle.tone).toBe("warning");
  });

  it("partially_refunded is not settled and uses warning tone", () => {
    const payment = getBookingPaymentDisplay({
      paymentStatus: "partially_refunded",
      outstandingBalance: 0,
    });
    expect(payment.label).toBe("Partially refunded");
    expect(payment.isPaymentSettled).toBe(false);
    expect(payment.isPartiallyRefunded).toBe(true);
    expect(payment.tone).toBe("warning");
  });
});
