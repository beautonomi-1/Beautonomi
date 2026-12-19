import { describe, expect, it } from "vitest";
import { bookingCalendarEndFromStart, bookingCalendarIcsText, foldIcsLine, googleCalendarUrl } from "../booking-calendar";

describe("googleCalendarUrl", () => {
  it("keeps Z suffix on UTC instants and adds ctz", () => {
    const start = new Date("2026-12-19T08:00:00.000Z");
    const end = new Date("2026-12-19T09:00:00.000Z");
    const url = googleCalendarUrl({
      title: "Test",
      location: "Here",
      start,
      end,
      timeZone: "Africa/Johannesburg",
    });
    expect(url).toContain("20261219T080000Z%2F20261219T090000Z");
    expect(url).toContain("ctz=Africa%2FJohannesburg");
  });
});

describe("bookingCalendarEndFromStart", () => {
  it("defaults to 60 minutes when service minutes are zero", () => {
    const start = new Date("2026-12-19T08:00:00.000Z");
    const end = bookingCalendarEndFromStart(start, 0);
    expect(end.getTime() - start.getTime()).toBe(60 * 60 * 1000);
  });
});

describe("bookingCalendarIcsText", () => {
  it("emits RFC 5545 UTC fields, escaped newlines, and a stable uid", () => {
    const ics = bookingCalendarIcsText({
      title: "Cut",
      description: "Line1\nLine2",
      location: "Salon",
      start: new Date("2026-12-19T08:00:00.000Z"),
      end: new Date("2026-12-19T09:00:00.000Z"),
      uid: "booking-abc@beautonomi",
    });
    expect(ics).toContain("UID:booking-abc@beautonomi");
    expect(ics).toContain("DTSTART:20261219T080000Z");
    expect(ics).toContain("DTEND:20261219T090000Z");
    expect(ics).toContain("DESCRIPTION:Line1\\nLine2");
    expect(ics).toContain("BEGIN:VALARM");
    expect(ics).toMatch(/DTSTAMP:\d{8}T\d{6}Z/);
  });

  it("folds lines longer than 75 octets per RFC 5545", () => {
    const ics = bookingCalendarIcsText({
      title: "A".repeat(90),
      location: "Salon",
      start: new Date("2026-12-19T08:00:00.000Z"),
      end: new Date("2026-12-19T09:00:00.000Z"),
      uid: "booking-fold@beautonomi",
    });
    const summary = ics.split("\r\n").find((line) => line.startsWith("SUMMARY:"));
    expect(summary).toBeDefined();
    expect(summary!.length).toBeLessThanOrEqual(75);
    expect(ics).toMatch(/\r\n A+/);
  });
});

describe("foldIcsLine", () => {
  const octets = (s: string) => new TextEncoder().encode(s).length;

  it("keeps every physical line within 75 octets for multi-byte text", () => {
    const line = `SUMMARY:${"Zoë Ndlovu — Café ".repeat(8)}`;
    const folded = foldIcsLine(line);
    for (const physical of folded.split("\r\n")) {
      expect(octets(physical)).toBeLessThanOrEqual(75);
    }
    expect(folded.split("\r\n").map((p, i) => (i === 0 ? p : p.slice(1))).join("")).toBe(line);
  });

  it("does not split surrogate pairs", () => {
    const line = `SUMMARY:${"💅".repeat(40)}`;
    const folded = foldIcsLine(line);
    expect(folded).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    for (const physical of folded.split("\r\n")) {
      expect(octets(physical)).toBeLessThanOrEqual(75);
    }
  });

  it("leaves short lines untouched", () => {
    expect(foldIcsLine("SUMMARY:Cut")).toBe("SUMMARY:Cut");
  });
});