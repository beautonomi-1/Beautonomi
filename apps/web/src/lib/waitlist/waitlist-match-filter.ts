/**
 * PostgREST `or` value. A missing id must not be sent as `eq.null` or
 * `eq.undefined`: that rejects the whole waitlist query, so nobody is notified.
 * With no id, only rows that did not ask for a specific value still match.
 */
export function nullableEqOr(column: string, value: string | null | undefined): string {
  const token = typeof value === "string" ? value.trim() : "";
  if (!token || token === "null" || token === "undefined" || /[^0-9A-Za-z-]/.test(token)) {
    return `${column}.is.null`;
  }
  return `${column}.is.null,${column}.eq.${token}`;
}

export const WAITLIST_ENTRY_NOTE_MARKER = "Original waitlist entry: ";

export function waitlistBookingNotes(entryId: string): string {
  return `Auto-booked from waitlist. ${WAITLIST_ENTRY_NOTE_MARKER}${entryId}`;
}

export function waitlistEntryIdFromBookingNotes(notes: string | null | undefined): string | null {
  if (!notes) return null;
  const at = notes.indexOf(WAITLIST_ENTRY_NOTE_MARKER);
  if (at < 0) return null;
  const entryId = notes.slice(at + WAITLIST_ENTRY_NOTE_MARKER.length).trim().slice(0, 36);
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(entryId)
    ? entryId
    : null;
}

const CLOSED_BOOKING_STATUSES = new Set(["cancelled", "no_show"]);

export function bookingIdByWaitlistEntry(
  rows: Array<{ id: string; notes?: string | null; status?: string | null; created_at?: string | null }>,
  entryIds: string[],
): Map<string, string> {
  const wanted = new Set(entryIds);
  const out = new Map<string, string>();
  const chosen = new Map<string, { closed: boolean; createdAt: number }>();
  for (const row of rows) {
    const entryId = waitlistEntryIdFromBookingNotes(row.notes);
    if (!entryId || !wanted.has(entryId)) continue;
    const closed = CLOSED_BOOKING_STATUSES.has(String(row.status || "").toLowerCase());
    const createdAt = Date.parse(row.created_at || "") || 0;
    const current = chosen.get(entryId);
    if (!current) {
      out.set(entryId, row.id);
      chosen.set(entryId, { closed, createdAt });
      continue;
    }
    const liveReplacesClosed = current.closed && !closed;
    const newerSameKind = current.closed === closed && createdAt > current.createdAt;
    if (liveReplacesClosed || newerSameKind) {
      out.set(entryId, row.id);
      chosen.set(entryId, { closed, createdAt });
    }
  }
  return out;
}
