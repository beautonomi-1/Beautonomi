/**
 * Load Availability Constraints
 * Queries database for staff shifts, time blocks, and existing bookings
 */

import { SupabaseClient } from '@supabase/supabase-js';
import { getSupabaseAdmin } from '@/lib/supabase/admin';
import type {
  StaffShift,
  TimeBlock,
  BookingService,
  AvailabilityConstraints,
} from './types';

/** Placeholder for synthetic rows derived from `booking_holds` (blocked window only). */
const HOLD_SYNTHETIC_OFFERING_ID = '00000000-0000-0000-0000-000000000000';
import { expandRecurringPattern } from './time-utils';
import { loadPublicCalendarParityBookings } from './public-calendar-parity-bookings';
import {
  parseSyntheticProviderStaffId,
  SYNTHETIC_PROVIDER_STAFF_PREFIX,
} from '@beautonomi/utils';

export { parseSyntheticProviderStaffId };

const DAY_KEYS = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
] as const;

const ALL_DAY_KEYS_SET = new Set([
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
]);

function dayIndexForDateKey(date: string): number {
  const parsed = new Date(`${date}T12:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) ? parsed.getUTCDay() : 0;
}

function dayKeyForDateKey(date: string): (typeof DAY_KEYS)[number] {
  return DAY_KEYS[dayIndexForDateKey(date)] ?? 'sunday';
}

/**
 * Empty working_hours means "no explicit operating-hours constraint".
 * Do not impose a 09:00 start here: providers can create appointments before
 * 09:00, and the customer availability view must not hide those early slots
 * unless real staff/location hours say they are closed.
 */
const DEFAULT_OPEN = '00:00';
const DEFAULT_CLOSE = '23:59';

/**
 * Working hours can be stored in two formats depending on the UI that saved them:
 *
 * Format A (availability engine / mobile provider app):
 *   { monday: { is_open: true, open_time: "09:00", close_time: "18:00" } }
 *
 * Format B (web operating-hours settings page / OperatingHoursEditor component):
 *   { monday: { open: "09:00", close: "18:00", closed: false } }
 *
 * resolveWorkingHoursDay handles both so either save path produces valid shifts.
 */
type WorkingHoursDay = {
  // Format A
  is_open?: boolean;
  open_time?: string;
  close_time?: string;
  // Format B
  open?: string;
  close?: string;
  closed?: boolean;
};

/**
 * Resolve one day from working_hours JSON.
 * Empty `{}` → defaults all 7 days to open (DEFAULT_OPEN–DEFAULT_CLOSE).
 * If the org set any day keys but omitted this day → closed (partial schedule).
 */
function resolveWorkingHoursDay(
  wh: Record<string, WorkingHoursDay>,
  dayKey: (typeof DAY_KEYS)[number]
): { open: boolean; openTime: string; closeTime: string } | null {
  const hasAnyKeys = Object.keys(wh).length > 0;
  const day = wh[dayKey];
  const isKnownDay = ALL_DAY_KEYS_SET.has(dayKey);

  if (!hasAnyKeys) {
    if (!isKnownDay) return null;
    return { open: true, openTime: DEFAULT_OPEN, closeTime: DEFAULT_CLOSE };
  }

  if (day === undefined) {
    return null;
  }

  // Detect closed: Format A uses is_open===false, Format B uses closed===true
  const isClosed = day.is_open === false || day.closed === true;
  if (isClosed) {
    return null;
  }

  // Resolve times: prefer Format A keys, fall back to Format B keys
  const openTime = (day.open_time || day.open || DEFAULT_OPEN).trim();
  const closeTime = (day.close_time || day.close || DEFAULT_CLOSE).trim();

  return { open: true, openTime, closeTime };
}

/**
 * Fetch the primary location's working_hours JSON for a provider.
 * Returns null if no active location exists.
 */
async function getPrimaryLocationWorkingHours(
  db: SupabaseClient,
  providerId: string,
  locationId?: string | null
): Promise<Record<string, WorkingHoursDay> | null> {
  let query = db
    .from('provider_locations')
    .select('id, working_hours')
    .eq('provider_id', providerId)
    .eq('is_active', true);

  if (locationId) {
    query = query.eq('id', locationId);
  } else {
    query = query.order('is_primary', { ascending: false }).order('created_at', { ascending: true });
  }

  const { data: locs, error } = await query.limit(1);

  if (error || !locs?.length) return null;

  const raw = locs[0].working_hours;
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const wh = raw as Record<string, WorkingHoursDay>;
  if (Object.keys(wh).length === 0) return null;

  return wh;
}

/**
 * Apply location operating hours as a hard constraint on staff shifts.
 * Called only when the location has explicit day-keyed hours.
 * Closed days yield no shifts; open days clamp shift windows to the location window.
 */
function constrainShiftsToLocationHours(
  staffShifts: StaffShift[],
  locationWh: Record<string, WorkingHoursDay>,
  date: string
): StaffShift[] {
  const dayKey = dayKeyForDateKey(date);
  const resolved = resolveWorkingHoursDay(locationWh, dayKey);

  if (!resolved) {
    return [];
  }

  const toMin = (t: string): number => {
    const parts = t.split(":").map(Number);
    return (parts[0] || 0) * 60 + (parts[1] || 0);
  };
  const fromMin = (m: number): string =>
    `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}:00`;

  const locOpenMin = toMin(resolved.openTime);
  const locCloseMin = toMin(resolved.closeTime);

  return staffShifts
    .map((s) => {
      const sStart = toMin(s.start_time);
      const sEnd = toMin(s.end_time);
      const clampedStart = Math.max(sStart, locOpenMin);
      const clampedEnd = Math.min(sEnd, locCloseMin);
      return {
        ...s,
        start_time: fromMin(clampedStart),
        end_time: fromMin(clampedEnd),
      };
    })
    .filter((s) => toMin(s.start_time) < toMin(s.end_time));
}

/**
 * Primary active location hours (same ordering as public availability: primary first).
 * Uses the same `working_hours` resolution as staff JSON (empty `{}` → all 7 days default; partial keys apply).
 */
async function buildStaffShiftsFromPrimaryLocation(
  db: SupabaseClient,
  providerId: string,
  date: string,
  staffIdForShift: string,
  locationId?: string | null
): Promise<StaffShift[]> {
  let query = db
    .from('provider_locations')
    .select('id, working_hours')
    .eq('provider_id', providerId)
    .eq('is_active', true);

  if (locationId) {
    query = query.eq('id', locationId);
  } else {
    query = query.order('is_primary', { ascending: false }).order('created_at', { ascending: true });
  }

  const { data: locs, error } = await query.limit(1);

  if (error || !locs?.length) {
    return [];
  }

  const raw = locs[0].working_hours;
  const wh: Record<string, WorkingHoursDay> =
    raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, WorkingHoursDay>)
      : {};

  const dayKey = dayKeyForDateKey(date);
  const resolved = resolveWorkingHoursDay(wh, dayKey);
  if (!resolved) {
    return [];
  }

  const normalize = (t: string) => {
    if (t.length >= 8) return t;
    if (t.length === 5) return `${t}:00`;
    return `${t}:00`;
  };

  return [
    {
      id: `primary-location-fallback-${locs[0].id}-${date}`,
      staff_id: staffIdForShift,
      date,
      start_time: normalize(resolved.openTime),
      end_time: normalize(resolved.closeTime),
      is_recurring: false,
    },
  ];
}

/**
 * When staff_shifts rows are missing (common if the team only set weekly hours in UI),
 * derive a single shift from provider_staff.working_hours for that weekday.
 * Matches the spirit of /api/public/providers/[slug]/availability (working_hours JSON).
 *
 * When `working_hours` is `{}` and `providerId` is set, primary location hours are tried **before**
 * the generic Mon–Fri default (solo / salon-driven hours).
 */
async function buildStaffShiftsFromWorkingHoursFallback(
  supabase: SupabaseClient,
  db: SupabaseClient,
  staffId: string,
  date: string,
  providerId?: string,
  locationId?: string | null
): Promise<StaffShift[]> {
  const { data: row, error } = await supabase
    .from('provider_staff')
    .select('working_hours')
    .eq('id', staffId)
    .maybeSingle();

  if (error || !row) {
    return [];
  }

  const raw = row.working_hours;
  const wh: Record<string, WorkingHoursDay> =
    raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, WorkingHoursDay>)
      : {};

  const hasAnyKeys = Object.keys(wh).length > 0;
  const dayKey = dayKeyForDateKey(date);

  if (!hasAnyKeys && providerId) {
    const fromLoc = await buildStaffShiftsFromPrimaryLocation(db, providerId, date, staffId, locationId);
    if (fromLoc.length > 0) {
      return fromLoc;
    }
  }

  const resolved = resolveWorkingHoursDay(wh, dayKey);
  if (!resolved) {
    return [];
  }

  const normalize = (t: string) => {
    if (t.length >= 8) return t;
    if (t.length === 5) return `${t}:00`;
    return `${t}:00`;
  };

  return [
    {
      id: `working-hours-fallback-${staffId}-${date}`,
      staff_id: staffId,
      date,
      start_time: normalize(resolved.openTime),
      end_time: normalize(resolved.closeTime),
      is_recurring: false,
    },
  ];
}

/** Weekly template from staff_schedules (portal UI). Not used when absent — then working_hours fallback applies. */
type StaffScheduleDayResult =
  | { kind: 'none' }
  | { kind: 'closed' }
  | { kind: 'open'; shifts: StaffShift[] };

async function resolveStaffScheduleForDate(
  supabase: SupabaseClient,
  staffId: string,
  date: string
): Promise<StaffScheduleDayResult> {
  const dayOfWeek = dayIndexForDateKey(date);
  const { data: row, error } = await supabase
    .from('staff_schedules')
    .select('start_time, end_time, is_working')
    .eq('staff_id', staffId)
    .eq('day_of_week', dayOfWeek)
    .maybeSingle();

  if (error || !row) {
    return { kind: 'none' };
  }
  if (row.is_working === false) {
    return { kind: 'closed' };
  }

  const normalize = (t: string) => {
    const s = typeof t === 'string' ? t : String(t);
    if (s.length >= 8) return s;
    if (s.length === 5) return `${s}:00`;
    return `${s}:00`;
  };

  if (row.start_time == null || row.end_time == null) {
    return { kind: 'none' };
  }

  const start = normalize(String(row.start_time));
  const end = normalize(String(row.end_time));

  return {
    kind: 'open',
    shifts: [
      {
        id: `staff-schedule-${staffId}-${date}`,
        staff_id: staffId,
        date,
        start_time: start,
        end_time: end,
        is_recurring: false,
      },
    ],
  };
}

/**
 * Check if staff member has work hours enabled
 */
export async function checkWorkHoursEnabled(
  supabase: SupabaseClient,
  staffId: string | null
): Promise<boolean> {
  if (!staffId) {
    return false;
  }

  const { data: staffData, error } = await supabase
    .from('provider_staff')
    .select('work_hours_enabled')
    .eq('id', staffId)
    .single();

  if (error || !staffData) {
    // Default to false (use location hours) when lookup fails
    return false;
  }

  return staffData.work_hours_enabled ?? false;
}

/**
 * Load staff shifts for a given staff member and date
 * Returns empty array if work_hours_enabled is false
 */
export async function loadStaffShifts(
  supabase: SupabaseClient,
  staffId: string | null,
  date: string
): Promise<StaffShift[]> {
  if (!staffId) {
    return [];
  }

  if (staffId.startsWith(SYNTHETIC_PROVIDER_STAFF_PREFIX)) {
    return [];
  }

  // Check if work hours are enabled for this staff member
  const workHoursEnabled = await checkWorkHoursEnabled(supabase, staffId);

  // If work hours are disabled, return empty array (staff is not constrained by shifts)
  if (!workHoursEnabled) {
    return [];
  }

  // Query shifts for the specific date
  const { data: shifts, error } = await supabase
    .from('staff_shifts')
    .select('*')
    .eq('staff_id', staffId)
    .eq('date', date);

  if (error) {
    console.error('Error loading staff shifts:', error);
    return [];
  }

  if (!shifts) {
    return [];
  }

  // Also check for recurring shifts
  const { data: recurringShifts, error: recurringError } = await supabase
    .from('staff_shifts')
    .select('*')
    .eq('staff_id', staffId)
    .eq('is_recurring', true);

  if (!recurringError && recurringShifts) {
    const expandedRecurring = recurringShifts
      .filter((shift) => {
        if (!shift.recurring_pattern) return false;
        return expandRecurringPattern(
          shift.recurring_pattern as any,
          shift.date,
          date
        );
      })
      .map((shift) => ({
        ...shift,
        date, // Override date with target date
        is_recurring: false, // Mark as expanded
      }));

    return [...(shifts || []), ...expandedRecurring] as StaffShift[];
  }

  return (shifts || []) as StaffShift[];
}

function dedupeTimeBlocksById(rows: TimeBlock[]): TimeBlock[] {
  const m = new Map<string, TimeBlock>();
  for (const r of rows) {
    m.set(r.id, r);
  }
  return [...m.values()];
}

async function loadActiveStaffIdsForProvider(
  db: SupabaseClient,
  providerId: string
): Promise<string[]> {
  const { data, error } = await db
    .from('provider_staff')
    .select('id')
    .eq('provider_id', providerId)
    .eq('is_active', true);
  if (error || !data) return [];
  return data.map((r) => r.id).filter(Boolean);
}

function expandRecurringTimeBlocksForDate(
  recurringBlocks: TimeBlock[],
  date: string
): TimeBlock[] {
  if (!recurringBlocks.length) return [];

  const targetDateObj = new Date(`${date}T12:00:00.000Z`);
  const targetDayOfWeek = dayIndexForDateKey(date);

  return recurringBlocks
    .filter((block) => {
      const originalDate = new Date(`${block.date}T12:00:00.000Z`);
      if (targetDateObj < originalDate) return false;

      if (block.recurring_pattern) {
        return expandRecurringPattern(block.recurring_pattern as any, block.date, date);
      }

      return originalDate.getUTCDay() === targetDayOfWeek;
    })
    .map((block) => ({
      ...block,
      date,
      is_recurring: false,
    }));
}

/**
 * Load time blocks for a given staff member and date
 */
export async function loadTimeBlocks(
  supabase: SupabaseClient,
  staffId: string | null,
  date: string,
  providerId?: string
): Promise<TimeBlock[]> {
  // Synthetic / org-level runs use staffId=null. Merge provider-wide (staff_id null) blocks
  // with every active staff-scoped block so public availability matches the provider calendar.
  if (!staffId && providerId) {
    const staffIds = await loadActiveStaffIdsForProvider(supabase, providerId);

    const baseDirect = () =>
      supabase
        .from('time_blocks')
        .select('*')
        .eq('date', date)
        .eq('is_active', true)
        .eq('provider_id', providerId);

    const baseRecurring = () =>
      supabase
        .from('time_blocks')
        .select('*')
        .eq('is_recurring', true)
        .eq('is_active', true)
        .lt('date', date)
        .eq('provider_id', providerId);

    const [nullDirect, staffDirect] = await Promise.all([
      baseDirect().is('staff_id', null),
      staffIds.length ? baseDirect().in('staff_id', staffIds) : Promise.resolve({ data: [] as TimeBlock[], error: null }),
    ]);

    if (nullDirect.error) console.error('Error loading time blocks:', nullDirect.error);
    if (staffDirect.error) console.error('Error loading time blocks (staff-scoped):', staffDirect.error);

    const [nullRecurring, staffRecurring] = await Promise.all([
      baseRecurring().is('staff_id', null),
      staffIds.length
        ? baseRecurring().in('staff_id', staffIds)
        : Promise.resolve({ data: [] as TimeBlock[], error: null }),
    ]);

    if (nullRecurring.error) console.error('Error loading recurring time blocks:', nullRecurring.error);
    if (staffRecurring.error) console.error('Error loading recurring time blocks (staff-scoped):', staffRecurring.error);

    const direct = dedupeTimeBlocksById([...(nullDirect.data ?? []), ...(staffDirect.data ?? [])]);
    const recurringRaw = dedupeTimeBlocksById([...(nullRecurring.data ?? []), ...(staffRecurring.data ?? [])]);
    const expandedRecurring = expandRecurringTimeBlocksForDate(recurringRaw, date);

    return dedupeTimeBlocksById([...direct, ...expandedRecurring]);
  }

  // Query time blocks for the specific date.
  // Supabase query builders are immutable — each filter call returns a new object,
  // so every conditional filter must be reassigned.
  let query = supabase
    .from('time_blocks')
    .select('*')
    .eq('date', date)
    .eq('is_active', true);

  if (providerId) {
    query = query.eq('provider_id', providerId);
  }

  if (staffId) {
    query = query.or(`staff_id.eq.${staffId},staff_id.is.null`);
  } else {
    query = query.is('staff_id', null);
  }

  const { data: blocks, error } = await query;

  if (error) {
    console.error('Error loading time blocks:', error);
    return [];
  }

  // Query recurring time blocks that started before or on the target date.
  // Exclude blocks whose original date already matches (they were already captured above).
  let recurringQuery = supabase
    .from('time_blocks')
    .select('*')
    .eq('is_recurring', true)
    .eq('is_active', true)
    .lt('date', date); // only blocks whose origin date is before the target date

  if (providerId) {
    recurringQuery = recurringQuery.eq('provider_id', providerId);
  }

  if (staffId) {
    recurringQuery = recurringQuery.or(`staff_id.eq.${staffId},staff_id.is.null`);
  } else {
    recurringQuery = recurringQuery.is('staff_id', null);
  }

  const { data: recurringBlocks, error: recurringError } = await recurringQuery;

  if (!recurringError && recurringBlocks && recurringBlocks.length > 0) {
    const expandedRecurring = expandRecurringTimeBlocksForDate(recurringBlocks, date);
    return [...(blocks || []), ...expandedRecurring] as TimeBlock[];
  }

  return (blocks || []) as TimeBlock[];
}

/**
 * Load existing bookings for a given staff member and date
 * Includes buffer_minutes, processing_minutes, finishing_minutes from offerings table
 * Applies staff overrides if they exist
 */
export async function loadExistingBookings(
  supabase: SupabaseClient,
  staffId: string | null,
  date: string,
  excludeBookingId?: string,
  excludeGroupBookingId?: string,
): Promise<BookingService[]> {
  if (!staffId) {
    return [];
  }

  // Load staff overrides first
  const { data: staffData } = await supabase
    .from('provider_staff')
    .select('buffer_minutes_override, processing_minutes_override, finishing_minutes_override')
    .eq('id', staffId)
    .single();

  // Query booking_services for the date
  // Join with bookings to filter by status
  // Join with offerings to get buffer_minutes
  let query = supabase
    .from('booking_services')
    .select(`
      id,
      booking_id,
      offering_id,
      staff_id,
      scheduled_start_at,
      scheduled_end_at,
      duration_minutes,
      bookings!inner (
        id,
        status,
        group_booking_id
      ),
      offerings!inner (
        buffer_minutes,
        processing_minutes,
        finishing_minutes
      )
    `)
    .eq('staff_id', staffId)
    .gt('scheduled_end_at', `${date}T00:00:00`)
    .lt('scheduled_start_at', `${date}T23:59:59`)
    .not('bookings.status', 'in', '(cancelled,no_show)');

  if (excludeBookingId) {
    query = query.neq('booking_id', excludeBookingId);
  }

  const { data: bookingServices, error } = await query;

  if (error) {
    console.error('Error loading existing bookings:', error);
    return [];
  }

  if (!bookingServices) {
    return [];
  }

  // Transform to BookingService format, applying staff overrides
  return bookingServices
    .filter((bs: any) => {
      if (
        excludeGroupBookingId &&
        bs.bookings?.group_booking_id &&
        String(bs.bookings.group_booking_id) === excludeGroupBookingId
      ) {
        return false;
      }
      // A no-show never sat, so that time can be booked. A finished visit still
      // occupies until its end is released to the time the client actually left.
      const status = bs.bookings?.status;
      return status !== 'cancelled' && status !== 'no_show';
    })
    .map((bs: any) => {
      // Apply staff overrides if they exist, otherwise use service defaults
      const bufferMinutes = staffData?.buffer_minutes_override ?? bs.offerings?.buffer_minutes ?? 0;
      const processingMinutes = staffData?.processing_minutes_override ?? bs.offerings?.processing_minutes ?? 0;
      const finishingMinutes = staffData?.finishing_minutes_override ?? bs.offerings?.finishing_minutes ?? 0;

      return {
        id: bs.id,
        booking_id: bs.booking_id,
        offering_id: bs.offering_id,
        staff_id: bs.staff_id,
        scheduled_start_at: bs.scheduled_start_at,
        scheduled_end_at: bs.scheduled_end_at,
        duration_minutes: bs.duration_minutes,
        buffer_minutes: bufferMinutes,
        processing_minutes: processingMinutes,
        finishing_minutes: finishingMinutes,
      };
    }) as BookingService[];
}

/**
 * All booking_services for a provider on a calendar day (solo `provider-*` staff id — no real staff row).
 */
async function loadExistingBookingsForProviderOnDate(
  supabase: SupabaseClient,
  providerId: string,
  date: string,
  excludeBookingId?: string,
  excludeGroupBookingId?: string,
): Promise<BookingService[]> {
  let query = supabase
    .from('booking_services')
    .select(`
      id,
      booking_id,
      offering_id,
      staff_id,
      scheduled_start_at,
      scheduled_end_at,
      duration_minutes,
      bookings!inner (
        id,
        status,
        provider_id,
        group_booking_id
      ),
      offerings!inner (
        buffer_minutes,
        processing_minutes,
        finishing_minutes
      )
    `)
    .eq('bookings.provider_id', providerId)
    .gt('scheduled_end_at', `${date}T00:00:00`)
    .lt('scheduled_start_at', `${date}T23:59:59`)
    .not('bookings.status', 'in', '(cancelled,no_show)');

  if (excludeBookingId) {
    query = query.neq('booking_id', excludeBookingId);
  }

  const { data: bookingServices, error } = await query;

  if (error) {
    console.error('Error loading existing bookings for provider:', error);
    return [];
  }

  if (!bookingServices) {
    return [];
  }

  return bookingServices
    .filter((bs: any) => {
      if (
        excludeGroupBookingId &&
        bs.bookings?.group_booking_id &&
        String(bs.bookings.group_booking_id) === excludeGroupBookingId
      ) {
        return false;
      }
      const status = bs.bookings?.status;
      return status !== 'cancelled' && status !== 'no_show';
    })
    .map((bs: any) => {
      const bufferMinutes = bs.offerings?.buffer_minutes ?? 0;
      const processingMinutes = bs.offerings?.processing_minutes ?? 0;
      const finishingMinutes = bs.offerings?.finishing_minutes ?? 0;

      return {
        id: bs.id,
        booking_id: bs.booking_id,
        offering_id: bs.offering_id,
        staff_id: bs.staff_id,
        scheduled_start_at: bs.scheduled_start_at,
        scheduled_end_at: bs.scheduled_end_at,
        duration_minutes: bs.duration_minutes,
        buffer_minutes: bufferMinutes,
        processing_minutes: processingMinutes,
        finishing_minutes: finishingMinutes,
      };
    }) as BookingService[];
}

async function resolveProviderIdFromStaff(
  supabase: SupabaseClient,
  staffId: string
): Promise<string | undefined> {
  const { data } = await supabase
    .from('provider_staff')
    .select('provider_id')
    .eq('id', staffId)
    .maybeSingle();
  return data?.provider_id ?? undefined;
}

/**
 * Active slot holds block the same windows as bookings for availability UI.
 * Uses the same day overlap rule as {@link loadExistingBookings} (naive local date strings).
 */
async function loadActiveBookingHoldsAsSyntheticBookings(
  db: SupabaseClient,
  args: {
    resolvedProviderId?: string;
    syntheticProviderId: string | null;
    effectiveStaffId: string | null;
    date: string;
    excludeHoldId?: string;
  }
): Promise<BookingService[]> {
  const providerId = args.syntheticProviderId ?? args.resolvedProviderId;
  if (!providerId) {
    return [];
  }

  const nowIso = new Date().toISOString();
  const dayStart = `${args.date}T00:00:00`;
  const dayEnd = `${args.date}T23:59:59`;

  let q = db
    .from('booking_holds')
    .select('id, start_at, end_at, staff_id')
    .eq('provider_id', providerId)
    .in('hold_status', ['active', 'consuming'])
    .gt('expires_at', nowIso)
    .gt('end_at', dayStart)
    .lt('start_at', dayEnd);

  if (args.excludeHoldId) {
    q = q.neq('id', args.excludeHoldId);
  }

  if (args.syntheticProviderId) {
    // Solo / “any staff” calendar: every active hold on this provider for the day blocks a slot.
  } else if (args.effectiveStaffId) {
    q = q.or(`staff_id.eq.${args.effectiveStaffId},staff_id.is.null`);
  } else {
    return [];
  }

  const { data, error } = await q;

  if (error) {
    console.error('Error loading booking holds for availability:', error);
    return [];
  }

  if (!data?.length) {
    return [];
  }

  return data.map((h) => ({
    id: `hold:${h.id}`,
    booking_id: `hold:${h.id}`,
    offering_id: HOLD_SYNTHETIC_OFFERING_ID,
    staff_id: h.staff_id ?? args.effectiveStaffId,
    scheduled_start_at: h.start_at as string,
    scheduled_end_at: h.end_at as string,
    duration_minutes: 0,
    buffer_minutes: 0,
    processing_minutes: 0,
    finishing_minutes: 0,
  })) as BookingService[];
}

/**
 * Load provider group bookings (`group_bookings`) that overlap the date window.
 *
 * Group bookings are first-class calendar items created by the provider portal.
 * They do **not** always have matching rows in `bookings` / `booking_services`
 * (the provider flow creates `group_bookings` + `booking_participants` directly),
 * so {@link loadExistingBookings} can't see them. Without this loader a provider
 * could create another booking (single or group) on top of an existing group
 * session with the same staff — a real calendar conflict.
 *
 * Mirrors the treatment of `availability_blocks` in {@link loadBusinessClosedPeriods}:
 * rows with `staff_id IS NULL` block every staff (the group is "owned" by the
 * provider, not a single team member), and rows with a specific `staff_id` only
 * block that staff.
 */
async function loadExistingGroupBookingsAsSyntheticBookings(
  db: SupabaseClient,
  providerId: string,
  date: string,
  staffId: string | null,
  excludeGroupBookingId?: string,
): Promise<BookingService[]> {
  const dayStart = `${date}T00:00:00`;
  const dayEnd = `${date}T23:59:59`;

  let query = db
    .from('group_bookings')
    .select('id, scheduled_at, duration_minutes, staff_id, status')
    .eq('provider_id', providerId)
    .gt('scheduled_at', dayStart)
    .lt('scheduled_at', dayEnd)
    .not('status', 'in', '(cancelled,no_show,completed)');

  if (excludeGroupBookingId) {
    query = query.neq('id', excludeGroupBookingId);
  }

  const { data: rows, error } = await query;
  if (error) {
    // group_bookings may not exist in very old envs — swallow and return none.
    if (error.code === '42P01') return [];
    console.error('Error loading group bookings:', error);
    return [];
  }
  if (!rows?.length) return [];

  return rows
    .filter((r) => {
      const rowStaff = r.staff_id as string | null;
      if (!rowStaff) return true; // provider-level group blocks everyone
      return staffId ? rowStaff === staffId : true;
    })
    .map((r) => {
      const startIso = r.scheduled_at as string;
      const durMin = typeof r.duration_minutes === 'number' && r.duration_minutes > 0
        ? r.duration_minutes
        : 60;
      const startMs = new Date(startIso).getTime();
      const endIso = Number.isFinite(startMs)
        ? new Date(startMs + durMin * 60 * 1000).toISOString()
        : startIso;
      return {
        id: `group:${r.id}`,
        booking_id: `group:${r.id}`,
        offering_id: HOLD_SYNTHETIC_OFFERING_ID,
        staff_id: staffId,
        scheduled_start_at: startIso,
        scheduled_end_at: endIso,
        duration_minutes: durMin,
        buffer_minutes: 0,
        processing_minutes: 0,
        finishing_minutes: 0,
      };
    }) as BookingService[];
}

/**
 * Load business closed periods (availability_blocks with block_type='unavailable')
 * and convert them to synthetic booking segments so the slot calculator blocks them.
 */
async function loadBusinessClosedPeriods(
  db: SupabaseClient,
  providerId: string,
  date: string,
  staffId: string | null
): Promise<BookingService[]> {
  const dayStart = `${date}T00:00:00`;
  const dayEnd = `${date}T23:59:59`;

  const { data: blocks, error } = await db
    .from('availability_blocks')
    .select('id, start_at, end_at, staff_id, location_id')
    .eq('provider_id', providerId)
    .gt('end_at', dayStart)
    .lt('start_at', dayEnd);

  if (error || !blocks?.length) return [];

  return blocks
    .filter((blk) => {
      const blockStaffId = blk.staff_id as string | null;
      if (!blockStaffId) return true;
      return staffId ? blockStaffId === staffId : true;
    })
    .map((blk) => ({
      id: `closed:${blk.id}`,
      booking_id: `closed:${blk.id}`,
      offering_id: HOLD_SYNTHETIC_OFFERING_ID,
      staff_id: staffId,
      scheduled_start_at: blk.start_at as string,
      scheduled_end_at: blk.end_at as string,
      duration_minutes: 0,
      buffer_minutes: 0,
      processing_minutes: 0,
      finishing_minutes: 0,
    })) as BookingService[];
}

/**
 * Load provider settings (gap avoidance, etc.)
 */
export async function loadProviderSettings(
  supabase: SupabaseClient,
  providerId: string
): Promise<{ avoidGaps: boolean; allowDoubleBookingManual: boolean }> {
  const { data: settings } = await supabase
    .from('provider_settings')
    .select('avoid_gaps, allow_double_booking_manual')
    .eq('provider_id', providerId)
    .single();

  return {
    avoidGaps: settings?.avoid_gaps ?? false,
    allowDoubleBookingManual: settings?.allow_double_booking_manual ?? false,
  };
}

export type LoadAvailabilityConstraintsOptions = {
  /**
   * Service-role client for staff_shifts / time_blocks / booking_services reads.
   * If omitted, we try getSupabaseAdmin() so public booking sees real shifts and all bookings on the staff.
   */
  constraintsClient?: SupabaseClient;
  /**
   * When set, this active hold is not treated as blocking (caller’s own hold while finishing checkout).
   */
  excludeHoldId?: string;
  /**
   * When set, booking_services belonging to this booking are excluded from conflict checks.
   * Used by reschedule flows so the booking being rescheduled doesn't block itself.
   */
  excludeBookingId?: string;
  /**
   * When set, the `group_bookings` row with this id is excluded from the synthetic
   * conflict source below (group being rescheduled should not block itself).
   */
  excludeGroupBookingId?: string;
  /**
   * Merge availability_blocks + staff time off / day off (same rules as public slug availability).
   */
  publicCalendarParity?: {
    providerId: string;
    locationId?: string | null;
    /** A visit at the client ignores a block tied to one salon branch. */
    atHome?: boolean;
    date: string;
    slotStaffId: string | null;
    staffIdsForTimeOff: string[];
    providerTimeZone?: string | null;
  };
};

function resolveConstraintsDb(
  userClient: SupabaseClient,
  explicit?: SupabaseClient
): SupabaseClient {
  if (explicit) return explicit;
  try {
    return getSupabaseAdmin();
  } catch {
    return userClient;
  }
}

export type LoadEffectiveStaffShiftsResult = {
  staffShifts: StaffShift[];
  /** After PR7 location-hours resolution (matches `loadAvailabilityConstraints` return semantics). */
  workHoursEnabledEffective: boolean;
};

/**
 * Same effective shift resolution as the public availability engine:
 * `staff_shifts` → `staff_schedules` → `provider_staff.working_hours` → primary location,
 * then clamp to location hours. Used by booking validation so checkout cannot disagree with slots.
 */
export async function loadEffectiveStaffShifts(
  db: SupabaseClient,
  staffId: string | null,
  date: string,
  providerId?: string,
  locationId?: string | null,
  options?: { atHome?: boolean },
): Promise<LoadEffectiveStaffShiftsResult> {
  const syntheticProviderId = parseSyntheticProviderStaffId(staffId);
  if (staffId?.startsWith(SYNTHETIC_PROVIDER_STAFF_PREFIX) && !syntheticProviderId) {
    return { staffShifts: [], workHoursEnabledEffective: false };
  }

  const effectiveStaffId = syntheticProviderId ? null : staffId;

  const workHoursEnabled = syntheticProviderId
    ? true
    : staffId
      ? await checkWorkHoursEnabled(db, staffId)
      : false;

  const resolvedProviderId =
    providerId ??
    syntheticProviderId ??
    (effectiveStaffId ? await resolveProviderIdFromStaff(db, effectiveStaffId) : undefined);

  const selectedLocationId = locationId ?? null;

  let staffShifts = await loadStaffShifts(db, effectiveStaffId, date);
  let skipWorkingHoursFallback = false;

  if (workHoursEnabled && effectiveStaffId && staffShifts.length === 0) {
    const scheduleDay = await resolveStaffScheduleForDate(db, effectiveStaffId, date);
    if (scheduleDay.kind === 'closed') {
      staffShifts = [];
      skipWorkingHoursFallback = true;
    } else if (scheduleDay.kind === 'open') {
      staffShifts = scheduleDay.shifts;
    }
  }

  if (workHoursEnabled && effectiveStaffId && staffShifts.length === 0 && !skipWorkingHoursFallback) {
    staffShifts = await buildStaffShiftsFromWorkingHoursFallback(
      db,
      db,
      effectiveStaffId,
      date,
      resolvedProviderId,
      selectedLocationId
    );
  }

  if (workHoursEnabled && resolvedProviderId && staffShifts.length === 0) {
    const fallbackStaffIdForShift =
      effectiveStaffId ?? staffId ?? `${SYNTHETIC_PROVIDER_STAFF_PREFIX}${resolvedProviderId}`;
    staffShifts = await buildStaffShiftsFromPrimaryLocation(
      db,
      resolvedProviderId,
      date,
      fallbackStaffIdForShift,
      selectedLocationId
    );
  }

  // PR 7: work_hours_enabled=false means "use location hours".
  let workHoursEnabledEffective = workHoursEnabled;
  if (!workHoursEnabled && resolvedProviderId) {
    const fallbackStaffIdForShift =
      effectiveStaffId ?? staffId ?? `${SYNTHETIC_PROVIDER_STAFF_PREFIX}${resolvedProviderId}`;
    const locationShifts = await buildStaffShiftsFromPrimaryLocation(
      db,
      resolvedProviderId,
      date,
      fallbackStaffIdForShift,
      selectedLocationId
    );
    if (locationShifts.length > 0) {
      staffShifts = locationShifts;
      workHoursEnabledEffective = true;
    }
  }

  if (resolvedProviderId && staffShifts.length > 0 && !options?.atHome) {
    const locationWh = await getPrimaryLocationWorkingHours(db, resolvedProviderId, selectedLocationId);
    if (locationWh) {
      staffShifts = constrainShiftsToLocationHours(staffShifts, locationWh, date);
    }
  }

  return { staffShifts, workHoursEnabledEffective };
}

/**
 * Load all constraints for availability calculation
 */
export async function loadAvailabilityConstraints(
  supabase: SupabaseClient,
  staffId: string | null,
  date: string,
  providerId?: string,
  options?: LoadAvailabilityConstraintsOptions
): Promise<AvailabilityConstraints & {
  providerSettings?: { avoidGaps: boolean; allowDoubleBookingManual: boolean };
  workHoursEnabled?: boolean;
}> {
  const db = resolveConstraintsDb(supabase, options?.constraintsClient);

  const syntheticProviderId = parseSyntheticProviderStaffId(staffId);
  if (staffId?.startsWith(SYNTHETIC_PROVIDER_STAFF_PREFIX) && !syntheticProviderId) {
    return {
      staffShifts: [],
      timeBlocks: [],
      existingBookings: [],
      providerSettings: undefined,
      workHoursEnabled: false,
    };
  }

  const effectiveStaffId = syntheticProviderId ? null : staffId;

  const resolvedProviderId =
    providerId ??
    syntheticProviderId ??
    (effectiveStaffId ? await resolveProviderIdFromStaff(db, effectiveStaffId) : undefined);
  const selectedLocationId = options?.publicCalendarParity?.locationId ?? null;
  const houseCall = options?.publicCalendarParity?.atHome === true;

  const excludeBookingId = options?.excludeBookingId;

  const [
    { staffShifts, workHoursEnabledEffective },
    timeBlocks,
    existingBookings,
    providerSettings,
    holdBlocks,
    closedPeriodBlocks,
    groupBookingBlocks,
  ] = await Promise.all([
    loadEffectiveStaffShifts(db, staffId, date, resolvedProviderId, selectedLocationId, {
      atHome: houseCall,
    }),
    loadTimeBlocks(db, effectiveStaffId, date, resolvedProviderId),
    syntheticProviderId
      ? loadExistingBookingsForProviderOnDate(
          db,
          syntheticProviderId,
          date,
          excludeBookingId,
          options?.excludeGroupBookingId,
        )
      : loadExistingBookings(
          db,
          effectiveStaffId,
          date,
          excludeBookingId,
          options?.excludeGroupBookingId,
        ),
    resolvedProviderId ? loadProviderSettings(db, resolvedProviderId) : Promise.resolve(undefined),
    loadActiveBookingHoldsAsSyntheticBookings(db, {
      resolvedProviderId,
      syntheticProviderId,
      effectiveStaffId,
      date,
      excludeHoldId: options?.excludeHoldId,
    }),
    resolvedProviderId && !options?.publicCalendarParity
      ? loadBusinessClosedPeriods(db, resolvedProviderId, date, effectiveStaffId)
      : Promise.resolve([]),
    resolvedProviderId
      ? loadExistingGroupBookingsAsSyntheticBookings(
          db,
          resolvedProviderId,
          date,
          effectiveStaffId,
          options?.excludeGroupBookingId,
        )
      : Promise.resolve([]),
  ]);

  let parityBookings: BookingService[] = [];
  if (options?.publicCalendarParity && resolvedProviderId) {
    const pc = options.publicCalendarParity;
    try {
      parityBookings = await loadPublicCalendarParityBookings(db, db, {
        providerId: pc.providerId,
        date: pc.date,
        locationId: pc.locationId,
        atHome: pc.atHome,
        slotStaffId: pc.slotStaffId,
        staffIdsForTimeOff: pc.staffIdsForTimeOff,
        providerTimeZone: pc.providerTimeZone ?? null,
      });
    } catch (e) {
      console.error('loadPublicCalendarParityBookings:', e);
    }
  }

  return {
    staffShifts,
    timeBlocks: houseCall ? timeBlocks.filter((block) => !block.location_id) : timeBlocks,
    existingBookings: [
      ...existingBookings,
      ...holdBlocks,
      ...parityBookings,
      ...closedPeriodBlocks,
      ...groupBookingBlocks,
    ],
    providerSettings,
    workHoursEnabled: workHoursEnabledEffective,
  } as AvailabilityConstraints & {
    providerSettings?: { avoidGaps: boolean; allowDoubleBookingManual: boolean };
    workHoursEnabled?: boolean;
  };
}
