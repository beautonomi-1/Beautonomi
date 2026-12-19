import * as Sentry from "@sentry/nextjs";
import type { SupabaseClient } from "@supabase/supabase-js";
import { resolveBookingDisplayTimeZone } from "@/lib/bookings/display-datetime";
import { CalendarSyncService } from "@/lib/provider-portal/calendar-sync";
import type { Appointment, CalendarSync } from "@/lib/provider-portal/types";

type CalendarChange = "rescheduled" | "cancelled";

/**
 * After a booking is rescheduled or cancelled, move or remove the matching
 * event on every connected provider calendar. Event ids are stored per sync in
 * `calendar_syncs.metadata.events[bookingId]`. Never throws: a calendar failure
 * must not undo a saved booking change, so it is logged and sent to Sentry.
 */
export async function syncProviderCalendarAfterBookingChange(
  admin: SupabaseClient,
  bookingId: string,
  change: CalendarChange,
): Promise<void> {
  try {
    const { data: booking } = await admin
      .from("bookings")
      .select("id, provider_id, scheduled_at, booking_number")
      .eq("id", bookingId)
      .maybeSingle();
    const row = booking as
      | { id: string; provider_id: string | null; scheduled_at: string | null; booking_number?: string | null }
      | null;
    if (!row?.provider_id) return;

    const { data: syncs } = await admin
      .from("calendar_syncs")
      .select("id, provider, calendar_id, access_token, metadata, is_active")
      .eq("provider_id", row.provider_id)
      .eq("is_active", true);

    const targets = (syncs ?? [])
      .map((sync) => {
        const events = ((sync.metadata as { events?: Record<string, string> } | null)?.events ?? {}) as Record<
          string,
          string
        >;
        return { sync, eventId: events[bookingId] };
      })
      .filter((t) => Boolean(t.eventId));
    if (targets.length === 0) return;

    const [{ data: provider }, { data: services }] = await Promise.all([
      admin.from("providers").select("timezone").eq("id", row.provider_id).maybeSingle(),
      admin.from("booking_services").select("duration_minutes").eq("booking_id", bookingId),
    ]);
    const durationMinutes = ((services ?? []) as Array<{ duration_minutes?: number | null }>).reduce(
      (sum, s) => sum + (Number(s.duration_minutes) > 0 ? Number(s.duration_minutes) : 0),
      0,
    );

    const appointment = {
      id: bookingId,
      service_name: "",
      client_name: "",
      ref_number: row.booking_number ?? bookingId,
      scheduled_date: "",
      scheduled_time: "",
      scheduled_at: row.scheduled_at,
      duration_minutes: durationMinutes > 0 ? durationMinutes : 60,
      display_time_zone: resolveBookingDisplayTimeZone(
        (provider as { timezone?: string | null } | null)?.timezone ?? null,
      ),
    } as unknown as Appointment;

    for (const { sync, eventId } of targets) {
      const calendarSync = {
        id: sync.id,
        provider: sync.provider,
        calendar_id: sync.calendar_id,
        access_token: sync.access_token,
      } as CalendarSync;
      try {
        if (change === "cancelled") {
          await CalendarSyncService.deleteAppointmentFromCalendar(appointment, calendarSync, eventId);
        } else {
          await CalendarSyncService.updateAppointmentOnCalendar(appointment, calendarSync, eventId);
        }
      } catch (err) {
        console.warn(`[calendar-sync] ${change} ${bookingId} on ${sync.provider} failed:`, err);
        Sentry.captureException(err, {
          tags: { workflow: "provider_booking_calendar_sync" },
          extra: { bookingId, change, calendarProvider: sync.provider },
        });
      }
    }
  } catch (err) {
    console.warn(`[calendar-sync] ${change} ${bookingId} lookup failed:`, err);
    Sentry.captureException(err, {
      tags: { workflow: "provider_booking_calendar_sync" },
      extra: { bookingId, change },
    });
  }
}
