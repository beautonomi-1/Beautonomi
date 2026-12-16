import {
  WAITLIST_ENTRY_NOTE_MARKER,
  bookingIdByWaitlistEntry,
} from "@/lib/waitlist/waitlist-match-filter";

/** Booking created from a waitlist row. The table has no booking_id column; the note carries the entry id. */
export async function heldBookingIdsForCustomer(
  supabase: { from: (table: string) => any },
  customerId: string,
  entryIds: string[],
): Promise<Map<string, string>> {
  const ids = entryIds.filter((id) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id),
  );
  if (!customerId || ids.length === 0) return new Map();
  return heldBookingIdsForScope(supabase, { customerId }, ids);
}

/** Same note lookup, limited to one salon's appointments. */
export async function heldBookingIdsForProvider(
  supabase: { from: (table: string) => any },
  providerId: string,
  entryIds: string[],
): Promise<Map<string, string>> {
  const ids = entryIds.filter((id) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id),
  );
  if (!providerId || ids.length === 0) return new Map();
  return heldBookingIdsForScope(supabase, { providerId }, ids);
}

async function heldBookingIdsForScope(
  supabase: { from: (table: string) => any },
  scope: { customerId?: string; providerId?: string },
  ids: string[],
): Promise<Map<string, string>> {
  if (ids.length === 0 || (!scope.customerId && !scope.providerId)) return new Map();
  let query = supabase.from("bookings").select("id, notes, status, created_at");
  if (scope.customerId) query = query.eq("customer_id", scope.customerId);
  if (scope.providerId) query = query.eq("provider_id", scope.providerId);
  const filter = ids
    .map((id) => `notes.ilike."%${WAITLIST_ENTRY_NOTE_MARKER}${id}%"`)
    .join(",");
  const { data, error } = await query
    .or(filter)
    .order("created_at", { ascending: false })
    .limit(Math.min(Math.max(ids.length * 5, ids.length), 500));
  if (error || !data) return new Map();
  return bookingIdByWaitlistEntry(data, ids);
}
