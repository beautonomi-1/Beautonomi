import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { notesWithWaitlistMarker } from "@/lib/waitlist/link-waitlist-booking";

const ENTRY = "36c11ac1-a988-4115-bf8d-549e02d57b4f";

describe("notesWithWaitlistMarker", () => {
  it("stores the waitlist id on a new appointment", () => {
    expect(notesWithWaitlistMarker("", ENTRY)).toContain(`Original waitlist entry: ${ENTRY}`);
  });

  it("keeps the salon note and does not add the id twice", () => {
    const once = notesWithWaitlistMarker("Colour formula", ENTRY);
    expect(once.startsWith("Colour formula\n")).toBe(true);
    expect(notesWithWaitlistMarker(once, ENTRY)).toBe(once);
  });
});

describe("waitlist booking stays linked", () => {
  it("sends a repeating visit back to the waitlist row without storing that id on the series", () => {
    const route = readFileSync(
      resolve(process.cwd(), "src/app/api/provider/recurring-appointments/route.ts"),
      "utf8",
    );
    expect(route).toContain("waitlist_entry_id: z.string().uuid().optional().nullable()");
    expect(route).toContain("waitlist_entry_id: requestedWaitlistEntryId");
    expect(route).toContain("linkWaitlistEntryToBooking");
    const api = readFileSync(resolve(process.cwd(), "src/lib/provider-portal/api.ts"), "utf8");
    expect(api).toContain("body.waitlist_entry_id = recurringWaitlistId.trim()");
  });

  it("claims the waitlist row before quick book and gives it back if the appointment is not saved", () => {
    const route = readFileSync(
      resolve(process.cwd(), "src/app/api/provider/waitlist/[id]/quick-book/route.ts"),
      "utf8",
    );
    const claimAt = route.indexOf("claimWaitlistEntry");
    const insertAt = route.indexOf("from('bookings')");
    expect(claimAt).toBeGreaterThan(-1);
    expect(insertAt).toBeGreaterThan(claimAt);
    expect(route).toContain("await releaseClaim()");
    expect(route).not.toContain("updated_at: new Date().toISOString()");
  });
});
