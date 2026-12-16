import { NextRequest } from "next/server";
import { requireRoleInApi, successResponse, handleApiError } from "@/lib/supabase/api-helpers";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { calculateStaffCommission } from "@/lib/payroll/commission-calculator";
import { getTipsByStaff } from "@/lib/payroll/tips-helper";
import { dateRangeBoundsUtc, formatDateYmd } from "@/lib/dates/provider-tz";
import { getProviderReportContext } from "@/lib/reports/provider-report-utils";
import { subDays } from "date-fns";
import { toZonedTime } from "date-fns-tz";
import { isProviderOwner, hasPermission } from "@/lib/auth/permissions";
import { chunkIds, fetchAllPaged } from "@/lib/provider-ops/postgrest-unbounded";

export interface StaffTotalsItem {
  team_member_id: string;
  team_member_name: string;
  appointments_count: number;
  revenue: number;
  tips: number;
  hours_worked: number;
  commission: number;
  rating?: number;
}

/**
 * GET /api/provider/staff/totals
 * Aggregate staff totals for date or date range
 * Query: date (YYYY-MM-DD), period (daily|weekly), start_date, end_date
 */
export async function GET(request: NextRequest) {
  try {
    const { user } = await requireRoleInApi(["provider_owner", "provider_staff", "superadmin"], request);

    const supabaseAdmin = getSupabaseAdmin();

    const { data: providerAsOwner } = await supabaseAdmin
      .from("providers")
      .select("id")
      .eq("user_id", user.id)
      .maybeSingle();

    const { data: staffAsUser } = await supabaseAdmin
      .from("provider_staff")
      .select("provider_id")
      .eq("user_id", user.id)
      .maybeSingle();

    const providerId = providerAsOwner?.id ?? staffAsUser?.provider_id;
    if (!providerId) {
      return handleApiError(new Error("Provider not found"), "NOT_FOUND", 404);
    }

    const owner = await isProviderOwner(user.id, request);
    const canViewAllReports =
      owner || (await hasPermission(user.id, "view_reports", undefined, request));

    let callerStaffId: string | null = null;
    if (!canViewAllReports) {
      const { data: callerStaff } = await supabaseAdmin
        .from("provider_staff")
        .select("id")
        .eq("user_id", user.id)
        .eq("provider_id", providerId)
        .eq("is_active", true)
        .is("deleted_at", null)
        .maybeSingle();
      if (!callerStaff) {
        return successResponse([]);
      }
      callerStaffId = callerStaff.id;
    }

    const { searchParams } = new URL(request.url);
    const period = searchParams.get("period") || "daily";
    const dateStr = searchParams.get("date");
    const startDateStr = searchParams.get("start_date");
    const endDateStr = searchParams.get("end_date");
    const locationId = searchParams.get("location_id") || null;

    const reportContext = await getProviderReportContext(supabaseAdmin, providerId);
    const tz = reportContext.timezone;

    let fromDate: Date;
    let toDate: Date;
    let fromYmd: string;
    let toYmd: string;

    if (period === "daily" && dateStr) {
      fromYmd = dateStr.slice(0, 10);
      toYmd = fromYmd;
      const bounds = dateRangeBoundsUtc(fromYmd, toYmd, tz);
      fromDate = new Date(bounds.fromIso);
      toDate = new Date(bounds.toIso);
    } else if (period === "weekly" && startDateStr && endDateStr) {
      fromYmd = startDateStr.slice(0, 10);
      toYmd = endDateStr.slice(0, 10);
      const bounds = dateRangeBoundsUtc(fromYmd, toYmd, tz);
      fromDate = new Date(bounds.fromIso);
      toDate = new Date(bounds.toIso);
    } else {
      toYmd = formatDateYmd(new Date(), tz);
      fromYmd = formatDateYmd(subDays(toZonedTime(new Date(), tz), 7), tz);
      const bounds = dateRangeBoundsUtc(fromYmd, toYmd, tz);
      fromDate = new Date(bounds.fromIso);
      toDate = new Date(bounds.toIso);
    }

    const staffMembersRaw = await fetchAllPaged<{
      id: string;
      tips_enabled?: boolean | null;
      commission_enabled?: boolean | null;
      users?: { full_name?: string } | null;
    }>(async (from, to) => {
      const { data, error } = await supabaseAdmin
        .from("provider_staff")
        .select("id, user_id, tips_enabled, commission_enabled, users(full_name)")
        .eq("provider_id", providerId)
        .eq("is_active", true)
        .order("id", { ascending: true })
        .range(from, to);
      return { data: data as never, error };
    });

    const staffMembers = callerStaffId
      ? (staffMembersRaw ?? []).filter((s: { id: string }) => s.id === callerStaffId)
      : staffMembersRaw;

    if (!staffMembers?.length) {
      return successResponse([]);
    }

    const timeCards: { staff_id?: string; total_hours?: number }[] = [];
    for (const slice of chunkIds(staffMembers.map((s: { id: string }) => s.id))) {
      const page = await fetchAllPaged<{ staff_id?: string; total_hours?: number }>(async (from, to) => {
        const { data, error } = await supabaseAdmin
          .from("staff_time_cards")
          .select("id, staff_id, total_hours")
          .in("staff_id", slice)
          .gte("date", fromYmd)
          .lte("date", toYmd)
          .not("total_hours", "is", null)
          .order("id", { ascending: true })
          .range(from, to);
        return { data, error };
      });
      timeCards.push(...page);
    }

    const hoursByStaff = new Map<string, number>();
    type TimeCardRow = { staff_id?: string; total_hours?: number };
    for (const tc of timeCards ?? []) {
      const row = tc as TimeCardRow;
      const s = row.staff_id;
      if (s) hoursByStaff.set(s, (hoursByStaff.get(s) ?? 0) + Number(row.total_hours ?? 0));
    }

    const tipsByStaff = await getTipsByStaff(supabaseAdmin, providerId, fromDate, toDate, locationId);

    const results: StaffTotalsItem[] = [];

    for (const staff of staffMembers) {
      const staffRow = staff as {
        id: string;
        tips_enabled?: boolean | null;
        commission_enabled?: boolean | null;
      };
      const commission = await calculateStaffCommission(
        supabaseAdmin,
        providerId,
        staffRow.id,
        fromDate,
        toDate,
        locationId
      );

      const tipsEligible = staffRow.tips_enabled !== false;
      const commissionEligible = staffRow.commission_enabled !== false;

      results.push({
        team_member_id: staffRow.id,
        team_member_name: (staff.users as { full_name?: string } | null)?.full_name ?? "Unknown",
        appointments_count: commission.totalBookings,
        revenue: commission.totalRevenue,
        tips: tipsEligible ? tipsByStaff.get(staffRow.id) || 0 : 0,
        hours_worked: hoursByStaff.get(staffRow.id) || 0,
        commission: commissionEligible ? commission.totalCommission : 0,
        rating: undefined,
      });
    }

    return successResponse(results);
  } catch (error) {
    return handleApiError(error, "Failed to load staff totals");
  }
}
