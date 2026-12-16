/**
 * Resource Assignment Utilities
 * Handles resource assignment to bookings and conflict checking
 */

import { SupabaseClient } from '@supabase/supabase-js';

export interface ResourceRequirement {
  resource_id: string;
  required: boolean; // If false, resource is optional
}

export interface ResourceAssignment {
  booking_id: string;
  booking_service_id?: string;
  resource_id: string;
  scheduled_start_at: string;
  scheduled_end_at: string;
}

/**
 * Check if resources are available for a time slot
 */
export async function checkResourceAvailability(
  supabase: SupabaseClient,
  resourceIds: string[],
  startAt: Date,
  endAt: Date,
  excludeBookingId?: string,
  excludeGroupBookingId?: string,
  seatsNeededByResource?: Record<string, number>,
): Promise<{ available: boolean; conflicts: Array<{ resource_id: string; reason: string }> }> {
  if (resourceIds.length === 0) {
    return { available: true, conflicts: [] };
  }

  const conflicts: Array<{ resource_id: string; reason: string }> = [];

  // Check each resource
  for (const resourceId of resourceIds) {
    // Get resource capacity
    const { data: resource } = await supabase
      .from('resources')
      .select('id, capacity')
      .eq('id', resourceId)
      .single();

    if (!resource) {
      conflicts.push({ resource_id: resourceId, reason: 'Resource not found' });
      continue;
    }

    // Count concurrent bookings for this resource, excluding cancelled/no-show
    // to match the SQL lock_booking_resources_for_update status filter
    const { data: existingBookings, error } = await supabase
      .from('booking_resources')
      .select('id, booking_id, bookings!inner(status, group_booking_id)')
      .eq('resource_id', resourceId)
      .lt('scheduled_start_at', endAt.toISOString())
      .gt('scheduled_end_at', startAt.toISOString())
      // Must mirror the canonical status filter in
      // `lock_booking_resources_for_update` (migration 475) so availability
      // checks and the DB-level lock agree on which bookings still occupy the
      // slot. NOTE: 'failed' is NOT a `booking_status` enum value — including it
      // as a literal raises 22P02 against the enum column (see migration 475),
      // so the filter must list only cancelled + no_show.
      .not('bookings.status', 'in', '("cancelled","no_show")')
      .neq('booking_id', excludeBookingId || '00000000-0000-0000-0000-000000000000');

    if (error) {
      console.error('Error checking resource availability:', error);
      conflicts.push({ resource_id: resourceId, reason: 'Error checking availability' });
      continue;
    }

    const occupiedRows = (existingBookings ?? []).filter((row) => {
      const booking = (row as { bookings?: { group_booking_id?: string | null } }).bookings;
      if (
        excludeGroupBookingId &&
        booking?.group_booking_id &&
        String(booking.group_booking_id) === excludeGroupBookingId
      ) {
        return false;
      }
      return true;
    });

    // Null capacity matches the booking insert, which treats it as one person.
    // A treatment room with capacity 4 stays open until four people overlap.
    const capacity = resource.capacity == null ? 1 : Number(resource.capacity);
    const concurrentCount = occupiedRows.length;
    const seatsNeeded = Math.max(1, Number(seatsNeededByResource?.[resourceId] ?? 1) || 1);
    if (!roomSeatsFit(capacity, concurrentCount, seatsNeeded)) {
      conflicts.push({
        resource_id: resourceId,
        reason: `Resource at capacity (${Number.isFinite(capacity) ? capacity : 0})`,
      });
    }
  }

  return {
    available: conflicts.length === 0,
    conflicts,
  };
}

/**
 * Assign resources to a booking
 */
export async function assignResourcesToBooking(
  supabase: SupabaseClient,
  assignments: ResourceAssignment[]
): Promise<void> {
  if (assignments.length === 0) {
    return;
  }

  const { error } = await supabase
    .from('booking_resources')
    .insert(assignments);

  if (error) {
    throw new Error(`Failed to assign resources: ${error.message}`);
  }
}

export interface OfferingResourceLink {
  offering_id: string;
  resource_id: string;
  required: boolean;
  /** room and chair stay at the salon. equipment and other can travel. */
  resource_type?: string | null;
}

/** Assignment rows whose resource is a salon room or chair. */
export function salonFloorAssignmentIds(
  rows: Array<{ id: string; resource_id: string }>,
  resourceTypeById: Record<string, string | null | undefined>,
): string[] {
  return rows
    .filter((row) => isSalonFloorResource(resourceTypeById[row.resource_id]))
    .map((row) => row.id);
}

/** A room or chair is used only when the client comes to the salon. */
export function isSalonFloorResource(resourceType: string | null | undefined): boolean {
  const type = (resourceType ?? "room").trim().toLowerCase();
  return type === "" || type === "room" || type === "chair";
}

/**
 * A house call does not take a salon room or chair.
 * Equipment linked to the service still applies. A salon visit keeps every link.
 */
export function linksForVisitMode<T extends { resource_type?: string | null }>(
  links: T[],
  locationOrMode: string | null | undefined,
): T[] {
  const atHome = locationOrMode === "at_home" || locationOrMode === "mobile";
  if (!atHome) return links;
  return links.filter((link) => !isSalonFloorResource(link.resource_type));
}

/**
 * Required + optional resource links for the given offerings, limited to
 * active resources (matching the public resource list customers pick from).
 *
 * Pass a service-role client: the public RLS policy on `offering_resources`
 * hides links for inactive offerings, which would silently drop requirements.
 */
export async function getActiveOfferingResourceLinks(
  supabase: SupabaseClient,
  offeringIds: string[]
): Promise<OfferingResourceLink[]> {
  const ids = [...new Set(offeringIds.filter(Boolean))];
  if (ids.length === 0) return [];

  const { data, error } = await supabase
    .from('offering_resources')
    .select('offering_id, resource_id, required, resources!inner(is_active, resource_type)')
    .in('offering_id', ids)
    .eq('resources.is_active', true);

  if (error) {
    if (error.code === '42P01') {
      return [];
    }
    console.error('Error loading offering resources:', error);
    return [];
  }

  return ((data ?? []) as Array<{
    offering_id: string;
    resource_id: string;
    required: boolean;
    resources?: { resource_type?: string | null } | Array<{ resource_type?: string | null }> | null;
  }>).map((row) => {
    const resource = Array.isArray(row.resources) ? row.resources[0] : row.resources;
    return {
      offering_id: row.offering_id,
      resource_id: row.resource_id,
      required: row.required === true,
      resource_type: resource?.resource_type ?? "room",
    };
  });
}

/**
 * Resources a booking must hold: every required link, plus customer-selected
 * resources that are actually linked to one of the booked offerings.
 * Unlinked ids are dropped so a client cannot reserve arbitrary resources.
 */
export function resolveBookingResourceIds(
  links: OfferingResourceLink[],
  selectedResourceIds?: string[] | null
): string[] {
  const linked = new Set(links.map((l) => l.resource_id));
  const required = links.filter((l) => l.required).map((l) => l.resource_id);
  const selected = (selectedResourceIds ?? []).filter(
    (id) => typeof id === 'string' && linked.has(id)
  );
  return [...new Set([...required, ...selected])];
}

/** `offeringA|offeringB,offeringA` — one person per comma, that person's services inside the pipes. */
export function parseParticipantServicesParam(raw: string | null | undefined): string[][] {
  if (!raw?.trim()) return [];
  return raw
    .split(",")
    .map((person) => person.split("|").map((id) => id.trim()).filter(Boolean))
    .filter((person) => person.length > 0);
}

/**
 * Seats each linked room must hold for this party.
 * One person with two services still takes one seat in a shared room.
 */
export function seatCountsForParticipantOfferings(
  participants: string[][],
  links: OfferingResourceLink[],
): Record<string, number> {
  if (participants.length === 0 || links.length === 0) return {};
  const lines = participants.flatMap((offeringIds, index) =>
    offeringIds.map((offeringId) => ({
      offering_id: offeringId,
      group_participant_id: String(index),
    })),
  );
  const counts: Record<string, number> = {};
  for (const resourceId of new Set(links.map((link) => link.resource_id))) {
    const people = peopleNeedingResource(lines, links, resourceId);
    if (people > 1) counts[resourceId] = people;
  }
  return counts;
}

/**
 * How many people in this visit need the room at the same time.
 * One person with several services still takes one seat. Each group guest takes their own.
 */
export function peopleNeedingResource(
  lines: Array<{ offering_id?: string | null; group_participant_id?: string | null; guest_name?: string | null }>,
  links: OfferingResourceLink[],
  resourceId: string,
): number {
  const offerings = new Set(
    links.filter((link) => link.resource_id === resourceId).map((link) => link.offering_id),
  );
  const people = new Set<string>();
  for (const line of lines) {
    const offeringId = line.offering_id ?? "";
    if (!offeringId || !offerings.has(offeringId)) continue;
    people.add(line.group_participant_id || line.guest_name || "primary");
  }
  return people.size;
}

/** A room fits when the people already there plus the people moving in do not pass its capacity. Null capacity is one seat. */
export function roomSeatsFit(
  capacity: number | null | undefined,
  outsiders: number,
  moving: number,
): boolean {
  const seats = capacity == null ? 1 : Number(capacity);
  if (!Number.isFinite(seats) || seats <= 0) return false;
  return outsiders + moving <= seats;
}

/**
 * After a shared time shift, every room already reserved by these bookings
 * still has a seat for each of them. Bookings in the set are the ones moving,
 * so they are not counted as people already in the room.
 */
export async function reservedRoomsFitAfterShift(
  supabase: SupabaseClient,
  bookingIds: string[],
  deltaMs: number,
): Promise<boolean> {
  if (bookingIds.length === 0 || !Number.isFinite(deltaMs) || deltaMs === 0) return true;
  const { data: rows, error } = await supabase
    .from("booking_resources")
    .select("booking_id, resource_id, scheduled_start_at, scheduled_end_at")
    .in("booking_id", bookingIds);
  if (error) {
    if (error.code === "42P01") return true;
    console.error("reservedRoomsFitAfterShift", error);
    return false;
  }
  if (!rows?.length) return true;

  const byResource = new Map<string, Array<{ start: number; end: number }>>();
  for (const row of rows) {
    const resourceId = String((row as { resource_id?: string }).resource_id ?? "");
    const start = new Date(String((row as { scheduled_start_at?: string }).scheduled_start_at)).getTime() + deltaMs;
    const end = new Date(String((row as { scheduled_end_at?: string }).scheduled_end_at)).getTime() + deltaMs;
    if (!resourceId || !Number.isFinite(start) || !Number.isFinite(end)) continue;
    const list = byResource.get(resourceId) ?? [];
    list.push({ start, end });
    byResource.set(resourceId, list);
  }

  for (const [resourceId, intervals] of byResource) {
    const { data: resource, error: resourceError } = await supabase
      .from("resources")
      .select("capacity")
      .eq("id", resourceId)
      .maybeSingle();
    if (resourceError || !resource) return false;
    const spanStart = new Date(Math.min(...intervals.map((interval) => interval.start))).toISOString();
    const spanEnd = new Date(Math.max(...intervals.map((interval) => interval.end))).toISOString();
    const { data: existing, error: occupiedError } = await supabase
      .from("booking_resources")
      .select("booking_id, bookings!inner(status)")
      .eq("resource_id", resourceId)
      .lt("scheduled_start_at", spanEnd)
      .gt("scheduled_end_at", spanStart)
      .not("bookings.status", "in", '("cancelled","no_show")');
    if (occupiedError) return false;
    const outsiders = (existing ?? []).filter((row) => {
      const bookingId = String((row as { booking_id?: string }).booking_id ?? "");
      return !bookingIds.includes(bookingId);
    }).length;
    const capacity = (resource as { capacity?: number | null }).capacity;
    if (!roomSeatsFit(capacity, outsiders, intervals.length)) return false;
  }
  return true;
}

/**
 * Get required (active) resources for an offering
 */
export async function getRequiredResourcesForOffering(
  supabase: SupabaseClient,
  offeringId: string,
  locationOrMode?: string | null,
): Promise<string[]> {
  const links = linksForVisitMode(
    await getActiveOfferingResourceLinks(supabase, [offeringId]),
    locationOrMode,
  );
  return links.filter((l) => l.required).map((l) => l.resource_id);
}
