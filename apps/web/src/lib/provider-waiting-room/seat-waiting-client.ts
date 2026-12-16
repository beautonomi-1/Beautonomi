import type { SupabaseClient } from "@supabase/supabase-js";
import { canOverrideDoubleBooking, checkBookingConflict } from "@/lib/bookings/conflict-check";
import { shiftBookingResourcesByDelta } from "@/lib/bookings/reschedule-booking-services";
import {
  assignResourcesToBooking,
  checkResourceAvailability,
  getActiveOfferingResourceLinks,
  linksForVisitMode,
  salonFloorAssignmentIds,
} from "@/lib/resources/assignment";

export type SeatWaitingClientResult = {
  ok: boolean;
  scheduledAt?: string | null;
  status?: number;
  code?: string;
  message?: string;
};

type ServiceLine = {
  id: string;
  offeringId: string | null;
  staffId: string | null;
  startMs: number;
  endMs: number;
  bufferMinutes: number;
  processingMinutes: number;
  finishingMinutes: number;
};

function minutesOf(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function offeringMinutes(raw: unknown): {
  bufferMinutes: number;
  processingMinutes: number;
  finishingMinutes: number;
} {
  const row = Array.isArray(raw) ? raw[0] : raw;
  const offering = row as {
    buffer_minutes?: unknown;
    processing_minutes?: unknown;
    finishing_minutes?: unknown;
  } | null;
  return {
    bufferMinutes: minutesOf(offering?.buffer_minutes),
    processingMinutes: minutesOf(offering?.processing_minutes),
    finishingMinutes: minutesOf(offering?.finishing_minutes),
  };
}

/**
 * A client leaving the waiting room is now in the chair.
 * The visit starts at `now`, keeps each service length, and holds a required room.
 * A house call with no linked room is unchanged. A second client on the same
 * stylist is refused only when the salon has not allowed that.
 */
export async function seatWaitingClient(
  supabase: SupabaseClient,
  args: { bookingId: string; providerId: string; now?: Date },
): Promise<SeatWaitingClientResult> {
  const now = args.now ?? new Date();
  const { data, error } = await supabase
    .from("booking_services")
    .select(
      "id, offering_id, staff_id, scheduled_start_at, scheduled_end_at, duration_minutes, offerings(buffer_minutes, processing_minutes, finishing_minutes)",
    )
    .eq("booking_id", args.bookingId);

  if (error) {
    return {
      ok: false,
      status: 503,
      code: "SEAT_CHECK_UNAVAILABLE",
      message: "We could not confirm this visit can start. Please try again in a moment.",
    };
  }

  const lines: ServiceLine[] = [];
  for (const row of (data ?? []) as Array<Record<string, unknown>>) {
    const duration = minutesOf(row.duration_minutes);
    const startMs = new Date(String(row.scheduled_start_at ?? "")).getTime();
    const endMs = new Date(String(row.scheduled_end_at ?? "")).getTime();
    const handsOnMs =
      Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
        ? endMs - startMs
        : Math.max(duration, 60) * 60 * 1000;
    const anchor = Number.isFinite(startMs) ? startMs : now.getTime();
    const extra = offeringMinutes(row.offerings);
    lines.push({
      id: String(row.id),
      offeringId: row.offering_id ? String(row.offering_id) : null,
      staffId: row.staff_id ? String(row.staff_id) : null,
      startMs: anchor,
      endMs: anchor + handsOnMs,
      ...extra,
    });
  }

  if (lines.length === 0) {
    return { ok: true, scheduledAt: null };
  }

  const previousStart = Math.min(...lines.map((line) => line.startMs));
  const delta = now.getTime() - previousStart;
  const moved = lines.map((line) => ({
    ...line,
    startMs: line.startMs + delta,
    endMs: line.endMs + delta,
  }));

  let allowStaffOverlap = false;
  try {
    allowStaffOverlap = await canOverrideDoubleBooking(supabase, args.providerId);
  } catch {
    return {
      ok: false,
      status: 503,
      code: "SEAT_CHECK_UNAVAILABLE",
      message: "We could not confirm this visit can start. Please try again in a moment.",
    };
  }

  if (!allowStaffOverlap) {
    for (const line of moved) {
      if (!line.staffId) continue;
      try {
        const conflict = await checkBookingConflict(
          supabase,
          line.staffId,
          new Date(line.startMs),
          new Date(line.endMs),
          line.bufferMinutes,
          args.bookingId,
          {
            processingMinutes: line.processingMinutes,
            finishingMinutes: line.finishingMinutes,
          },
        );
        if (conflict.hasConflict) {
          return {
            ok: false,
            status: 409,
            code: "STAFF_CONFLICT",
            message: "This stylist is already with a client. Choose another stylist, or allow a second client in Appointment settings.",
          };
        }
      } catch {
        return {
          ok: false,
          status: 503,
          code: "SEAT_CHECK_UNAVAILABLE",
          message: "We could not confirm this stylist is free. Please try again in a moment.",
        };
      }
    }
  }

  const offeringIds = moved.map((line) => line.offeringId).filter((id): id is string => Boolean(id));
  const visitLoad = await supabase
    .from("bookings")
    .select("location_type")
    .eq("id", args.bookingId);
  const visitRow = Array.isArray(visitLoad.data) ? visitLoad.data[0] : visitLoad.data;
  const links = linksForVisitMode(
    await getActiveOfferingResourceLinks(supabase, offeringIds),
    (visitRow as { location_type?: string | null } | null)?.location_type,
  );
  const requiredIds = [...new Set(links.filter((link) => link.required).map((link) => link.resource_id))];
  const windowStart = new Date(Math.min(...moved.map((line) => line.startMs)));
  const windowEnd = new Date(
    Math.max(...moved.map((line) => line.endMs + line.bufferMinutes * 60 * 1000)),
  );

  if (requiredIds.length > 0) {
    const room = await checkResourceAvailability(
      supabase,
      requiredIds,
      windowStart,
      windowEnd,
      args.bookingId,
    );
    if (!room.available) {
      return {
        ok: false,
        status: 409,
        code: "RESOURCE_CONFLICT",
        message: "A required room or piece of equipment is full for this time. Choose another time.",
      };
    }
  }

  const { data: existingRooms, error: existingError } = await supabase
    .from("booking_resources")
    .select("resource_id")
    .eq("booking_id", args.bookingId);
  if (existingError && existingError.code !== "42P01") {
    return {
      ok: false,
      status: 503,
      code: "SEAT_CHECK_UNAVAILABLE",
      message: "We could not confirm that room is free right now. Please try again in a moment.",
    };
  }
  const alreadyHeld = new Set(
    ((existingRooms ?? []) as Array<{ resource_id?: string }>).map((row) => String(row.resource_id ?? "")),
  );

  for (const line of moved) {
    const { error: updateError } = await supabase
      .from("booking_services")
      .update({
        scheduled_start_at: new Date(line.startMs).toISOString(),
        scheduled_end_at: new Date(line.endMs).toISOString(),
      })
      .eq("id", line.id);
    if (updateError) {
      return {
        ok: false,
        status: 500,
        code: "SEAT_SAVE_FAILED",
        message: "This visit could not be started. Please try again.",
      };
    }
  }

  try {
    await shiftBookingResourcesByDelta(supabase, args.bookingId, delta);
  } catch {
    return {
      ok: false,
      status: 500,
      code: "SEAT_SAVE_FAILED",
      message: "This visit could not be started. Please try again.",
    };
  }

  const missingRooms = requiredIds.filter((id) => !alreadyHeld.has(id));
  if (missingRooms.length > 0) {
    try {
      await assignResourcesToBooking(
        supabase,
        missingRooms.map((resourceId) => ({
          booking_id: args.bookingId,
          resource_id: resourceId,
          scheduled_start_at: windowStart.toISOString(),
          scheduled_end_at: windowEnd.toISOString(),
        })),
      );
    } catch {
      return {
        ok: false,
        status: 409,
        code: "RESOURCE_CONFLICT",
        message: "A required room or piece of equipment is full for this time. Choose another time.",
      };
    }
  }

  return { ok: true, scheduledAt: windowStart.toISOString() };
}

/**
 * A booked visit that is starting keeps its saved time.
 * A required room that was never saved is taken now. A full room stops the start.
 * A house call with no linked room is unchanged.
 */
export async function holdRequiredRoomsForScheduledVisit(
  supabase: SupabaseClient,
  bookingId: string,
  locationType?: string | null,
): Promise<SeatWaitingClientResult> {
  const { data, error } = await supabase
    .from("booking_services")
    .select(
      "id, offering_id, scheduled_start_at, scheduled_end_at, duration_minutes, offerings(buffer_minutes)",
    )
    .eq("booking_id", bookingId);

  if (error) {
    return {
      ok: false,
      status: 503,
      code: "SEAT_CHECK_UNAVAILABLE",
      message: "We could not confirm this visit can start. Please try again in a moment.",
    };
  }

  const spans: Array<{ startMs: number; endMs: number; offeringId: string | null }> = [];
  for (const row of (data ?? []) as Array<Record<string, unknown>>) {
    const duration = minutesOf(row.duration_minutes);
    const startMs = new Date(String(row.scheduled_start_at ?? "")).getTime();
    const storedEnd = new Date(String(row.scheduled_end_at ?? "")).getTime();
    const handsOnMs =
      Number.isFinite(startMs) && Number.isFinite(storedEnd) && storedEnd > startMs
        ? storedEnd - startMs
        : Math.max(duration, 60) * 60 * 1000;
    if (!Number.isFinite(startMs)) continue;
    const buffer = offeringMinutes(row.offerings).bufferMinutes;
    spans.push({
      startMs,
      endMs: startMs + handsOnMs + buffer * 60 * 1000,
      offeringId: row.offering_id ? String(row.offering_id) : null,
    });
  }

  if (spans.length === 0) return { ok: true, scheduledAt: null };

  const offeringIds = spans.map((span) => span.offeringId).filter((id): id is string => Boolean(id));
  const visitLoad = await supabase
    .from("bookings")
    .select("location_type")
    .eq("id", bookingId);
  const visitRow = Array.isArray(visitLoad.data) ? visitLoad.data[0] : visitLoad.data;
  const links = linksForVisitMode(
    await getActiveOfferingResourceLinks(supabase, offeringIds),
    locationType !== undefined
      ? locationType
      : (visitRow as { location_type?: string | null } | null)?.location_type,
  );
  const requiredIds = [...new Set(links.filter((link) => link.required).map((link) => link.resource_id))];
  if (requiredIds.length === 0) return { ok: true, scheduledAt: null };

  const { data: existingRooms, error: existingError } = await supabase
    .from("booking_resources")
    .select("resource_id")
    .eq("booking_id", bookingId);
  if (existingError && existingError.code !== "42P01") {
    return {
      ok: false,
      status: 503,
      code: "SEAT_CHECK_UNAVAILABLE",
      message: "We could not confirm that room is free right now. Please try again in a moment.",
    };
  }
  const alreadyHeld = new Set(
    ((existingRooms ?? []) as Array<{ resource_id?: string }>).map((row) => String(row.resource_id ?? "")),
  );
  const missingRooms = requiredIds.filter((id) => !alreadyHeld.has(id));
  if (missingRooms.length === 0) return { ok: true, scheduledAt: null };

  const windowStart = new Date(Math.min(...spans.map((span) => span.startMs)));
  const windowEnd = new Date(Math.max(...spans.map((span) => span.endMs)));
  const room = await checkResourceAvailability(
    supabase,
    missingRooms,
    windowStart,
    windowEnd,
    bookingId,
  );
  if (!room.available) {
    return {
      ok: false,
      status: 409,
      code: "RESOURCE_CONFLICT",
      message: "A required room or piece of equipment is full for this time. Choose another time.",
    };
  }

  try {
    await assignResourcesToBooking(
      supabase,
      missingRooms.map((resourceId) => ({
        booking_id: bookingId,
        resource_id: resourceId,
        scheduled_start_at: windowStart.toISOString(),
        scheduled_end_at: windowEnd.toISOString(),
      })),
    );
  } catch {
    return {
      ok: false,
      status: 409,
      code: "RESOURCE_CONFLICT",
      message: "A required room or piece of equipment is full for this time. Choose another time.",
    };
  }

  return { ok: true, scheduledAt: null };
}

/** A visit that moved to the client frees its salon room and chair. Equipment stays. */
export async function releaseSalonFloorResources(
  supabase: SupabaseClient,
  bookingId: string,
): Promise<void> {
  try {
    const { data: rows, error } = await supabase
      .from("booking_resources")
      .select("id, resource_id")
      .eq("booking_id", bookingId);
    if (error) {
      if (error.code === "42P01") return;
      console.error("releaseSalonFloorResources", error);
      return;
    }
    const assignments = ((rows ?? []) as Array<{ id?: string; resource_id?: string }>)
      .map((row) => ({ id: String(row.id ?? ""), resource_id: String(row.resource_id ?? "") }))
      .filter((row) => row.id && row.resource_id);
    if (assignments.length === 0) return;
    const { data: resources, error: typeError } = await supabase
      .from("resources")
      .select("id, resource_type")
      .in("id", assignments.map((row) => row.resource_id));
    if (typeError) {
      console.error("releaseSalonFloorResources", typeError);
      return;
    }
    const typeById: Record<string, string | null | undefined> = {};
    for (const resource of (resources ?? []) as Array<{ id?: string; resource_type?: string | null }>) {
      if (resource.id) typeById[resource.id] = resource.resource_type;
    }
    const dropIds = salonFloorAssignmentIds(assignments, typeById);
    if (dropIds.length === 0) return;
    const { error: deleteError } = await supabase.from("booking_resources").delete().in("id", dropIds);
    if (deleteError) console.error("releaseSalonFloorResources", deleteError);
  } catch (error) {
    console.error("releaseSalonFloorResources", error);
  }
}

/** Hold each visit's required room. The first full room stops the rest. */
export async function holdRequiredRoomsForBookings(
  supabase: SupabaseClient,
  bookingIds: string[],
): Promise<SeatWaitingClientResult> {
  for (const bookingId of [...new Set(bookingIds.filter(Boolean))]) {
    const result = await holdRequiredRoomsForScheduledVisit(supabase, bookingId);
    if (!result.ok) return result;
  }
  return { ok: true, scheduledAt: null };
}
