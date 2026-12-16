import { describe, expect, it } from "vitest";
import {
  bookingIdByWaitlistEntry,
  nullableEqOr,
  waitlistBookingNotes,
  waitlistEntryIdFromBookingNotes,
} from "@/lib/waitlist/waitlist-match-filter";

const ENTRY = "36c11ac1-a988-4115-bf8d-549e02d57b4f";

describe("nullableEqOr", () => {
  it("matches any-staff rows and the cancelled staff member", () => {
    expect(nullableEqOr("staff_id", ENTRY)).toBe(
      `staff_id.is.null,staff_id.eq.${ENTRY}`,
    );
  });

  it("does not send eq.null when the cancelled booking has no staff", () => {
    expect(nullableEqOr("staff_id", null)).toBe("staff_id.is.null");
    expect(nullableEqOr("staff_id", undefined)).toBe("staff_id.is.null");
    expect(nullableEqOr("service_id", "")).toBe("service_id.is.null");
  });
});

describe("waitlist booking notes", () => {
  it("reads the held booking back from the note written at auto-book", () => {
    const notes = waitlistBookingNotes(ENTRY);
    expect(waitlistEntryIdFromBookingNotes(notes)).toBe(ENTRY);
    const linked = bookingIdByWaitlistEntry(
      [{ id: "booking-1", notes }, { id: "other", notes: "walk in" }],
      [ENTRY],
    );
    expect(linked.get(ENTRY)).toBe("booking-1");
  });

  it("opens the live appointment when an older visit from the same row was cancelled", () => {
    const notes = waitlistBookingNotes(ENTRY);
    const linked = bookingIdByWaitlistEntry(
      [
        { id: "old", notes, status: "cancelled", created_at: "2026-06-01T08:00:00.000Z" },
        { id: "live", notes, status: "pending", created_at: "2026-06-02T08:00:00.000Z" },
      ],
      [ENTRY],
    );
    expect(linked.get(ENTRY)).toBe("live");
  });
});
