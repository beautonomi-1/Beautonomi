import { NextRequest } from "next/server";
import { requireRoleInApi, getProviderIdForUser, successResponse, notFoundResponse, handleApiError } from "@/lib/supabase/api-helpers";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { subDays } from "date-fns";
import { dateRangeBoundsUtc, formatDateYmd, formatInTz, nowInTz } from "@/lib/dates/provider-tz";
import { getProviderReportContext } from "@/lib/reports/provider-report-utils";

export async function GET(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const { user } = await requireRoleInApi(["provider_owner", "provider_staff", "superadmin"], request);

    const supabaseAdmin = getSupabaseAdmin();

    const providerId = await getProviderIdForUser(user.id, supabaseAdmin);
    if (!providerId) return notFoundResponse("Provider not found");
    const reportContext = await getProviderReportContext(supabaseAdmin, providerId);
    const tz = reportContext.timezone;

    const zEnd = nowInTz(tz);
    const fromYmd = formatDateYmd(subDays(zEnd, 6), tz);
    const toYmd = formatDateYmd(zEnd, tz);
    const { fromIso, toIso } = dateRangeBoundsUtc(fromYmd, toYmd, tz);

    const orderedYmds = Array.from({ length: 7 }, (_, i) => formatDateYmd(subDays(zEnd, 6 - i), tz));
    const dayMap = new Map<string, number>();
    orderedYmds.forEach((ymd) => dayMap.set(ymd, 0));
    const counted = new Set<string>();
    const addBooking = (bookingId: string, scheduledAt: string) => {
      if (!bookingId || counted.has(bookingId)) return;
      counted.add(bookingId);
      const day = formatInTz(new Date(scheduledAt), "yyyy-MM-dd", tz);
      if (!dayMap.has(day)) return;
      dayMap.set(day, (dayMap.get(day) ?? 0) + 1);
    };

    const headerResult = await supabaseAdmin
      .from("bookings")
      .select("id, scheduled_at")
      .eq("provider_id", providerId)
      .eq("staff_id", id)
      .gte("scheduled_at", fromIso)
      .lte("scheduled_at", toIso)
      .not("status", "in", "(cancelled,no_show)");
    if (headerResult.error && headerResult.error.code !== "42703") throw headerResult.error;
    for (const row of headerResult.error ? [] : headerResult.data ?? []) {
      addBooking(String((row as { id?: string }).id ?? ""), String((row as { scheduled_at?: string }).scheduled_at ?? ""));
    }

    const lineResult = await supabaseAdmin
      .from("booking_services")
      .select("booking_id, booking:bookings!inner(scheduled_at, status)")
      .eq("staff_id", id)
      .eq("booking.provider_id", providerId)
      .gte("booking.scheduled_at", fromIso)
      .lte("booking.scheduled_at", toIso);
    if (lineResult.error) throw lineResult.error;
    for (const row of lineResult.data ?? []) {
      const booking = (row as { booking?: { scheduled_at?: string; status?: string } | Array<{ scheduled_at?: string; status?: string }> }).booking;
      const one = Array.isArray(booking) ? booking[0] : booking;
      const status = String(one?.status ?? "");
      if (status === "cancelled" || status === "no_show") continue;
      addBooking(String((row as { booking_id?: string }).booking_id ?? ""), String(one?.scheduled_at ?? ""));
    }

    const result = orderedYmds.map((day) => ({
      day,
      count: dayMap.get(day) ?? 0,
    }));

    return successResponse(result);
  } catch (error) {
    return handleApiError(error, "Failed to load staff weekly stats");
  }
}
