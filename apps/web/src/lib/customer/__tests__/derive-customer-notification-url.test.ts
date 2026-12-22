import { describe, expect, it } from "vitest";
import { deriveCustomerNotificationHref } from "../derive-customer-notification-url";

const BOOKING_ID = "11111111-1111-4111-8111-111111111111";
const CHARGE_ID = "22222222-2222-4222-8222-222222222222";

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

  it("routes a charge request with charge_id to pay-additional", () => {
    expect(
      deriveCustomerNotificationHref({
        type: "additional_charge_requested",
        data: { booking_id: BOOKING_ID, charge_id: CHARGE_ID },
      }),
    ).toBe(`/account-settings/bookings/${BOOKING_ID}/pay-additional/${CHARGE_ID}`);
  });

  it("routes the enum fallback (payment_received + charge template) to pay-additional", () => {
    expect(
      deriveCustomerNotificationHref({
        type: "payment_received",
        data: { booking_id: BOOKING_ID, charge_id: CHARGE_ID, template_key: "additional_charge_requested" },
      }),
    ).toBe(`/account-settings/bookings/${BOOKING_ID}/pay-additional/${CHARGE_ID}`);
  });

  it("routes a charge request without charge_id to booking focus", () => {
    expect(
      deriveCustomerNotificationHref({
        type: "additional_charge_requested",
        data: { booking_id: BOOKING_ID },
      }),
    ).toBe(`/account-settings/bookings/${BOOKING_ID}?focus=additional_charge`);
  });

  it("keeps refund focus for a charge refund", () => {
    expect(
      deriveCustomerNotificationHref({
        type: "refund_processed",
        action_url: `/account-settings/bookings/${BOOKING_ID}?focus=refund&charge_id=${CHARGE_ID}`,
        data: { booking_id: BOOKING_ID, additional_charge_id: CHARGE_ID },
      }),
    ).toBe(`/account-settings/bookings/${BOOKING_ID}?focus=refund&charge_id=${CHARGE_ID}`);
  });

  it("keeps a charge-paid notice on booking details", () => {
    expect(
      deriveCustomerNotificationHref({
        type: "additional_charge_paid",
        action_url: `/account-settings/bookings/${BOOKING_ID}?focus=additional_charge&charge_id=${CHARGE_ID}`,
        data: { booking_id: BOOKING_ID, charge_id: CHARGE_ID },
      }),
    ).toBe(`/account-settings/bookings/${BOOKING_ID}?focus=additional_charge&charge_id=${CHARGE_ID}`);
  });

  it("keeps base payment links on /bookings/{id}/pay", () => {
    expect(
      deriveCustomerNotificationHref({
        type: "payment_link_sent",
        action_url: `https://www.beautonomi.com/bookings/${BOOKING_ID}/pay`,
        data: { booking_id: BOOKING_ID },
      }),
    ).toBe(`/bookings/${BOOKING_ID}/pay`);
  });

  it("routes a charge payment link to pay-additional", () => {
    expect(
      deriveCustomerNotificationHref({
        type: "payment_link_sent",
        action_url: `https://www.beautonomi.com/account-settings/bookings/${BOOKING_ID}/pay-additional/${CHARGE_ID}`,
        data: { booking_id: BOOKING_ID },
      }),
    ).toBe(`/account-settings/bookings/${BOOKING_ID}/pay-additional/${CHARGE_ID}`);
  });

  it("keeps ordinary booking notifications on booking details", () => {
    expect(
      deriveCustomerNotificationHref({
        type: "booking_confirmed",
        data: { booking_id: BOOKING_ID },
      }),
    ).toBe(`/account-settings/bookings/${BOOKING_ID}`);
  });
});
