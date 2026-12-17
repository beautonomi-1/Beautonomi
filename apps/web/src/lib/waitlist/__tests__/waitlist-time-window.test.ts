import { describe, expect, it } from "vitest";
import { waitlistWindowAllowsTime } from "@/lib/waitlist/waitlist-time-window";

describe("waitlistWindowAllowsTime", () => {
  it("keeps a freed time inside the range the client saved", () => {
    expect(waitlistWindowAllowsTime("10:00", "11:00", "10:00")).toBe(true);
    expect(waitlistWindowAllowsTime("10:00", "11:00", "11:00")).toBe(true);
    expect(waitlistWindowAllowsTime("10:00", "11:00", "16:00")).toBe(false);
  });

  it("treats a start with no end as that exact time", () => {
    expect(waitlistWindowAllowsTime("14:00", null, "14:00")).toBe(true);
    expect(waitlistWindowAllowsTime("14:00:00", "", "14:15")).toBe(false);
  });

  it("allows any time when the client did not set one", () => {
    expect(waitlistWindowAllowsTime(null, null, "09:30")).toBe(true);
  });

  it("refuses a window that ends before it starts", () => {
    expect(waitlistWindowAllowsTime("18:00", "09:00", "18:00")).toBe(false);
  });
});
