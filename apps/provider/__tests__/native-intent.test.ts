import { redirectSystemPath } from "../app/+native-intent";

describe("provider redirectSystemPath", () => {
  it("maps /provider/bookings/{id} to booking detail preserving the query", () => {
    expect(
      redirectSystemPath({
        path: "https://beautonomi.com/provider/bookings/b1?charge_id=c1&collectPaycloud=1&collectYoco=1&action=collect",
        initial: true,
      }),
    ).toBe("/(app)/(tabs)/more/bookings/b1?charge_id=c1&collectPaycloud=1&collectYoco=1&action=collect");
  });

  it("does not treat the bookings list or deeper booking paths as booking detail", () => {
    expect(
      redirectSystemPath({ path: "https://beautonomi.com/provider/bookings?status=close_out", initial: true }),
    ).toBe("https://beautonomi.com/provider/bookings?status=close_out");
    expect(
      redirectSystemPath({
        path: "https://beautonomi.com/provider/bookings/b1/terminal-payment-return?reference=r1",
        initial: true,
      }),
    ).toBe("/(app)/(tabs)/more/terminal-payment-return?reference=r1");
  });

  it("keeps ads and subscription payment returns", () => {
    expect(
      redirectSystemPath({ path: "https://beautonomi.com/provider/settings/ads/payment-return?reference=r", initial: true }),
    ).toBe("/(app)/(tabs)/more/settings/ads-payment-return?reference=r");
    expect(
      redirectSystemPath({ path: "https://beautonomi.com/provider/subscription?payment_success=true", initial: true }),
    ).toBe("/(app)/(tabs)/more/settings/subscription-payment-return?payment_success=true");
  });
});
