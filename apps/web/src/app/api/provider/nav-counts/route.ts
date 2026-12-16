import { NextRequest } from "next/server";
import { getProviderIdForUser, handleApiError, notFoundResponse, requireRoleInApi, successResponse } from "@/lib/supabase/api-helpers";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import {
  applyPendingBookingsScope,
  applyPendingGroupsScope,
} from "@/lib/server/provider/pending-bookings-scope";
import { countExpiringSoonPendingForProvider } from "@/lib/bookings/pending-confirmation-nudges";
import { getCalendarScopeForUser } from "@/lib/auth/calendar-scope";
import { fetchAllPaged, fetchInIdChunks } from "@/lib/provider-ops/postgrest-unbounded";
import {
  bookingMatchesDashboardLocation,
  dashboardBookingLocationOrFilter,
  dashboardGroupBookingLocationOrFilter,
  groupMatchesDashboardLocation,
} from "@/lib/server/provider/dashboard-booking-location-filter";

const ACTIVE_PRODUCT_ORDER_STATUSES = ["pending", "confirmed", "processing", "ready_for_collection", "shipped"];

type OwnBookingCount = {
  statuses: string[];
  standalone?: boolean;
  before?: string | null;
  checkedIn?: boolean;
  locationId?: string | null;
};

function isMissingColumn(error: unknown): boolean {
  return typeof error === "object" && error != null && (error as { code?: string }).code === "42703";
}

/** Count this person's open rows. Filters by status first so a long history is not loaded. */
async function countOwnBookings(
  supabase: ReturnType<typeof getSupabaseAdmin>,
  providerId: string,
  staffId: string,
  opts: OwnBookingCount,
): Promise<{ count: number; error: unknown; ids: string[] }> {
  const ids = new Set<string>();
  await fetchAllPaged<{ id?: string | null }>(async (from, to) => {
    let headerQuery = supabase
      .from("bookings")
      .select("id")
      .eq("provider_id", providerId)
      .eq("staff_id", staffId)
      .in("status", opts.statuses)
      .order("id", { ascending: true });
    if (opts.standalone) headerQuery = headerQuery.is("group_booking_id", null);
    if (opts.before) headerQuery = headerQuery.lt("scheduled_at", opts.before);
    if (opts.checkedIn) headerQuery = headerQuery.not("checked_in_time", "is", null);
    if (opts.locationId) headerQuery = headerQuery.or(dashboardBookingLocationOrFilter(opts.locationId));
    const result = await headerQuery.range(from, to);
    if (isMissingColumn(result.error)) return { data: [], error: null };
    return result;
  }).then((rows) => {
    for (const row of rows) if (row.id) ids.add(row.id);
  });
  const lines = await fetchAllPaged<{
    booking_id?: string | null;
    booking?: {
      location_id?: string | null;
      location_type?: string | null;
      booking_source?: string | null;
    } | Array<{
      location_id?: string | null;
      location_type?: string | null;
      booking_source?: string | null;
    }>;
  }>(async (from, to) => {
    let lineQuery = supabase
      .from("booking_services")
      .select("booking_id, booking:bookings!inner(location_id, location_type, booking_source)")
      .eq("staff_id", staffId)
      .eq("booking.provider_id", providerId)
      .in("booking.status", opts.statuses)
      .order("id", { ascending: true });
    if (opts.standalone) lineQuery = lineQuery.is("booking.group_booking_id", null);
    if (opts.before) lineQuery = lineQuery.lt("booking.scheduled_at", opts.before);
    if (opts.checkedIn) lineQuery = lineQuery.not("booking.checked_in_time", "is", null);
    const { data, error } = await lineQuery.range(from, to);
    return { data, error };
  });
  for (const row of lines) {
    const id = row.booking_id ?? "";
    if (!id || ids.has(id)) continue;
    const booking = Array.isArray(row.booking) ? row.booking[0] : row.booking;
    if (opts.locationId && !bookingMatchesDashboardLocation(opts.locationId, booking ?? {})) continue;
    ids.add(id);
  }
  return { count: ids.size, error: null, ids: [...ids] };
}

async function pendingGroupIds(
  supabase: ReturnType<typeof getSupabaseAdmin>,
  providerId: string,
  opts: { before?: string | null; locationId?: string | null },
): Promise<string[]> {
  const rows = await fetchAllPaged<{ id?: string | null }>(async (from, to) => {
    let query = supabase
      .from("group_bookings")
      .select("id")
      .eq("provider_id", providerId)
      .eq("status", "pending")
      .order("id", { ascending: true });
    if (opts.before) query = query.lt("scheduled_at", opts.before);
    if (opts.locationId) query = query.or(dashboardGroupBookingLocationOrFilter(opts.locationId));
    const { data, error } = await query.range(from, to);
    return { data, error };
  });
  return rows.map((row) => row.id).filter((id): id is string => Boolean(id));
}

async function countOwnGroups(
  supabase: ReturnType<typeof getSupabaseAdmin>,
  providerId: string,
  staffId: string,
  opts: { before?: string | null; locationId?: string | null },
): Promise<{ count: number; error: unknown }> {
  const ids = new Set<string>();
  const hosted = await fetchAllPaged<{ id?: string | null }>(async (from, to) => {
    let query = supabase
      .from("group_bookings")
      .select("id")
      .eq("provider_id", providerId)
      .eq("staff_id", staffId)
      .eq("status", "pending")
      .order("id", { ascending: true });
    if (opts.before) query = query.lt("scheduled_at", opts.before);
    if (opts.locationId) query = query.or(dashboardGroupBookingLocationOrFilter(opts.locationId));
    const result = await query.range(from, to);
    if (isMissingColumn(result.error)) return { data: [], error: null };
    return result;
  });
  for (const row of hosted) if (row.id) ids.add(row.id);

  const keepGroup = (group: { scheduled_at?: string | null; location_id?: string | null; location_type?: string | null } | null | undefined) => {
    if (opts.before && group?.scheduled_at && group.scheduled_at >= opts.before) return false;
    if (opts.locationId && !groupMatchesDashboardLocation(opts.locationId, group ?? {})) return false;
    return true;
  };

  try {
    const children = await fetchAllPaged<{
      group_booking_id?: string | null;
      group_booking?: {
        scheduled_at?: string | null;
        location_id?: string | null;
        location_type?: string | null;
      } | Array<{
        scheduled_at?: string | null;
        location_id?: string | null;
        location_type?: string | null;
      }>;
    }>(async (from, to) => {
      const result = await supabase
        .from("bookings")
        .select("group_booking_id, group_booking:group_bookings!inner(scheduled_at, location_id, location_type)")
        .eq("provider_id", providerId)
        .eq("staff_id", staffId)
        .not("group_booking_id", "is", null)
        .eq("group_booking.status", "pending")
        .order("id", { ascending: true })
        .range(from, to);
      if (isMissingColumn(result.error)) return { data: [], error: null };
      return result;
    });
    for (const row of children) {
      const id = row.group_booking_id ?? "";
      if (!id || ids.has(id)) continue;
      const group = Array.isArray(row.group_booking) ? row.group_booking[0] : row.group_booking;
      if (!keepGroup(group)) continue;
      ids.add(id);
    }
  } catch (err) {
    console.warn("[nav-counts] own group child count used pending-list fallback:", err);
    const pendingIds = await pendingGroupIds(supabase, providerId, opts);
    const missing = pendingIds.filter((id) => !ids.has(id));
    const childGroups = await fetchInIdChunks<{ group_booking_id?: string | null }>(missing, (slice) =>
      supabase
        .from("bookings")
        .select("group_booking_id")
        .eq("provider_id", providerId)
        .eq("staff_id", staffId)
        .in("group_booking_id", slice),
    );
    for (const row of childGroups) if (row.group_booking_id) ids.add(row.group_booking_id);
  }

  try {
    const lines = await fetchAllPaged<{
      booking?: {
        group_booking_id?: string | null;
        group_booking?: {
          scheduled_at?: string | null;
          location_id?: string | null;
          location_type?: string | null;
        } | Array<{
          scheduled_at?: string | null;
          location_id?: string | null;
          location_type?: string | null;
        }>;
      } | Array<{
        group_booking_id?: string | null;
        group_booking?: {
          scheduled_at?: string | null;
          location_id?: string | null;
          location_type?: string | null;
        } | Array<{
          scheduled_at?: string | null;
          location_id?: string | null;
          location_type?: string | null;
        }>;
      }>;
    }>(async (from, to) => {
      const result = await supabase
        .from("booking_services")
        .select("booking:bookings!inner(group_booking_id, group_booking:group_bookings!inner(scheduled_at, location_id, location_type))")
        .eq("staff_id", staffId)
        .eq("booking.provider_id", providerId)
        .not("booking.group_booking_id", "is", null)
        .eq("booking.group_booking.status", "pending")
        .order("id", { ascending: true })
        .range(from, to);
      return result;
    });
    for (const row of lines) {
      const booking = Array.isArray(row.booking) ? row.booking[0] : row.booking;
      const id = booking?.group_booking_id ?? "";
      if (!id || ids.has(id)) continue;
      const group = Array.isArray(booking?.group_booking) ? booking?.group_booking[0] : booking?.group_booking;
      if (!keepGroup(group)) continue;
      ids.add(id);
    }
  } catch (err) {
    console.warn("[nav-counts] own group service-line count used pending-list fallback:", err);
    const pendingIds = await pendingGroupIds(supabase, providerId, opts);
    const missing = pendingIds.filter((id) => !ids.has(id));
    const lineGroups = await fetchInIdChunks<{
      booking?: { group_booking_id?: string | null } | Array<{ group_booking_id?: string | null }>;
    }>(missing, (slice) =>
      supabase
        .from("booking_services")
        .select("booking:bookings!inner(group_booking_id)")
        .eq("staff_id", staffId)
        .in("booking.group_booking_id", slice),
    );
    for (const row of lineGroups) {
      const booking = Array.isArray(row.booking) ? row.booking[0] : row.booking;
      if (booking?.group_booking_id) ids.add(booking.group_booking_id);
    }
  }

  return { count: ids.size, error: null };
}

/** Shallow thenable query shape — avoids TS2589 on PostgREST generics. */
type ScopedHeadCountQuery = {
  in: (col: string, values: readonly string[]) => ScopedHeadCountQuery;
  is: (col: string, value: null) => ScopedHeadCountQuery;
  or: (filter: string) => ScopedHeadCountQuery;
  then: PromiseLike<{ count: number | null; error: unknown }>["then"];
};

/**
 * Lightweight alert counters for provider navigation surfaces.
 *
 * Keep this endpoint narrow and count-only so web and native nav badges can
 * refresh frequently without loading full booking/order/message lists.
 *
 * `pending_bookings`: statuses `pending` (confirm) and `pending_payment` (matches bookings list chips).
 * `stale_pending_bookings`: subset of the above whose `scheduled_at` is before the start of
 * today (UTC) — these have fallen outside the ±30-day date-strip window in the provider app's
 * Day view and would otherwise be unreachable/un-actionable without the Overview "all dates"
 * deep link. Not added to `critical_total` (it's already included via `pending_bookings`).
 */
export async function GET(request: NextRequest) {
  try {
    const { user } = await requireRoleInApi(["provider_owner", "provider_staff", "superadmin"], request);
    const supabase = getSupabaseAdmin();
    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) return notFoundResponse("Provider not found");

    const locationId = request.nextUrl.searchParams.get("location_id")?.trim() || null;
    const { scope, staffId } = await getCalendarScopeForUser(user.id, request);
    const ownScope = scope === "own" && !!staffId;

    const countSalon = (
      build: (slice: string[] | null) => PromiseLike<{ count: number | null; error: unknown }>,
    ) => build(null);

    const startOfTodayUtc = new Date();
    startOfTodayUtc.setUTCHours(0, 0, 0, 0);
    const staleCutoffIso = startOfTodayUtc.toISOString();

    // Cast scoped head-count builders to a shallow shape before applyPending*Scope
    // to avoid TS2589 (excessively deep PostgREST generics) under CI typecheck.
    const [
      pendingBookings,
      pendingGroupBookings,
      staleBookings,
      staleGroupBookings,
      activeProductOrders,
      unreadConversations,
      waitingRoom,
      openReturnRequests,
      pendingCustomRequests,
    ] = await Promise.all([
      ownScope
        ? countOwnBookings(supabase, providerId, staffId!, {
            statuses: ["pending", "pending_payment"],
            standalone: true,
            locationId,
          })
        : countSalon((slice) => {
        let q = supabase
          .from("bookings")
          .select("id", { count: "exact", head: true })
          .eq("provider_id", providerId) as unknown as ScopedHeadCountQuery;
        q = applyPendingBookingsScope(q, locationId);
        if (slice) q = q.in("id", slice);
        return q;
      }),
      // Group bookings in pending state count towards the provider's pending badge
      ownScope
        ? countOwnGroups(supabase, providerId, staffId!, { locationId })
        : countSalon((slice) => {
        let q = supabase
          .from("group_bookings")
          .select("id", { count: "exact", head: true })
          .eq("provider_id", providerId) as unknown as ScopedHeadCountQuery;
        q = applyPendingGroupsScope(q, locationId);
        if (slice) q = q.in("id", slice);
        return q;
      }),
      ownScope
        ? countOwnBookings(supabase, providerId, staffId!, {
            statuses: ["pending", "pending_payment"],
            standalone: true,
            before: staleCutoffIso,
            locationId,
          })
        : countSalon((slice) => {
        let q = supabase
          .from("bookings")
          .select("id", { count: "exact", head: true })
          .eq("provider_id", providerId)
          .lt("scheduled_at", staleCutoffIso) as unknown as ScopedHeadCountQuery;
        q = applyPendingBookingsScope(q, locationId);
        if (slice) q = q.in("id", slice);
        return q;
      }),
      ownScope
        ? countOwnGroups(supabase, providerId, staffId!, { before: staleCutoffIso, locationId })
        : countSalon((slice) => {
        let q = supabase
          .from("group_bookings")
          .select("id", { count: "exact", head: true })
          .eq("provider_id", providerId)
          .lt("scheduled_at", staleCutoffIso) as unknown as ScopedHeadCountQuery;
        q = applyPendingGroupsScope(q, locationId);
        if (slice) q = q.in("id", slice);
        return q;
      }),
      (supabase.from("product_orders") as any)
        .select("id", { count: "exact", head: true })
        .eq("provider_id", providerId)
        .in("status", ACTIVE_PRODUCT_ORDER_STATUSES),
      supabase
        .from("conversations")
        .select("unread_count_provider")
        .eq("provider_id", providerId)
        .gt("unread_count_provider", 0)
        .or("is_archived_provider.is.null,is_archived_provider.eq.false"),
      // Mirror the waiting-room GET filter: checked_in | waiting | confirmed + must have checked_in_time set
      ownScope
        ? countOwnBookings(supabase, providerId, staffId!, {
            statuses: ["checked_in", "waiting", "confirmed"],
            checkedIn: true,
          })
        : countSalon((slice) => {
        let q = supabase
          .from("bookings")
          .select("id", { count: "exact", head: true })
          .eq("provider_id", providerId)
          .in("status", ["checked_in", "waiting", "confirmed"])
          .not("checked_in_time", "is", null) as unknown as ScopedHeadCountQuery;
        if (slice) q = q.in("id", slice);
        return q;
      }),
      supabase
        .from("product_return_requests")
        .select("id", { count: "exact", head: true })
        .eq("provider_id", providerId)
        .in("status", ["pending", "approved", "item_received", "escalated"]),
      supabase
        .from("custom_requests")
        .select("id", { count: "exact", head: true })
        .eq("provider_id", providerId)
        .eq("status", "pending"),
    ]);

    for (const result of [pendingBookings, pendingGroupBookings, staleBookings, staleGroupBookings, activeProductOrders, unreadConversations, waitingRoom, pendingCustomRequests]) {
      if (result.error) throw result.error;
    }

    let openReturnsCount = 0;
    if (openReturnRequests.error) {
      if (openReturnRequests.error.code !== "42P01" && openReturnRequests.error.code !== "42703") {
        throw openReturnRequests.error;
      }
    } else {
      openReturnsCount = openReturnRequests.count ?? 0;
    }

    const ownPendingIds =
      ownScope && pendingBookings && "ids" in pendingBookings ? pendingBookings.ids : null;
    const expiringSoonPending = await countExpiringSoonPendingForProvider(
      supabase,
      providerId,
      locationId,
      ownPendingIds as string[] | null,
    );

    const counts = {
      pending_bookings: (pendingBookings.count ?? 0) + (pendingGroupBookings.count ?? 0),
      stale_pending_bookings: (staleBookings.count ?? 0) + (staleGroupBookings.count ?? 0),
      expiring_soon_pending: expiringSoonPending,
      active_product_orders: activeProductOrders.count ?? 0,
      unread_messages: (unreadConversations.data ?? []).reduce(
        (sum: number, row: { unread_count_provider?: number | null }) => sum + Number(row.unread_count_provider ?? 0),
        0,
      ),
      waiting_room: waitingRoom.count ?? 0,
      open_return_requests: openReturnsCount,
      pending_custom_requests: pendingCustomRequests.count ?? 0,
    };

    return successResponse({
      ...counts,
      critical_total:
        counts.pending_bookings +
        counts.active_product_orders +
        counts.unread_messages +
        counts.waiting_room +
        counts.open_return_requests +
        counts.pending_custom_requests,
    });
  } catch (error) {
    return handleApiError(error, "Failed to load provider navigation counters");
  }
}
