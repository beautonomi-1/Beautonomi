import { redirectSystemPath } from "../../app/+native-intent";

describe("customer +native-intent payment returns", () => {
  it("maps checkout success to book/paystack with query", () => {
    const out = redirectSystemPath({
      path: "https://app.beautonomi.com/checkout/success?booking_id=b1&reference=r1&context=app",
      initial: true,
    });
    expect(out).toContain("/(app)/book/paystack");
    expect(out).toContain("reference=r1");
  });

  it("maps membership payment_type to membership-paystack", () => {
    const out = redirectSystemPath({
      path: "https://app.beautonomi.com/checkout/success?payment_type=membership&reference=r1&context=app",
      initial: true,
    });
    expect(out).toContain("/(app)/membership-paystack");
  });

  it("maps shop payment callback", () => {
    const out = redirectSystemPath({
      path: "https://app.beautonomi.com/shop/payment-callback?order_id=o1&context=app",
      initial: true,
    });
    expect(out).toBe("/(app)/shop/paystack?order_id=o1&context=app");
  });

  it("maps shop cancelled to shop/paystack", () => {
    const out = redirectSystemPath({
      path: "https://app.beautonomi.com/shop/cancelled?order_id=o1&context=app",
      initial: true,
    });
    expect(out).toContain("/(app)/shop/paystack");
  });

  it("maps wallet HTTPS cancel to wallet-return", () => {
    const out = redirectSystemPath({
      path: "https://app.beautonomi.com/account-settings/wallet?topup_cancelled=1&context=app",
      initial: true,
    });
    expect(out).toContain("/(app)/wallet-return");
  });

  it("adds cancelled=1 on checkout/cancelled App Link cold start", () => {
    const out = redirectSystemPath({
      path: "https://app.beautonomi.com/checkout/cancelled?booking_id=b1&context=app",
      initial: true,
    });
    expect(out).toContain("/(app)/book/paystack");
    expect(out).toContain("cancelled=1");
  });

  it("maps pay-remaining cancel on booking detail to book/paystack", () => {
    const out = redirectSystemPath({
      path: "https://app.beautonomi.com/account-settings/bookings/b9?pay_remaining_cancelled=1&context=app",
      initial: true,
    });
    expect(out).toContain("/(app)/book/paystack");
    expect(out).toContain("booking_id=b9");
    expect(out).toContain("cancelled=1");
  });

  it("maps gift card purchase cancelled", () => {
    const out = redirectSystemPath({
      path: "https://app.beautonomi.com/gift-card/purchase/cancelled?context=app",
      initial: true,
    });
    expect(out).toContain("/(app)/gift-card-return");
    expect(out).toContain("cancelled=1");
  });

  it("maps pay-additional to booking detail with charge focus", () => {
    const out = redirectSystemPath({
      path: "https://app.beautonomi.com/account-settings/bookings/b1/pay-additional/c1",
      initial: true,
    });
    expect(out).toBe("/(app)/booking-detail?id=b1&focus=additional_charge&charge_id=c1");
  });

  it("carries charge_cancelled=1 on pay-additional cancel returns", () => {
    const out = redirectSystemPath({
      path: "https://app.beautonomi.com/account-settings/bookings/b1/pay-additional/c1?charge_cancelled=1&context=app",
      initial: true,
    });
    expect(out).toBe(
      "/(app)/booking-detail?id=b1&focus=additional_charge&charge_id=c1&charge_cancelled=1",
    );
  });

  it("maps exact booking detail to booking-detail preserving focus params", () => {
    const out = redirectSystemPath({
      path: "https://app.beautonomi.com/account-settings/bookings/b2?focus=refund&charge_id=c2&utm=x",
      initial: true,
    });
    expect(out).toBe("/(app)/booking-detail?id=b2&focus=refund&charge_id=c2");
  });

  it("maps several-charges booking URL to additional charge focus", () => {
    const out = redirectSystemPath({
      path: "https://app.beautonomi.com/account-settings/bookings/b3?focus=additional_charge",
      initial: true,
    });
    expect(out).toBe("/(app)/booking-detail?id=b3&focus=additional_charge");
  });

  it("maps booking detail charge_cancelled to booking-detail (not the paystack return)", () => {
    const out = redirectSystemPath({
      path: "https://app.beautonomi.com/account-settings/bookings/b4?focus=additional_charge&charge_id=c4&charge_cancelled=1",
      initial: true,
    });
    expect(out).toBe(
      "/(app)/booking-detail?id=b4&focus=additional_charge&charge_id=c4&charge_cancelled=1",
    );
  });

  it("maps base balance /bookings/{id}/pay to booking-detail pay_remaining action", () => {
    const out = redirectSystemPath({
      path: "https://beautonomi.com/bookings/b5/pay",
      initial: true,
    });
    expect(out).toBe("/(app)/booking-detail?id=b5&action=pay_remaining");
  });

  it("keeps charge_id on booking payment-callback returns", () => {
    const out = redirectSystemPath({
      path: "https://app.beautonomi.com/account-settings/bookings/b6/payment-callback?charge_id=c6&reference=r6",
      initial: true,
    });
    expect(out).toContain("/(app)/book/paystack?");
    expect(out).toContain("charge_id=c6");
    expect(out).toContain("reference=r6");
    expect(out).toContain("booking_id=b6");
    expect(out).not.toContain("booking-detail");
  });

  it("maps customer:// deep link", () => {
    const out = redirectSystemPath({
      path: "customer://book/paystack?reference=abc",
      initial: false,
    });
    expect(out).toContain("/(app)/book/paystack");
    expect(out).toContain("reference=abc");
  });
});
