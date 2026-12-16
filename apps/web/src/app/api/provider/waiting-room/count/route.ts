import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getProviderIdForUser, successResponse, notFoundResponse, handleApiError } from "@/lib/supabase/api-helpers";
import { requirePermission } from "@/lib/auth/requirePermission";
import { filterBookingsByCalendarScope, getCalendarScopeForUser } from "@/lib/auth/calendar-scope";

/**
 * GET /api/provider/waiting-room/count
 *
 * Returns the number of entries currently in the waiting room (checked in, not yet started).
 */
export async function GET(request: NextRequest) {
  try {
    const permissionCheck = await requirePermission("view_calendar", request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const supabase = await getSupabaseServer(request);
    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const locationId = request.nextUrl.searchParams.get("location_id");
    const { scope, staffId } = await getCalendarScopeForUser(user.id, request);
    const ownScope = scope === "own" && !!staffId;
    let query = supabase
      .from("bookings")
      .select(ownScope ? "id, staff_id, booking_services(staff_id)" : "id", {
        count: "exact",
        head: !ownScope,
      })
      .eq("provider_id", providerId)
      .in("status", ["waiting", "checked_in", "confirmed"])
      .not("checked_in_time", "is", null);
    if (locationId) {
      query = query.eq("location_id", locationId);
    }
    const { data, count, error } = await query;

    if (error) {
      // If column or enum not yet migrated (e.g. missing checked_in_time), return 0 so app does not 500.
      // A missing bookings.staff_id must not zero an own-scope queue: count from service-line staff instead.
      const code = (error as { code?: string })?.code;
      if (ownScope && code === "42703") {
        let retry = supabase
          .from("bookings")
          .select("id, booking_services(staff_id)")
          .eq("provider_id", providerId)
          .in("status", ["waiting", "checked_in", "confirmed"])
          .not("checked_in_time", "is", null);
        if (locationId) retry = retry.eq("location_id", locationId);
        const second = await retry;
        if (!second.error) {
          const visible = filterBookingsByCalendarScope(
            (second.data ?? []) as Array<{
              id: string;
              booking_services?: Array<{ staff_id?: string | null }> | null;
            }>,
            scope,
            staffId,
          );
          return successResponse({ count: visible.length });
        }
      }
      if (code === "42703" /* undefined_column */ || code === "22P02" /* invalid_text_representation e.g. enum */) {
        return successResponse({ count: 0 });
      }
      throw error;
    }

    if (ownScope) {
      const visible = filterBookingsByCalendarScope(
        (data ?? []) as unknown as Array<{
          id: string;
          staff_id?: string | null;
          booking_services?: Array<{ staff_id?: string | null }> | null;
        }>,
        scope,
        staffId,
      );
      return successResponse({ count: visible.length });
    }

    return successResponse({ count: count ?? 0 });
  } catch (error) {
    return handleApiError(error, "Failed to fetch waiting room count");
  }
}
