import {
  bookingPaymentStatusLabel,
  customerPaymentDisplayLabel,
  customerStatusPillLabel,
} from "@/lib/customer-booking-display-labels";

describe("customerPaymentDisplayLabel", () => {
  const td = (key: string) => `T:${key}`;

  it("maps deposit partially_paid separately from generic partial", () => {
    expect(
      customerPaymentDisplayLabel(
        {
          paymentStatus: "partially_paid",
          depositRequired: true,
          paymentOption: "deposit",
        },
        td,
      ),
    ).toBe("T:depositPaid");
  });

  it("labels partially_refunded even when outstanding is zero", () => {
    expect(
      customerPaymentDisplayLabel(
        { paymentStatus: "partially_refunded", outstandingBalance: 0 },
        td,
      ),
    ).toBe("T:paymentStatusPartiallyRefunded");
  });

  it("maps cash pending to pay at appointment", () => {
    expect(
      customerPaymentDisplayLabel(
        { paymentStatus: "pending", paymentProvider: "cash" },
        td,
      ),
    ).toBe("T:payAtAppointment");
  });
});

describe("bookingPaymentStatusLabel", () => {
  it("maps failed variants", () => {
    const td = (key: string) => key;
    expect(bookingPaymentStatusLabel("failed", td)).toBe("paymentFailedLabel");
    expect(bookingPaymentStatusLabel("refunded", td)).toBe("paymentStatusRefunded");
  });
});

describe("customerStatusPillLabel", () => {
  const td = (key: string) => key;
  it("uses short pill keys for confirmed", () => {
    expect(customerStatusPillLabel("confirmed", "confirmed", td)).toBe("statusPillConfirmed");
  });

  it("labels a pending hold as awaiting deposit", () => {
    expect(
      customerStatusPillLabel("pending", "pending", td, "2026-12-25T10:00:00.000Z"),
    ).toBe("statusAwaitingDeposit");
  });
});
