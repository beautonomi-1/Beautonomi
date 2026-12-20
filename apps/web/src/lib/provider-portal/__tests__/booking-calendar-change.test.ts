import { beforeEach, describe, expect, it, vi } from "vitest";

const updateAppointmentOnCalendar = vi.fn();
const deleteAppointmentFromCalendar = vi.fn();

vi.mock("@sentry/nextjs", () => ({ captureException: vi.fn() }));
vi.mock("../calendar-sync", () => ({
  CalendarSyncService: {
    updateAppointmentOnCalendar: (...args: unknown[]) => updateAppointmentOnCalendar(...args),
    deleteAppointmentFromCalendar: (...args: unknown[]) => deleteAppointmentFromCalendar(...args),
  },
}));

import { syncProviderCalendarAfterBookingChange } from "../booking-calendar-change";

type Rows = Record<string, unknown>;

function fakeAdmin(tables: Record<string, Rows | Rows[] | null>) {
  return {
    from(table: string) {
      const result = tables[table] ?? null;
      const chain: Record<string, unknown> = {};
      const self = () => chain;
      chain.select = self;
      chain.eq = self;
      chain.maybeSingle = async () => ({ data: Array.isArray(result) ? result[0] ?? null : result, error: null });
      chain.then = (resolve: (v: unknown) => unknown) =>
        Promise.resolve({ data: Array.isArray(result) ? result : result ? [result] : [], error: null }).then(resolve);
      return chain;
    },
  } as never;
}

const baseTables = {
  bookings: {
    id: "bk-1",
    provider_id: "prov-1",
    scheduled_at: "2026-12-20T12:00:00.000Z",
    booking_number: "BTN-1",
  },
  calendar_syncs: [
    {
      id: "sync-1",
      provider: "google",
      calendar_id: "primary",
      access_token: "tok",
      metadata: { events: { "bk-1": "gcal-evt-1" } },
      is_active: true,
    },
  ],
  providers: { timezone: "Europe/Paris" },
  booking_services: [{ duration_minutes: 45 }, { duration_minutes: 30 }],
};

describe("syncProviderCalendarAfterBookingChange", () => {
  beforeEach(() => {
    updateAppointmentOnCalendar.mockReset();
    deleteAppointmentFromCalendar.mockReset();
  });

  it("moves the remote event to the new time with the summed service duration and provider zone", async () => {
    await syncProviderCalendarAfterBookingChange(fakeAdmin(baseTables), "bk-1", "rescheduled");
    expect(updateAppointmentOnCalendar).toHaveBeenCalledTimes(1);
    const [appointment, sync, eventId] = updateAppointmentOnCalendar.mock.calls[0];
    expect(appointment).toMatchObject({
      id: "bk-1",
      scheduled_at: "2026-12-20T12:00:00.000Z",
      duration_minutes: 75,
      display_time_zone: "Europe/Paris",
    });
    expect(sync).toMatchObject({ provider: "google", calendar_id: "primary" });
    expect(eventId).toBe("gcal-evt-1");
    expect(deleteAppointmentFromCalendar).not.toHaveBeenCalled();
  });

  it("deletes the remote event when the booking is cancelled", async () => {
    await syncProviderCalendarAfterBookingChange(fakeAdmin(baseTables), "bk-1", "cancelled");
    expect(deleteAppointmentFromCalendar).toHaveBeenCalledTimes(1);
    expect(deleteAppointmentFromCalendar.mock.calls[0][2]).toBe("gcal-evt-1");
    expect(updateAppointmentOnCalendar).not.toHaveBeenCalled();
  });

  it("does nothing when no calendar event was stored for the booking", async () => {
    await syncProviderCalendarAfterBookingChange(
      fakeAdmin({ ...baseTables, calendar_syncs: [{ ...baseTables.calendar_syncs[0], metadata: { events: {} } }] }),
      "bk-1",
      "cancelled",
    );
    expect(deleteAppointmentFromCalendar).not.toHaveBeenCalled();
  });

  it("never throws when the remote calendar rejects the change", async () => {
    updateAppointmentOnCalendar.mockRejectedValueOnce(new Error("Google 401"));
    await expect(
      syncProviderCalendarAfterBookingChange(fakeAdmin(baseTables), "bk-1", "rescheduled"),
    ).resolves.toBeUndefined();
  });
});
