import { describe, expect, it } from "vitest";
import { toWaitlistAppStatus } from "@/lib/waitlist/waitlist-app-status";

describe("toWaitlistAppStatus", () => {
  it("keeps a held appointment booked after the preferred day", () => {
    expect(toWaitlistAppStatus("booked", "2026-06-01", "2026-06-10")).toBe("booked");
  });

  it("expires a waiting row once the preferred day has passed", () => {
    expect(toWaitlistAppStatus("waiting", "2026-06-01", "2026-06-10")).toBe("expired");
  });

  it("leaves a future waiting row waiting", () => {
    expect(toWaitlistAppStatus("waiting", "2026-06-20", "2026-06-10")).toBe("waiting");
  });
});
