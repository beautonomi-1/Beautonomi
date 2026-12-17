import { NextResponse, type NextRequest } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { StaffPermissions } from "@/lib/auth/permissions";
import { getStaffPermissions, getStaffMember, isProviderOwner } from "@/lib/auth/permissions";
import { fetchAllPaged } from "@/lib/provider-ops/postgrest-unbounded";

export type CalendarScope = "own" | "all";

export function resolveCalendarScope(permissions: StaffPermissions | null | undefined): CalendarScope {
  const raw = (permissions as Record<string, unknown> | null | undefined)?.calendar_scope;
  return raw === "all" ? "all" : "own";
}

export async function getCalendarScopeForUser(
  userId: string,
  request?: NextRequest | Request,
): Promise<{ scope: CalendarScope; staffId: string | null; isOwner: boolean }> {
  const isOwner = await isProviderOwner(userId, request);
  if (isOwner) {
    return { scope: "all", staffId: null, isOwner: true };
  }

  const [permissions, staff] = await Promise.all([
    getStaffPermissions(userId, undefined, request),
    getStaffMember(userId, request),
  ]);

  return {
    scope: resolveCalendarScope(permissions),
    staffId: staff?.id ?? null,
    isOwner: false,
  };
}

export type ScopedBookingLike = {
  /** Legacy single-assignee column (nullable / absent on some schemas). */
  staff_id?: string | null;
  booking_services?: Array<{ staff_id?: string | null }> | null;
};

/** Filter booking rows to those assigned to staffId when scope is own. */
export function filterBookingsByCalendarScope<T extends ScopedBookingLike>(
  bookings: T[],
  scope: CalendarScope,
  staffId: string | null,
): T[] {
  if (scope === "all" || !staffId) return bookings;
  return bookings.filter((b) => bookingIncludesStaff(b, staffId));
}

/** True when the booking is assigned to the staff on the booking row or any service line. */
export function bookingIncludesStaff(booking: ScopedBookingLike, staffId: string): boolean {
  if (!staffId) return false;
  if (booking.staff_id && booking.staff_id === staffId) return true;
  return (booking.booking_services ?? []).some((s) => s.staff_id === staffId);
}

const EMPTY_SCOPE_ID = "00000000-0000-0000-0000-000000000000";

export function emptyCalendarScopeId(): string {
  return EMPTY_SCOPE_ID;
}

export type CalendarIdWindow = { fromIso?: string | null; toIso?: string | null };

/**
 * Page every matching row. A single `.limit(1000)` dropped later pages, so a long
 * history hid appointments that were still on the calendar. Order by id so pages
 * do not skip or repeat rows. A missing column (42703) yields an empty page for
 * that source; the other source still counts.
 */
async function collectPagedIds(
  fetchPage: (from: number, to: number) => Promise<{ data: Array<Record<string, unknown>> | null; error: unknown }>,
  readId: (row: Record<string, unknown>) => string | null | undefined,
): Promise<string[]> {
  try {
    const rows = await fetchAllPaged(fetchPage);
    const ids: string[] = [];
    for (const row of rows) {
      const id = readId(row);
      if (id) ids.push(id);
    }
    return ids;
  } catch {
    return [];
  }
}

function applyScheduledWindow<Q extends { gte: (col: string, value: string) => Q; lte: (col: string, value: string) => Q }>(
  query: Q,
  column: string,
  window?: CalendarIdWindow,
): Q {
  let next = query;
  if (window?.fromIso) next = next.gte(column, window.fromIso);
  if (window?.toIso) next = next.lte(column, window.toIso);
  return next;
}

/**
 * Group ids this staff member is allowed to see when calendar_scope is own:
 * groups they host, plus groups with a child booking assigned to them.
 */
export async function visibleGroupBookingIdsForStaff(
  admin: SupabaseClient,
  providerId: string,
  staffId: string,
  window?: CalendarIdWindow,
): Promise<string[]> {
  const ids = new Set<string>();

  const hosted = await collectPagedIds(async (from, to) => {
    const query = applyScheduledWindow(
      admin
        .from("group_bookings")
        .select("id")
        .eq("provider_id", providerId)
        .eq("staff_id", staffId)
        .order("id", { ascending: true }),
      "scheduled_at",
      window,
    );
    const { data, error } = await query.range(from, to);
    return { data: (data ?? null) as Array<Record<string, unknown>> | null, error };
  }, (row) => (typeof row.id === "string" ? row.id : null));
  for (const id of hosted) ids.add(id);

  const children = await collectPagedIds(async (from, to) => {
    const query = applyScheduledWindow(
      admin
        .from("bookings")
        .select("id, group_booking_id")
        .eq("provider_id", providerId)
        .eq("staff_id", staffId)
        .not("group_booking_id", "is", null)
        .order("id", { ascending: true }),
      "scheduled_at",
      window,
    );
    const { data, error } = await query.range(from, to);
    return { data: (data ?? null) as Array<Record<string, unknown>> | null, error };
  }, (row) => (typeof row.group_booking_id === "string" ? row.group_booking_id : null));
  for (const id of children) ids.add(id);

  const lines = await collectPagedIds(async (from, to) => {
    let query = admin
      .from("booking_services")
      .select("booking_id, booking:bookings!inner(group_booking_id)")
      .eq("staff_id", staffId)
      .eq("booking.provider_id", providerId)
      .not("booking.group_booking_id", "is", null)
      .order("id", { ascending: true });
    query = applyScheduledWindow(query, "booking.scheduled_at", window);
    const { data, error } = await query.range(from, to);
    return { data: (data ?? null) as Array<Record<string, unknown>> | null, error };
  }, (row) => {
    const booking = row.booking as { group_booking_id?: string | null } | Array<{ group_booking_id?: string | null }> | null;
    const one = Array.isArray(booking) ? booking[0] : booking;
    return one?.group_booking_id ?? null;
  });
  for (const id of lines) ids.add(id);

  return [...ids];
}

/** Booking ids this staff member hosts or is assigned to on a service line. */
export async function visibleBookingIdsForStaff(
  admin: SupabaseClient,
  providerId: string,
  staffId: string,
  window?: CalendarIdWindow,
): Promise<string[]> {
  const ids = new Set<string>();

  const headers = await collectPagedIds(async (from, to) => {
    const query = applyScheduledWindow(
      admin
        .from("bookings")
        .select("id")
        .eq("provider_id", providerId)
        .eq("staff_id", staffId)
        .order("id", { ascending: true }),
      "scheduled_at",
      window,
    );
    const { data, error } = await query.range(from, to);
    return { data: (data ?? null) as Array<Record<string, unknown>> | null, error };
  }, (row) => (typeof row.id === "string" ? row.id : null));
  for (const id of headers) ids.add(id);

  const lines = await collectPagedIds(async (from, to) => {
    let query = admin
      .from("booking_services")
      .select("booking_id, booking:bookings!inner(provider_id)")
      .eq("staff_id", staffId)
      .eq("booking.provider_id", providerId)
      .order("id", { ascending: true });
    query = applyScheduledWindow(query, "booking.scheduled_at", window);
    const { data, error } = await query.range(from, to);
    return { data: (data ?? null) as Array<Record<string, unknown>> | null, error };
  }, (row) => (typeof row.booking_id === "string" ? row.booking_id : null));
  for (const id of lines) ids.add(id);

  return [...ids];
}

/** Own-scope staff links stay pinned to that staff member. Full-calendar links keep the requested settings. */
export function calendarLinkSettingsForScope(
  requested: Record<string, unknown> | null | undefined,
  scope: CalendarScope,
  staffId: string | null,
): Record<string, unknown> {
  const settings = { ...(requested ?? {}) };
  if (scope === "own" && staffId) settings.calendar_staff_id = staffId;
  return settings;
}

/**
 * Own-calendar staff see their blocks and salon-wide closures (null staff).
 * Full-calendar roles, and own-scope with no staff row, see every block.
 */
export function timeBlockVisibleToStaff(
  blockStaffId: string | null | undefined,
  scope: CalendarScope,
  staffId: string | null,
): boolean {
  if (scope === "all" || !staffId) return true;
  return blockStaffId == null || blockStaffId === staffId;
}

/** Own-calendar staff may change only their own blocks, not a colleague's or a salon-wide closure. */
export function timeBlockMutableByStaff(
  blockStaffId: string | null | undefined,
  scope: CalendarScope,
  staffId: string | null,
): boolean {
  if (scope === "all" || !staffId) return true;
  return blockStaffId === staffId;
}

/** Own-scope staff only see links stamped with their staff id. Missing staff id stays open. */
export function calendarLinkVisibleToStaff(
  settings: Record<string, unknown> | null | undefined,
  scope: CalendarScope,
  staffId: string | null,
): boolean {
  if (scope !== "own" || !staffId) return true;
  return settings?.calendar_staff_id === staffId;
}

export function filterGroupsByCalendarScope<T extends { id: string; staff_id?: string | null }>(
  groups: T[],
  scope: CalendarScope,
  staffId: string | null,
  assignedGroupIds: ReadonlySet<string>,
): T[] {
  if (scope === "all" || !staffId) return groups;
  return groups.filter((group) => group.staff_id === staffId || assignedGroupIds.has(group.id));
}

export const CALENDAR_SCOPE_FORBIDDEN_CODE = "CALENDAR_SCOPE_FORBIDDEN";

export type CalendarScopeGate =
  | { allowed: true; scope: CalendarScope; staffId: string | null }
  | { allowed: false; scope: "own"; staffId: string | null; response: NextResponse };

/**
 * Server-side gate for single-booking routes: when the caller's scope is
 * `own`, the booking must include their staff id (booking.staff_id or any
 * booking_services.staff_id). Returns a ready 403 response otherwise.
 * Fails closed when the staff row cannot be resolved for an `own` scope.
 */
export async function assertCalendarScopeAllowsBooking(
  admin: SupabaseClient,
  userId: string,
  providerId: string,
  bookingId: string,
  request?: NextRequest | Request,
): Promise<CalendarScopeGate> {
  const { scope, staffId } = await getCalendarScopeForUser(userId, request);
  if (scope === "all") return { allowed: true, scope, staffId };

  const forbidden = (): CalendarScopeGate => ({
    allowed: false,
    scope: "own",
    staffId,
    response: NextResponse.json(
      {
        error: "Forbidden",
        code: CALENDAR_SCOPE_FORBIDDEN_CODE,
        message: "This appointment is assigned to another team member. Your calendar access is limited to your own appointments.",
      },
      { status: 403 },
    ),
  });

  if (!staffId) return forbidden();

  const withStaff = await admin
    .from("bookings")
    .select("id, staff_id, booking_services(staff_id)")
    .eq("id", bookingId)
    .eq("provider_id", providerId)
    .maybeSingle();

  let data: ScopedBookingLike | null = null;
  if (withStaff.error && (withStaff.error as { code?: string }).code === "42703") {
    const withoutStaff = await admin
      .from("bookings")
      .select("id, booking_services(staff_id)")
      .eq("id", bookingId)
      .eq("provider_id", providerId)
      .maybeSingle();
    if (withoutStaff.error) return forbidden();
    data = (withoutStaff.data ?? null) as ScopedBookingLike | null;
  } else if (withStaff.error) {
    return forbidden();
  } else {
    data = (withStaff.data ?? null) as ScopedBookingLike | null;
  }

  if (!data) return { allowed: true, scope, staffId }; // route will 404
  return bookingIncludesStaff(data as ScopedBookingLike, staffId) ? { allowed: true, scope, staffId } : forbidden();
}

/**
 * Same own/all rule as single bookings. Missing staff id stays open so a
 * superadmin who is not on the roster is not locked out. A missing group
 * stays allowed so the route can return 404.
 */
export async function assertCalendarScopeAllowsGroupBooking(
  admin: SupabaseClient,
  userId: string,
  providerId: string,
  groupId: string,
  request?: NextRequest | Request,
): Promise<CalendarScopeGate> {
  const { scope, staffId } = await getCalendarScopeForUser(userId, request);
  if (scope === "all" || !staffId) return { allowed: true, scope, staffId };

  const hosted = await admin
    .from("group_bookings")
    .select("id, staff_id")
    .eq("id", groupId)
    .eq("provider_id", providerId)
    .maybeSingle();
  let hostStaffId: string | null = null;
  if (hosted.error && (hosted.error as { code?: string }).code === "42703") {
    const withoutStaff = await admin
      .from("group_bookings")
      .select("id")
      .eq("id", groupId)
      .eq("provider_id", providerId)
      .maybeSingle();
    if (withoutStaff.error) {
      return {
        allowed: false,
        scope: "own",
        staffId,
        response: NextResponse.json(
          {
            error: "Forbidden",
            code: CALENDAR_SCOPE_FORBIDDEN_CODE,
            message: "This group is assigned to another team member. Your calendar access is limited to your own appointments.",
          },
          { status: 403 },
        ),
      };
    }
    if (!withoutStaff.data) return { allowed: true, scope, staffId };
  } else if (hosted.error) {
    return {
      allowed: false,
      scope: "own",
      staffId,
      response: NextResponse.json(
        {
          error: "Forbidden",
          code: CALENDAR_SCOPE_FORBIDDEN_CODE,
          message: "This group is assigned to another team member. Your calendar access is limited to your own appointments.",
        },
        { status: 403 },
      ),
    };
  } else {
    if (!hosted.data) return { allowed: true, scope, staffId };
    hostStaffId = (hosted.data as { staff_id?: string | null }).staff_id ?? null;
  }
  if (hostStaffId === staffId) return { allowed: true, scope, staffId };

  let children: ScopedBookingLike[] = [];
  try {
    children = await fetchAllPaged<ScopedBookingLike>(async (from, to) => {
    const withStaff = await admin
      .from("bookings")
      .select("id, staff_id, booking_services(staff_id)")
      .eq("provider_id", providerId)
      .eq("group_booking_id", groupId)
      .order("id", { ascending: true })
      .range(from, to);
    if (withStaff.error && (withStaff.error as { code?: string }).code === "42703") {
      const withoutStaff = await admin
        .from("bookings")
        .select("id, booking_services(staff_id)")
        .eq("provider_id", providerId)
        .eq("group_booking_id", groupId)
        .order("id", { ascending: true })
        .range(from, to);
      return {
        data: (withoutStaff.data ?? null) as ScopedBookingLike[] | null,
        error: withoutStaff.error,
      };
    }
    return {
      data: (withStaff.data ?? null) as ScopedBookingLike[] | null,
      error: withStaff.error,
    };
  });
  } catch {
    return {
      allowed: false,
      scope: "own",
      staffId,
      response: NextResponse.json(
        {
          error: "Forbidden",
          code: CALENDAR_SCOPE_FORBIDDEN_CODE,
          message:
            "This group appointment is assigned to another team member. Your calendar access is limited to your own appointments.",
        },
        { status: 403 },
      ),
    };
  }
  if (children.some((child) => bookingIncludesStaff(child, staffId))) {
    return { allowed: true, scope, staffId };
  }

  return {
    allowed: false,
    scope: "own",
    staffId,
    response: NextResponse.json(
      {
        error: "Forbidden",
        code: CALENDAR_SCOPE_FORBIDDEN_CODE,
        message:
          "This group appointment is assigned to another team member. Your calendar access is limited to your own appointments.",
      },
      { status: 403 },
    ),
  };
}
