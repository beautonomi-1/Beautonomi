import { describe, expect, it } from "vitest";
import { fillWaitlistTemplate } from "@/lib/waitlist/notify-guest";

describe("fillWaitlistTemplate", () => {
  it("fills the slot notice and leaves an unknown token empty", () => {
    const text = fillWaitlistTemplate(
      "Slot available! {{provider_name}} on {{available_date}} at {{available_time}}.",
      { provider_name: "Lumen", available_date: "10 Jun 2026", available_time: "10:00" },
    );
    expect(text).toBe("Slot available! Lumen on 10 Jun 2026 at 10:00.");
    expect(fillWaitlistTemplate("Hello {{missing}}", {})).toBe("Hello ");
  });
});
