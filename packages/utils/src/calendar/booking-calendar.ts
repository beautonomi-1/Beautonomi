export type BookingCalendarEventInput = {
  title: string;
  description?: string;
  location: string;
  start: Date;
  end: Date;
  /** IANA timezone for Google `ctz` (e.g. Africa/Johannesburg) */
  timeZone?: string | null;
  uid?: string;
};

function formatUtcIcs(d: Date): string {
  return d.toISOString().replace(/[-:]/g, "").split(".")[0] + "Z";
}

export function escapeIcsText(str: string): string {
  return str
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\r?\n/g, "\\n");
}

function utf8ByteLength(codePoint: number): number {
  if (codePoint < 0x80) return 1;
  if (codePoint < 0x800) return 2;
  if (codePoint < 0x10000) return 3;
  return 4;
}

/** RFC 5545 §3.1: fold at 75 octets without splitting a UTF-8 character. */
export function foldIcsLine(line: string): string {
  const max = 75;
  const parts: string[] = [];
  let current = "";
  let bytes = 0;
  let limit = max;
  for (const ch of line) {
    const size = utf8ByteLength(ch.codePointAt(0) ?? 0);
    if (bytes + size > limit) {
      parts.push(current);
      current = "";
      bytes = 0;
      limit = max - 1;
    }
    current += ch;
    bytes += size;
  }
  parts.push(current);
  return parts.map((p, i) => (i === 0 ? p : ` ${p}`)).join("\r\n");
}

/** Duration fallback when service minutes sum to 0. */
export function bookingCalendarEndFromStart(start: Date, totalServiceMinutes: number): Date {
  const minutes = totalServiceMinutes > 0 ? totalServiceMinutes : 60;
  return new Date(start.getTime() + minutes * 60 * 1000);
}

export function googleCalendarUrl(event: BookingCalendarEventInput): string {
  const startZ = formatUtcIcs(event.start);
  const endZ = formatUtcIcs(event.end);
  const params = new URLSearchParams({
    action: "TEMPLATE",
    text: event.title,
    dates: `${startZ}/${endZ}`,
    location: event.location,
  });
  if (event.description) params.set("details", event.description);
  if (event.timeZone?.trim()) params.set("ctz", event.timeZone.trim());
  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}

export function outlookCalendarUrl(event: BookingCalendarEventInput): string {
  const params = new URLSearchParams({
    path: "/calendar/action/compose",
    rru: "addevent",
    subject: event.title,
    startdt: event.start.toISOString(),
    enddt: event.end.toISOString(),
    body: event.description ?? "",
    location: event.location,
  });
  return `https://outlook.live.com/owa/0/?${params.toString()}`;
}

export function bookingCalendarIcsText(event: BookingCalendarEventInput): string {
  const uid = event.uid ?? `booking-${Date.now()}@beautonomi`;
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Beautonomi//Booking//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:${uid}`,
    `DTSTAMP:${formatUtcIcs(new Date())}`,
    `DTSTART:${formatUtcIcs(event.start)}`,
    `DTEND:${formatUtcIcs(event.end)}`,
    foldIcsLine(`SUMMARY:${escapeIcsText(event.title)}`),
    foldIcsLine(`LOCATION:${escapeIcsText(event.location)}`),
    event.description ? foldIcsLine(`DESCRIPTION:${escapeIcsText(event.description)}`) : "",
    "BEGIN:VALARM",
    "TRIGGER:-PT1H",
    "ACTION:DISPLAY",
    "DESCRIPTION:Reminder",
    "END:VALARM",
    "END:VEVENT",
    "END:VCALENDAR",
  ].filter(Boolean);
  return lines.join("\r\n");
}