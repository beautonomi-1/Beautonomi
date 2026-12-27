import { describe, expect, it } from "vitest";
import { bookingDepositTravelFields } from "./booking-deposit-travel-fields";

describe("bookingDepositTravelFields", () => {
  it("maps deposit hold and travel override columns for provider booking APIs", () => {
    expect(
      bookingDepositTravelFields({
        deposit_due_at: "2026-12-25T10:00:00.000Z",
        deposit_amount: "150.50",
        deposit_required: true,
        payment_option: "deposit",
        travel_fee_quoted: "80",
        travel_fee_override_reason: "Client requested a custom fee",
        service_area_override: true,
        service_area_override_reason: "Regular client just outside radius",
      }),
    ).toEqual({
      deposit_due_at: "2026-12-25T10:00:00.000Z",
      deposit_amount: 150.5,
      deposit_required: true,
      payment_option: "deposit",
      travel_fee_quoted: 80,
      travel_fee_override_reason: "Client requested a custom fee",
      service_area_override: true,
      service_area_override_reason: "Regular client just outside radius",
    });
  });

  it("defaults missing columns so list and detail responses stay stable", () => {
    expect(bookingDepositTravelFields({})).toEqual({
      deposit_due_at: null,
      deposit_amount: null,
      deposit_required: false,
      payment_option: "full",
      travel_fee_quoted: null,
      travel_fee_override_reason: null,
      service_area_override: false,
      service_area_override_reason: null,
    });
  });
});
