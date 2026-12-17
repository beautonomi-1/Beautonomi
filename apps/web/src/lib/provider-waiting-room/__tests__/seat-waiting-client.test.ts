import { beforeEach, describe, expect, it, vi } from "vitest";

const canOverrideDoubleBooking = vi.fn(async () => false);
const checkBookingConflict = vi.fn(async () => ({ hasConflict: false }));
const getActiveOfferingResourceLinks = vi.fn(async () => [] as Array<{ offering_id: string; resource_id: string; required: boolean }>);
const checkResourceAvailability = vi.fn(async () => ({ available: true, conflicts: [] }));
const assignResourcesToBooking = vi.fn(async () => undefined);
const shiftBookingResourcesByDelta = vi.fn(async () => undefined);

vi.mock("@/lib/bookings/conflict-check", () => ({
  canOverrideDoubleBooking: (...args: unknown[]) => canOverrideDoubleBooking(...args),
  checkBookingConflict: (...args: unknown[]) => checkBookingConflict(...args),
}));

vi.mock("@/lib/resources/assignment", () => ({
  getActiveOfferingResourceLinks: (...args: unknown[]) => getActiveOfferingResourceLinks(...args),
  checkResourceAvailability: (...args: unknown[]) => checkResourceAvailability(...args),
  assignResourcesToBooking: (...args: unknown[]) => assignResourcesToBooking(...args),
  linksForVisitMode: (links: unknown[]) => links,
}));

vi.mock("@/lib/bookings/reschedule-booking-services", () => ({
  shiftBookingResourcesByDelta: (...args: unknown[]) => shiftBookingResourcesByDelta(...args),
}));

const serviceUpdates: Array<Record<string, unknown>> = [];

function clientWithServices(rows: Array<Record<string, unknown>>, existingRooms: Array<{ resource_id: string }> = []) {
  return {
    from: (table: string) => {
      if (table === "booking_services") {
        return {
          select: () => ({
            eq: async () => ({ data: rows, error: null }),
          }),
          update: (patch: Record<string, unknown>) => ({
            eq: async () => {
              serviceUpdates.push(patch);
              return { error: null };
            },
          }),
        };
      }
      if (table === "booking_resources") {
        return {
          select: () => ({
            eq: async () => ({ data: existingRooms, error: null }),
          }),
        };
      }
      return {
        select: () => ({
          eq: async () => ({ data: [], error: null }),
        }),
      };
    },
  };
}

const line = {
  id: "line-1",
  offering_id: "cut",
  staff_id: "stylist-1",
  scheduled_start_at: "2026-11-30T08:00:00.000Z",
  scheduled_end_at: "2026-11-30T09:00:00.000Z",
  duration_minutes: 60,
  offerings: { buffer_minutes: 0, processing_minutes: 0, finishing_minutes: 0 },
};

describe("seatWaitingClient", () => {
  beforeEach(() => {
    serviceUpdates.length = 0;
    canOverrideDoubleBooking.mockReset();
    canOverrideDoubleBooking.mockResolvedValue(false);
    checkBookingConflict.mockReset();
    checkBookingConflict.mockResolvedValue({ hasConflict: false });
    getActiveOfferingResourceLinks.mockReset();
    getActiveOfferingResourceLinks.mockResolvedValue([]);
    checkResourceAvailability.mockReset();
    checkResourceAvailability.mockResolvedValue({ available: true, conflicts: [] });
    assignResourcesToBooking.mockReset();
    shiftBookingResourcesByDelta.mockReset();
  });

  it("starts a house call with no room and keeps a free stylist", async () => {
    const { seatWaitingClient } = await import("../seat-waiting-client");
    const now = new Date("2026-11-30T10:00:00.000Z");
    const result = await seatWaitingClient(clientWithServices([line]) as never, {
      bookingId: "booking-1",
      providerId: "provider-1",
      now,
    });
    expect(result).toEqual({ ok: true, scheduledAt: now.toISOString() });
    expect(checkBookingConflict).toHaveBeenCalledOnce();
    expect(assignResourcesToBooking).not.toHaveBeenCalled();
    expect(serviceUpdates[0]).toMatchObject({
      scheduled_start_at: "2026-11-30T10:00:00.000Z",
      scheduled_end_at: "2026-11-30T11:00:00.000Z",
    });
  });

  it("refuses a second client when the salon has not allowed it", async () => {
    checkBookingConflict.mockResolvedValue({ hasConflict: true });
    const { seatWaitingClient } = await import("../seat-waiting-client");
    const result = await seatWaitingClient(clientWithServices([line]) as never, {
      bookingId: "booking-1",
      providerId: "provider-1",
      now: new Date("2026-11-30T10:00:00.000Z"),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("STAFF_CONFLICT");
    expect(serviceUpdates).toHaveLength(0);
  });

  it("starts a second client when the salon has allowed it", async () => {
    canOverrideDoubleBooking.mockResolvedValue(true);
    const { seatWaitingClient } = await import("../seat-waiting-client");
    const result = await seatWaitingClient(clientWithServices([line]) as never, {
      bookingId: "booking-1",
      providerId: "provider-1",
      now: new Date("2026-11-30T10:00:00.000Z"),
    });
    expect(result.ok).toBe(true);
    expect(checkBookingConflict).not.toHaveBeenCalled();
  });

  it("refuses the start when the required room is full and assigns it when it is free", async () => {
    getActiveOfferingResourceLinks.mockResolvedValue([
      { offering_id: "cut", resource_id: "room-1", required: true },
    ]);
    checkResourceAvailability.mockResolvedValueOnce({
      available: false,
      conflicts: [{ resource_id: "room-1", reason: "full" }],
    });
    const { seatWaitingClient } = await import("../seat-waiting-client");
    const full = await seatWaitingClient(clientWithServices([line]) as never, {
      bookingId: "booking-1",
      providerId: "provider-1",
      now: new Date("2026-11-30T10:00:00.000Z"),
    });
    expect(full.ok).toBe(false);
    if (!full.ok) expect(full.code).toBe("RESOURCE_CONFLICT");
    expect(assignResourcesToBooking).not.toHaveBeenCalled();

    checkResourceAvailability.mockResolvedValueOnce({ available: true, conflicts: [] });
    const open = await seatWaitingClient(clientWithServices([line]) as never, {
      bookingId: "booking-1",
      providerId: "provider-1",
      now: new Date("2026-11-30T10:00:00.000Z"),
    });
    expect(open.ok).toBe(true);
    expect(assignResourcesToBooking).toHaveBeenCalledOnce();
  });

  it("keeps a booked start on its saved time and holds a missing room", async () => {
    getActiveOfferingResourceLinks.mockResolvedValue([
      { offering_id: "cut", resource_id: "room-1", required: true },
    ]);
    const { holdRequiredRoomsForScheduledVisit } = await import("../seat-waiting-client");
    const open = await holdRequiredRoomsForScheduledVisit(clientWithServices([line]) as never, "booking-1");
    expect(open).toEqual({ ok: true, scheduledAt: null });
    expect(serviceUpdates).toHaveLength(0);
    expect(checkBookingConflict).not.toHaveBeenCalled();
    expect(assignResourcesToBooking).toHaveBeenCalledWith(
      expect.anything(),
      [
        expect.objectContaining({
          booking_id: "booking-1",
          resource_id: "room-1",
          scheduled_start_at: "2026-11-30T08:00:00.000Z",
          scheduled_end_at: "2026-11-30T09:00:00.000Z",
        }),
      ],
    );

    assignResourcesToBooking.mockClear();
    checkResourceAvailability.mockResolvedValueOnce({
      available: false,
      conflicts: [{ resource_id: "room-1", reason: "full" }],
    });
    const full = await holdRequiredRoomsForScheduledVisit(clientWithServices([line]) as never, "booking-1");
    expect(full.ok).toBe(false);
    if (!full.ok) expect(full.code).toBe("RESOURCE_CONFLICT");
    expect(assignResourcesToBooking).not.toHaveBeenCalled();
  });

  it("stops the rest of a group when the first required room is full", async () => {
    getActiveOfferingResourceLinks.mockResolvedValue([
      { offering_id: "cut", resource_id: "room-1", required: true },
    ]);
    checkResourceAvailability.mockResolvedValue({
      available: false,
      conflicts: [{ resource_id: "room-1", reason: "full" }],
    });
    const { holdRequiredRoomsForBookings } = await import("../seat-waiting-client");
    const result = await holdRequiredRoomsForBookings(clientWithServices([line]) as never, ["booking-1", "booking-2"]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("RESOURCE_CONFLICT");
    expect(checkResourceAvailability).toHaveBeenCalledOnce();
    expect(assignResourcesToBooking).not.toHaveBeenCalled();
  });

  it("leaves a house call unchanged when the service has no room", async () => {
    const { holdRequiredRoomsForScheduledVisit } = await import("../seat-waiting-client");
    const result = await holdRequiredRoomsForScheduledVisit(clientWithServices([line]) as never, "booking-1");
    expect(result).toEqual({ ok: true, scheduledAt: null });
    expect(assignResourcesToBooking).not.toHaveBeenCalled();
    expect(checkResourceAvailability).not.toHaveBeenCalled();
  });
});
