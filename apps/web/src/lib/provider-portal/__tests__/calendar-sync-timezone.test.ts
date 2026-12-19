import { describe, expect, it } from "vitest";
import { CalendarSyncService, outlookTimeZoneName, resolveAppointmentWindow } from "../calendar-sync";

describe("provider calendar sync timezone", () => {
  it("maps Johannesburg to the Outlook Windows zone", () => {
    expect(outlookTimeZoneName("Africa/Johannesburg")).toBe("South Africa Standard Time");
  });

  it("keeps an unknown IANA zone rather than forcing Johannesburg", () => {
    expect(outlookTimeZoneName("Europe/Paris")).toBe("Europe/Paris");
  });

  it("sends a 10:00 Johannesburg appointment as 08:00Z", () => {
    const window = resolveAppointmentWindow(
      {
        scheduled_at: "2026-12-19T08:00:00.000Z",
        scheduled_date: "2026-12-19",
        scheduled_time: "10:00",
        duration_minutes: 60,
      } as never,
      "Africa/Johannesburg",
    );
    expect(window.start.dateTime).toBe("2026-12-19T08:00:00.000Z");
    expect(window.end.dateTime).toBe("2026-12-19T09:00:00.000Z");
    expect(window.start.timeZone).toBe("Africa/Johannesburg");
  });

  it("keeps wall time plus the provider zone when scheduled_at is missing", () => {
    const window = resolveAppointmentWindow(
      {
        scheduled_date: "2026-12-19",
        scheduled_time: "10:00",
        duration_minutes: 0,
      } as never,
      "Europe/Paris",
    );
    expect(window.start.dateTime).toBe("2026-12-19T10:00:00");
    expect(window.end.dateTime).toBe("2026-12-19T11:00:00");
    expect(window.start.timeZone).toBe("Europe/Paris");
  });

  it("writes a 10:00 Johannesburg wall time as 08:00Z in the ICS export", () => {
    const ics = CalendarSyncService.generateICalFile(
      [
        {
          id: "booking-1",
          scheduled_date: "2026-12-19",
          scheduled_time: "10:00",
          duration_minutes: 60,
          service_name: "Cut",
          client_name: "Ada",
          ref_number: "BTN-1",
        } as never,
      ],
      "Africa/Johannesburg",
    );
    expect(ics).toContain("DTSTART:20261219T080000Z");
    expect(ics).toContain("DTEND:20261219T090000Z");
  });
});
