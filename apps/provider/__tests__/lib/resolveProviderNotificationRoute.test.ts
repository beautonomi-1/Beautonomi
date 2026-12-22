import { applyProviderNotificationRoute } from "@/lib/resolveProviderNotificationRoute";

describe("resolveProviderNotificationRoute", () => {
  const push = jest.fn();
  const router = { push } as unknown as import("expo-router").Router;

  beforeEach(() => {
    push.mockClear();
  });

  it("routes provider_new_message to chat thread", () => {
    const ok = applyProviderNotificationRoute(router, {
      template_key: "provider_new_message",
      conversation_id: "conv-123",
    });
    expect(ok).toBe(true);
    expect(push).toHaveBeenCalledWith({
      pathname: "/(app)/(tabs)/chats/[id]",
      params: { id: "conv-123" },
    });
  });

  it("routes product_order_placed to orders hub", () => {
    const ok = applyProviderNotificationRoute(router, {
      type: "product_order_placed",
      product_order_id: "order-abc",
    });
    expect(ok).toBe(true);
    expect(push).toHaveBeenCalledWith(
      "/(app)/(tabs)/more/orders-hub?order=order-abc",
    );
  });

  it("routes provider_new_message from action_url conversation query", () => {
    const ok = applyProviderNotificationRoute(router, {
      template_key: "provider_new_message",
      action_url: "/provider/messaging?conversation=conv-456",
    });
    expect(ok).toBe(true);
    expect(push).toHaveBeenCalledWith({
      pathname: "/(app)/(tabs)/chats/[id]",
      params: { id: "conv-456" },
    });
  });

  it("routes booking_confirmed with booking_id to booking detail", () => {
    const ok = applyProviderNotificationRoute(router, {
      template_key: "provider_booking_request",
      booking_id: "booking-99",
    });
    expect(ok).toBe(true);
    expect(push).toHaveBeenCalledWith({
      pathname: "/(app)/(tabs)/bookings/[id]",
      params: { id: "booking-99" },
    });
  });

  it("routes provider_closeout_reminder to the close-out queue", () => {
    const ok = applyProviderNotificationRoute(router, {
      template_key: "provider_closeout_reminder",
      action_url: "/provider/bookings?filter=close_out",
    });
    expect(ok).toBe(true);
    expect(push).toHaveBeenCalledWith("/(app)/(tabs)/more/bookings?status=close_out");
  });

  it("routes close-out status query without template key", () => {
    const ok = applyProviderNotificationRoute(router, {
      action_url: "/provider/bookings?status=close_out",
    });
    expect(ok).toBe(true);
    expect(push).toHaveBeenCalledWith("/(app)/(tabs)/more/bookings?status=close_out");
  });

  it("opens my earnings from a pay-run notification", () => {
    const ok = applyProviderNotificationRoute(router, {
      type: "system",
      action_url: "/provider/team/my-earnings",
    });
    expect(ok).toBe(true);
    expect(push).toHaveBeenCalledWith("/(app)/(tabs)/more/team-pay?tab=my-earnings");
  });

  it("routes an ads payment push to ads settings", () => {
    const ok = applyProviderNotificationRoute(router, {
      type: "ads_payment_confirmed",
      action_url: "/provider/settings/ads",
    });
    expect(ok).toBe(true);
    expect(push).toHaveBeenCalledWith("/(app)/(tabs)/more/settings/ads");
  });

  it("routes a subscription reminder push to subscription settings", () => {
    const ok = applyProviderNotificationRoute(router, {
      type: "subscription_expiring",
      action_url: "/settings/subscription",
    });
    expect(ok).toBe(true);
    expect(push).toHaveBeenCalledWith("/(app)/(tabs)/more/settings/subscription");
  });

  it("opens the booking for payment_received with booking_id", () => {
    const ok = applyProviderNotificationRoute(router, {
      type: "payment_received",
      booking_id: "booking-pay-1",
    });
    expect(ok).toBe(true);
    expect(push).toHaveBeenCalledWith({
      pathname: "/(app)/(tabs)/bookings/[id]",
      params: { id: "booking-pay-1" },
    });
  });

  it("keeps payout-style payment_received without booking_id on More", () => {
    const ok = applyProviderNotificationRoute(router, { type: "payment_received" });
    expect(ok).toBe(true);
    expect(push).toHaveBeenCalledWith("/(app)/(tabs)/more");
  });

  it("keeps provider payout template notices on More", () => {
    const ok = applyProviderNotificationRoute(router, {
      template_key: "provider_payout_sent",
      type: "payment_received",
      booking_id: "booking-payout",
    });
    expect(ok).toBe(true);
    expect(push).toHaveBeenCalledWith("/(app)/(tabs)/more");
  });

  it.each([
    "additional_charge_paid",
    "additional_payment_approved",
    "additional_payment_rejected",
    "staff_refund_issued",
  ])("opens the booking with charge_id for %s", (type) => {
    const ok = applyProviderNotificationRoute(router, {
      type,
      booking_id: "booking-charge-1",
      charge_id: "charge-1",
    });
    expect(ok).toBe(true);
    expect(push).toHaveBeenCalledWith({
      pathname: "/(app)/(tabs)/bookings/[id]",
      params: { id: "booking-charge-1", charge_id: "charge-1" },
    });
  });

  it("reads charge_id from action_url when data omits it", () => {
    const ok = applyProviderNotificationRoute(router, {
      template_key: "additional_charge_paid",
      booking_id: "booking-charge-2",
      action_url: "/provider/bookings/booking-charge-2?charge_id=charge-2",
    });
    expect(ok).toBe(true);
    expect(push).toHaveBeenCalledWith({
      pathname: "/(app)/(tabs)/bookings/[id]",
      params: { id: "booking-charge-2", charge_id: "charge-2" },
    });
  });

  it("returns false for unknown types", () => {
    const ok = applyProviderNotificationRoute(router, { type: "unknown_event_type" });
    expect(ok).toBe(false);
  });
});
