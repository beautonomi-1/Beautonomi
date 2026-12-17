import { describe, expect, it } from "vitest";
import { waitlistSlotInstant } from "@/lib/waitlist/auto-booking";

describe("waitlistSlotInstant", () => {
  it("keeps a Johannesburg wall-clock slot on that clock", () => {
    const instant = waitlistSlotInstant("2026-06-10", "10:00", "Africa/Johannesburg");
    expect(instant.toISOString()).toBe("2026-06-10T08:00:00.000Z");
  });
});
