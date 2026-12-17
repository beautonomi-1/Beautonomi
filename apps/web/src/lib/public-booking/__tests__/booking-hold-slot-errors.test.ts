import { describe, expect, it } from "vitest";
import {
  bookingHoldSlotUnavailableResponse,
  GENERIC_SLOT_UNAVAILABLE_MESSAGE,
} from "../booking-hold-slot-errors";
import { getBookingHoldFailureMessage } from "../booking-hold-slot-messages";

describe("bookingHoldSlotUnavailableResponse", () => {
  it("returns generic message with slot_error_code in details", async () => {
    const res = bookingHoldSlotUnavailableResponse("NO_STAFF_AVAILABLE");
    expect(res.status).toBe(409);
    const json = await res.json();
    expect(json.error?.message).toBe(GENERIC_SLOT_UNAVAILABLE_MESSAGE);
    expect(json.error?.code).toBe("CONFLICT");
    expect(json.error?.details?.slot_error_code).toBe("NO_STAFF_AVAILABLE");
  });
});

describe("getBookingHoldFailureMessage", () => {
  it("returns server message for SALON_NOT_OFFERED", () => {
    const msg = getBookingHoldFailureMessage({
      code: "SALON_NOT_OFFERED",
      message: "Choose a house call instead.",
    });
    expect(msg).toBe("Choose a house call instead.");
  });
});
