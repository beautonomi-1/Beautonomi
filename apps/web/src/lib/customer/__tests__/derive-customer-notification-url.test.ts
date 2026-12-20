import { describe, expect, it } from "vitest";
import { deriveCustomerNotificationHref } from "../derive-customer-notification-url";

const BOOKING_ID = "11111111-1111-4111-8111-111111111111";

describe("deriveCustomerNotificationHref", () => {
  it("keeps refund and charge deep-link query params", () => {
    expect(
      deriveCustomerNotificationHref({
        type: "refund_processed",
        action_url: `/account-settings/bookings/${BOOKING_ID}?focus=refund`,
        data: { booking_id: BOOKING_ID },
      }),
    ).toBe(`/account-settings/bookings/${BOOKING_ID}?focus=refund`);

    expect(
      deriveCustomerNotificationHref({
        type: "additional_charge",
        action_url: `/bookings/${BOOKING_ID}?focus=charge&charge_id=${BOOKING_ID}`,
      }),
    ).toBe(`/account-settings/bookings/${BOOKING_ID}?focus=charge&charge_id=${BOOKING_ID}`);
  });
});
