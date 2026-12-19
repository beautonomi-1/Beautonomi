/**
 * Generate calendar event URLs/ICS for Add to Calendar functionality
 */
import {
  bookingCalendarIcsText,
  googleCalendarUrl,
  outlookCalendarUrl,
  type BookingCalendarEventInput,
} from "@beautonomi/utils";

export type CalendarEvent = BookingCalendarEventInput;

export function generateICSText(event: CalendarEvent): string {
  return bookingCalendarIcsText(event);
}

export function generateICSBlob(event: CalendarEvent): Blob {
  return new Blob([generateICSText(event)], { type: "text/calendar;charset=utf-8" });
}

export function getGoogleCalendarUrl(event: CalendarEvent): string {
  return googleCalendarUrl(event);
}

export function getOutlookCalendarUrl(event: CalendarEvent): string {
  return outlookCalendarUrl(event);
}

export function downloadICS(event: CalendarEvent, filename = "booking.ics"): void {
  const ics = generateICSBlob(event);
  const url = URL.createObjectURL(ics);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}