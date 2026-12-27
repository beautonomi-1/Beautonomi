export interface BookingAlertRow {
  id: string;
  group_booking_id?: string | null;
  status: string;
  db_status?: string | null;
  booking_number?: string;
  customer_id?: string;
  scheduled_at?: string;
}

export function shouldAlertForBooking(row: BookingAlertRow): boolean {
  const status = String(row.db_status || row.status || "").toLowerCase();
  return ["pending", "booked", "confirmed", "pending_payment"].includes(status);
}

/** Alert on UPDATE only when the booking becomes newly alert-worthy. */
export function shouldAlertForBookingUpdate(
  newRow: BookingAlertRow,
  oldRow: BookingAlertRow | null | undefined,
): boolean {
  if (!shouldAlertForBooking(newRow)) return false;
  if (!oldRow) return true;
  return shouldAlertForBooking(newRow) && !shouldAlertForBooking(oldRow);
}

const suppressedGroupIds = new Set<string>();
const suppressedBookingIds = new Set<string>();
const SUPPRESS_TTL_MS = 5 * 60 * 1000;

function scheduleSuppressClear(id: string, set: Set<string>): void {
  setTimeout(() => set.delete(id), SUPPRESS_TTL_MS);
}

/** Skip alerts for bookings created on this device (group create flow). */
export function suppressBookingAlertsForGroup(groupBookingId: string, childBookingIds?: string[]): void {
  const gid = groupBookingId.trim();
  if (gid) {
    suppressedGroupIds.add(gid);
    scheduleSuppressClear(gid, suppressedGroupIds);
  }
  for (const id of childBookingIds ?? []) {
    const bid = id.trim();
    if (!bid) continue;
    suppressedBookingIds.add(bid);
    scheduleSuppressClear(bid, suppressedBookingIds);
  }
}

/** Test-only: clears in-memory suppress sets. */
export function resetBookingAlertSuppressionForTests(): void {
  suppressedGroupIds.clear();
  suppressedBookingIds.clear();
}

function isSuppressed(row: BookingAlertRow): boolean {
  if (suppressedBookingIds.has(row.id)) return true;
  const gid = row.group_booking_id?.trim();
  return Boolean(gid && suppressedGroupIds.has(gid));
}

export type BookingAlertDispatch = {
  showIndividualAlert: (row: BookingAlertRow) => void;
  showGroupAlert: (groupBookingId: string) => void;
};

/**
 * Dedupes individual booking ids and consolidates group child inserts into one alert.
 * When the app is inactive, rows are queued (not marked seen) for flush on foreground.
 */
export function handleBookingAlertRow(
  row: BookingAlertRow,
  seenBookingIds: Set<string>,
  seenGroupBookingIds: Set<string>,
  appStateActive: boolean,
  dispatch: BookingAlertDispatch,
  pendingWhenInactive: BookingAlertRow[],
  options?: { isUpdate?: boolean; oldRow?: BookingAlertRow | null },
): void {
  if (isSuppressed(row)) return;
  if (options?.isUpdate) {
    if (!shouldAlertForBookingUpdate(row, options.oldRow)) return;
  } else if (!shouldAlertForBooking(row)) {
    return;
  }
  if (seenBookingIds.has(row.id)) return;

  if (!appStateActive) {
    pendingWhenInactive.push(row);
    return;
  }

  dispatchBookingAlertRow(row, seenBookingIds, seenGroupBookingIds, dispatch);
}

export function dispatchBookingAlertRow(
  row: BookingAlertRow,
  seenBookingIds: Set<string>,
  seenGroupBookingIds: Set<string>,
  dispatch: BookingAlertDispatch,
): void {
  if (isSuppressed(row)) return;
  if (!shouldAlertForBooking(row)) return;
  if (seenBookingIds.has(row.id)) return;
  seenBookingIds.add(row.id);

  const groupId = row.group_booking_id?.trim();
  if (groupId) {
    if (seenGroupBookingIds.has(groupId)) return;
    seenGroupBookingIds.add(groupId);
    dispatch.showGroupAlert(groupId);
    return;
  }

  dispatch.showIndividualAlert(row);
}

/** Flush rows that arrived while the app was backgrounded. */
export function flushPendingBookingAlerts(
  pending: BookingAlertRow[],
  seenBookingIds: Set<string>,
  seenGroupBookingIds: Set<string>,
  dispatch: BookingAlertDispatch,
): void {
  if (pending.length === 0) return;
  const batch = pending.splice(0, pending.length);
  for (const row of batch) {
    dispatchBookingAlertRow(row, seenBookingIds, seenGroupBookingIds, dispatch);
  }
}