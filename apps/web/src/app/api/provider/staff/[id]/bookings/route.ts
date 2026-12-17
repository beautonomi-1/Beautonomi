import { NextRequest } from "next/server";
import {
  requireRoleInApi,
  getProviderIdForUser,
  successResponse,
  notFoundResponse,
  handleApiError,
  errorResponse,
} from "@/lib/supabase/api-helpers";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { resolveTenantIdWithZaFallback } from "@/lib/tenant/resolve-tenant-from-db";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import { requirePermission } from "@/lib/auth/requirePermission";
import { getCalendarScopeForUser } from "@/lib/auth/calendar-scope";
import { fetchAllPaged } from "@/lib/provider-ops/postgrest-unbounded";
import { resolveProviderStaffRowId } from "@/lib/provider/resolve-provider-staff-id";

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const permissionCheck = await requirePermission("view_team", request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const { id } = await params;

    const supabaseAdmin = getSupabaseAdmin();
    const providerId = await getProviderIdForUser(user.id, supabaseAdmin);
    if (!providerId) return notFoundResponse("Provider not found");

    const resolvedStaffId = await resolveProviderStaffRowId(supabaseAdmin, providerId, id);
    if (!resolvedStaffId) return notFoundResponse("Staff member not found");

    const { scope, staffId: selfStaffId } = await getCalendarScopeForUser(user.id, request);
    if (scope === "own" && selfStaffId && resolvedStaffId !== selfStaffId) {
      return errorResponse(
        "You can only view your own bookings",
        "FORBIDDEN",
        403,
      );
    }

    const effectiveTenantId =
      (await supabaseAdmin.from("providers").select("tenant_id").eq("id", providerId).maybeSingle())
        .data?.tenant_id ?? (await resolveTenantIdWithZaFallback(request));
    const tenantRegion = await getTenantRegionConfig(effectiveTenantId);
    const lastResortCurrency = tenantRegion?.defaultCurrency ?? LAST_RESORT_CURRENCY;

    const sp = request.nextUrl.searchParams;
    const limit = Math.min(parseInt(sp.get("limit") || "10", 10), 50);

    const bookingSelect = `
        id, booking_number, status, scheduled_at, total_amount, currency,
        customers:customer_id(full_name),
        booking_services(offerings:offering_id(title))
      `;
    const headerResult = await supabaseAdmin
      .from("bookings")
      .select(bookingSelect)
      .eq("provider_id", providerId)
      .eq("staff_id", resolvedStaffId)
      .order("scheduled_at", { ascending: false })
      .order("id", { ascending: true })
      .limit(limit);
    const headerRows =
      headerResult.error?.code === "42703" ? [] : headerResult.error ? null : (headerResult.data ?? []);
    if (headerRows == null) throw headerResult.error;

    const oldestHeaderAt =
      headerRows.length >= limit
        ? String((headerRows[headerRows.length - 1] as { scheduled_at?: string }).scheduled_at ?? "")
        : null;
    const lineRows = await fetchAllPaged<{
      booking_id?: string | null;
      booking?: { scheduled_at?: string } | Array<{ scheduled_at?: string }>;
    }>(async (from, to) => {
      let lineQuery = supabaseAdmin
        .from("booking_services")
        .select("booking_id, booking:bookings!inner(scheduled_at)")
        .eq("staff_id", resolvedStaffId)
        .eq("booking.provider_id", providerId)
        .order("id", { ascending: true });
      if (oldestHeaderAt) lineQuery = lineQuery.gte("booking.scheduled_at", oldestHeaderAt);
      const { data, error } = await lineQuery.range(from, to);
      return { data, error };
    });
    const knownIds = new Set(headerRows.map((row: { id?: string }) => String(row.id ?? "")));
    const extraByTime = new Map<string, string>();
    for (const row of lineRows) {
      const id = row.booking_id ?? "";
      if (!id || knownIds.has(id)) continue;
      const booking = Array.isArray(row.booking) ? row.booking[0] : row.booking;
      const at = String(booking?.scheduled_at ?? "");
      const previous = extraByTime.get(id);
      if (!previous || at > previous) extraByTime.set(id, at);
    }
    const extraIds = [...extraByTime.entries()]
      .sort((a, b) => {
        const byTime = new Date(b[1]).getTime() - new Date(a[1]).getTime();
        if (byTime !== 0) return byTime;
        return a[0].localeCompare(b[0]);
      })
      .slice(0, limit)
      .map(([id]) => id);
    const extraResult = extraIds.length
      ? await supabaseAdmin
          .from("bookings")
          .select(bookingSelect)
          .eq("provider_id", providerId)
          .in("id", extraIds)
      : { data: [], error: null };
    if (extraResult.error) throw extraResult.error;

    const bookings = [...headerRows, ...(extraResult.data ?? [])]
      .sort((a: { id?: string; scheduled_at?: string }, b: { id?: string; scheduled_at?: string }) => {
        const byTime = new Date(String(b.scheduled_at ?? 0)).getTime() - new Date(String(a.scheduled_at ?? 0)).getTime();
        if (byTime !== 0) return byTime;
        return String(a.id ?? "").localeCompare(String(b.id ?? ""));
      })
      .slice(0, limit);

    const result = (bookings || []).map((b: any) => ({
      id: b.id,
      booking_number: b.booking_number,
      status: b.status,
      scheduled_at: b.scheduled_at,
      customer_name: b.customers?.full_name || "Walk-in",
      service_names: (b.booking_services || []).map((bs: any) => bs.offerings?.title || "Service").filter(Boolean),
      total_amount: Number(b.total_amount || 0),
      currency: b.currency || lastResortCurrency,
    }));

    return successResponse(result);
  } catch (error) {
    return handleApiError(error, "Failed to load staff bookings");
  }
}
