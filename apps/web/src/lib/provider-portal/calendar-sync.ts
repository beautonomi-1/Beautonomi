/**
 * Calendar Sync Service
 * Handles syncing appointments with external calendars
 */

import { bookingCalendarIcsText, buildZonedIsoForWallClock } from "@beautonomi/utils";
import type { Appointment, CalendarSync, CalendarEvent } from "./types";

const IANA_TO_WINDOWS_TZ: Record<string, string> = {
  "Africa/Johannesburg": "South Africa Standard Time",
  "Africa/Harare": "South Africa Standard Time",
  "Africa/Maputo": "South Africa Standard Time",
  "Europe/London": "GMT Standard Time",
  "America/New_York": "Eastern Standard Time",
  "America/Chicago": "Central Standard Time",
  "America/Denver": "Mountain Standard Time",
  "America/Los_Angeles": "Pacific Standard Time",
  UTC: "UTC",
};

export function outlookTimeZoneName(iana: string): string {
  return IANA_TO_WINDOWS_TZ[iana] ?? iana;
}

function normalizeWallTime(time: string): string {
  const t = time.trim();
  if (/^\d{2}:\d{2}$/.test(t)) return `${t}:00`;
  return t;
}

function addMinutesToWallDateTime(date: string, time: string, minutes: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const parts = normalizeWallTime(time).split(":").map(Number);
  const h = parts[0] ?? 0;
  const min = parts[1] ?? 0;
  const sec = parts[2] ?? 0;
  const start = new Date(Date.UTC(y, m - 1, d, h, min, sec));
  const end = new Date(start.getTime() + minutes * 60_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(end.getUTCFullYear())}-${pad(end.getUTCMonth() + 1)}-${pad(end.getUTCDate())}T${pad(end.getUTCHours())}:${pad(end.getUTCMinutes())}:${pad(end.getUTCSeconds())}`;
}

export function resolveAppointmentWindow(
  appointment: Appointment,
  timeZone: string,
): { start: { dateTime: string; timeZone: string }; end: { dateTime: string; timeZone: string } } {
  const duration = appointment.duration_minutes > 0 ? appointment.duration_minutes : 60;
  if (appointment.scheduled_at) {
    const start = new Date(appointment.scheduled_at);
    const end = new Date(start.getTime() + duration * 60_000);
    return {
      start: { dateTime: start.toISOString(), timeZone },
      end: { dateTime: end.toISOString(), timeZone },
    };
  }
  const wallStart = `${appointment.scheduled_date}T${normalizeWallTime(appointment.scheduled_time)}`;
  const wallEnd = addMinutesToWallDateTime(
    appointment.scheduled_date,
    appointment.scheduled_time,
    duration,
  );
  return {
    start: { dateTime: wallStart, timeZone },
    end: { dateTime: wallEnd, timeZone },
  };
}

export class CalendarSyncService {
  /**
   * Sync a single appointment to a calendar
   */
  static async syncAppointmentToCalendar(
    appointment: Appointment,
    calendarSync: CalendarSync
  ): Promise<CalendarEvent> {
    if (calendarSync.provider === "google") {
      return this.syncToGoogleCalendar(appointment, calendarSync);
    } else if (calendarSync.provider === "apple") {
      return this.syncToAppleCalendar(appointment, calendarSync);
    } else if (calendarSync.provider === "outlook") {
      return this.syncToOutlookCalendar(appointment, calendarSync);
    }
    throw new Error(`Unsupported calendar provider: ${calendarSync.provider}`);
  }

  /**
   * Sync to Google Calendar
   */
  private static async syncToGoogleCalendar(
    appointment: Appointment,
    calendarSync: CalendarSync
  ): Promise<CalendarEvent> {
    const timeZone =
      (appointment as { display_time_zone?: string | null }).display_time_zone?.trim() ||
      (appointment as { timezone?: string | null }).timezone?.trim() ||
      "Africa/Johannesburg";
    const window = resolveAppointmentWindow(appointment, timeZone);

    const event = {
      summary: `${appointment.service_name} - ${appointment.client_name}`,
      description: `Appointment with ${appointment.client_name}\nService: ${appointment.service_name}\nReference: ${appointment.ref_number}`,
      start: window.start,
      end: window.end,
      attendees: appointment.client_email
        ? [{ email: appointment.client_email }]
        : undefined,
    };

    const response = await fetch(
      `https://www.googleapis.com/calendar/v3/calendars/${calendarSync.calendar_id}/events`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${calendarSync.access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(event),
      }
    );

    if (!response.ok) {
      const error = await response.json();
      throw new Error(`Google Calendar API error: ${error.error?.message || "Unknown error"}`);
    }

    const googleEvent = await response.json();

    return {
      id: `event-${Date.now()}`,
      appointment_id: appointment.id,
      calendar_provider: "google",
      calendar_event_id: googleEvent.id,
      sync_status: "synced",
      last_sync_date: new Date().toISOString(),
    };
  }

  /**
   * Sync to Apple Calendar (iCal)
   * Apple Calendar uses iCal subscription, so we generate an iCal file
   */
  private static async syncToAppleCalendar(
    appointment: Appointment,
    _calendarSync: CalendarSync
  ): Promise<CalendarEvent> {
    return {
      id: `event-${Date.now()}`,
      appointment_id: appointment.id,
      calendar_provider: "apple",
      calendar_event_id: `ical-${appointment.id}`,
      sync_status: "unsupported",
      last_sync_date: new Date().toISOString(),
    };
  }

  /**
   * Sync to Microsoft Outlook Calendar
   */
  private static async syncToOutlookCalendar(
    appointment: Appointment,
    calendarSync: CalendarSync
  ): Promise<CalendarEvent> {
    const timeZone =
      (appointment as { display_time_zone?: string | null }).display_time_zone?.trim() ||
      (appointment as { timezone?: string | null }).timezone?.trim() ||
      "Africa/Johannesburg";
    const window = resolveAppointmentWindow(appointment, timeZone);
    const outlookZone = outlookTimeZoneName(timeZone);

    const event = {
      subject: `${appointment.service_name} - ${appointment.client_name}`,
      body: {
        contentType: "HTML",
        content: `<p>Appointment with ${appointment.client_name}<br>Service: ${appointment.service_name}<br>Reference: ${appointment.ref_number}</p>`,
      },
      start: { dateTime: window.start.dateTime, timeZone: outlookZone },
      end: { dateTime: window.end.dateTime, timeZone: outlookZone },
      attendees: appointment.client_email
        ? [
            {
              emailAddress: {
                address: appointment.client_email,
                name: appointment.client_name,
              },
              type: "required",
            },
          ]
        : undefined,
    };

    const response = await fetch("https://graph.microsoft.com/v1.0/me/calendar/events", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${calendarSync.access_token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(event),
    });

    if (!response.ok) {
      const error = await response.json();
      throw new Error(`Outlook API error: ${error.error?.message || "Unknown error"}`);
    }

    const outlookEvent = await response.json();

    return {
      id: `event-${Date.now()}`,
      appointment_id: appointment.id,
      calendar_provider: "outlook",
      calendar_event_id: outlookEvent.id,
      sync_status: "synced",
      last_sync_date: new Date().toISOString(),
    };
  }

  static async updateAppointmentOnCalendar(
    appointment: Appointment,
    calendarSync: CalendarSync,
    calendarEventId: string,
  ): Promise<CalendarEvent> {
    if (calendarSync.provider === "apple") {
      return {
        id: `event-${Date.now()}`,
        appointment_id: appointment.id,
        calendar_provider: "apple",
        calendar_event_id: calendarEventId,
        sync_status: "unsupported",
        last_sync_date: new Date().toISOString(),
      };
    }
    const timeZone =
      (appointment as { display_time_zone?: string | null }).display_time_zone?.trim() ||
      (appointment as { timezone?: string | null }).timezone?.trim() ||
      "Africa/Johannesburg";
    const window = resolveAppointmentWindow(appointment, timeZone);
    if (calendarSync.provider === "google") {
      const response = await fetch(
        `https://www.googleapis.com/calendar/v3/calendars/${calendarSync.calendar_id}/events/${calendarEventId}`,
        {
          method: "PATCH",
          headers: {
            Authorization: `Bearer ${calendarSync.access_token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ start: window.start, end: window.end }),
        },
      );
      if (!response.ok) {
        const error = await response.json();
        throw new Error(`Google Calendar API error: ${error.error?.message || "Unknown error"}`);
      }
    } else if (calendarSync.provider === "outlook") {
      const outlookZone = outlookTimeZoneName(timeZone);
      const response = await fetch(`https://graph.microsoft.com/v1.0/me/calendar/events/${calendarEventId}`, {
        method: "PATCH",
        headers: {
          Authorization: `Bearer ${calendarSync.access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          start: { dateTime: window.start.dateTime, timeZone: outlookZone },
          end: { dateTime: window.end.dateTime, timeZone: outlookZone },
        }),
      });
      if (!response.ok) {
        const error = await response.json();
        throw new Error(`Outlook API error: ${error.error?.message || "Unknown error"}`);
      }
    }
    return {
      id: `event-${Date.now()}`,
      appointment_id: appointment.id,
      calendar_provider: calendarSync.provider,
      calendar_event_id: calendarEventId,
      sync_status: "synced",
      last_sync_date: new Date().toISOString(),
    };
  }

  static async deleteAppointmentFromCalendar(
    appointment: Appointment,
    calendarSync: CalendarSync,
    calendarEventId: string,
  ): Promise<void> {
    if (calendarSync.provider === "apple") return;
    const url =
      calendarSync.provider === "google"
        ? `https://www.googleapis.com/calendar/v3/calendars/${calendarSync.calendar_id}/events/${calendarEventId}`
        : `https://graph.microsoft.com/v1.0/me/calendar/events/${calendarEventId}`;
    const response = await fetch(url, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${calendarSync.access_token}` },
    });
    if (!response.ok && response.status !== 404 && response.status !== 410) {
      throw new Error(`Calendar delete failed (${response.status})`);
    }
  }

  /**
   * Generate iCal file content for Apple Calendar
   */
  static generateICalFile(appointments: Appointment[], timeZone = "Africa/Johannesburg"): string {
    const events = appointments.map((appointment) => {
      const duration = appointment.duration_minutes > 0 ? appointment.duration_minutes : 60;
      const zone =
        (appointment as { display_time_zone?: string | null }).display_time_zone?.trim() ||
        (appointment as { timezone?: string | null }).timezone?.trim() ||
        timeZone;
      const start = appointment.scheduled_at
        ? new Date(appointment.scheduled_at)
        : new Date(
            buildZonedIsoForWallClock(
              appointment.scheduled_date,
              normalizeWallTime(appointment.scheduled_time),
              zone,
            ),
          );
      const end = new Date(start.getTime() + duration * 60000);
      const ics = bookingCalendarIcsText({
        title: `${appointment.service_name} - ${appointment.client_name}`,
        description: `Appointment with ${appointment.client_name}\nService: ${appointment.service_name}\nReference: ${appointment.ref_number}`,
        location: "",
        start,
        end,
        uid: `${appointment.id}@beautonomi`,
      });
      const match = ics.match(/BEGIN:VEVENT[\s\S]*END:VEVENT/);
      return match ? match[0] : "";
    }).filter(Boolean);
    return [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Beautonomi//Appointments//EN",
      "CALSCALE:GREGORIAN",
      "METHOD:PUBLISH",
      ...events,
      "END:VCALENDAR",
    ].join("\r\n");
  }
}
