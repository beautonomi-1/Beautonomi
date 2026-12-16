import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { requireRoleInApi, getProviderIdForUser, successResponse, notFoundResponse, handleApiError, errorResponse } from "@/lib/supabase/api-helpers";
import { isMissingRelationError, migrationRequiredResponse } from "@/lib/supabase/migration-required";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { getTenantLocaleTagFromRegionConfig } from "@/lib/locale/tenant-locale";
import {
  canActOnStaffTimeRecords,
  STAFF_TIME_RECORD_FORBIDDEN_MESSAGE,
} from "@/lib/auth/staff-time-record-access";
import { getProviderReportContext } from "@/lib/reports/provider-report-utils";
import { fetchAllPaged } from "@/lib/provider-ops/postgrest-unbounded";
import { isStaffTimeTrackingEnabledForProvider } from "@/lib/time-clock/feature-gate";
import {
  clockInStaffMember,
  clockOutStaffMember,
  verifyStaffPinForClockIn,
  ClockInServiceError,
} from "@/lib/time-clock/clock-in-service";
import type { StaffPinRow } from "@/lib/time-clock/pin";

/**
 * POST /api/provider/staff/[id]/time-clock
 * Compatibility delegate — prefer /time-clock/clock-in or kiosk POST /api/provider/time-clock.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { user } = await requireRoleInApi(['provider_owner', 'provider_staff', 'superadmin'], request);
    const supabase = await getSupabaseServer(request);
    const { id } = await params;
    const body = await request.json().catch(() => ({}));

    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    if (!(await isStaffTimeTrackingEnabledForProvider(supabase, providerId))) {
      return errorResponse("Time clock is disabled", "FEATURE_DISABLED", 403);
    }

    const admin = getSupabaseAdmin();
    const { data: staff, error: staffError } = await admin
      .from("provider_staff")
      .select("id, user_id, time_clock_enabled, time_clock_pin, time_clock_pin_fingerprint, time_clock_pin_hash, name")
      .eq("id", id)
      .eq("provider_id", providerId)
      .single();

    if (staffError || !staff) {
      return notFoundResponse("Staff member not found");
    }

    if (!(await canActOnStaffTimeRecords(user, staff, request))) {
      return errorResponse(STAFF_TIME_RECORD_FORBIDDEN_MESSAGE, "FORBIDDEN", 403);
    }

    if (body.pin && !verifyStaffPinForClockIn(staff as StaffPinRow, providerId, body.pin)) {
      return errorResponse("Invalid PIN", "INVALID_PIN", 401);
    }
    if (staff.time_clock_enabled !== true) {
      return errorResponse("Time clock is not enabled for this team member", "TIME_CLOCK_DISABLED", 400);
    }

    try {
      const timeCard = await clockInStaffMember(admin, providerId, id);
      return successResponse({
        ...timeCard,
        team_member_name: staff.name,
      });
    } catch (err) {
      if (err instanceof ClockInServiceError && err.code === "ALREADY_CLOCKED_IN") {
        return errorResponse(err.message, err.code, 400);
      }
      if (isMissingRelationError(err)) {
        return migrationRequiredResponse("Staff time tracking");
      }
      throw err;
    }
  } catch (error) {
    return handleApiError(error, "Failed to clock in");
  }
}

/**
 * PATCH /api/provider/staff/[id]/time-clock
 * Compatibility delegate for clock-out.
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { user } = await requireRoleInApi(['provider_owner', 'provider_staff', 'superadmin'], request);
    const supabase = await getSupabaseServer(request);
    const { id } = await params;

    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    if (!(await isStaffTimeTrackingEnabledForProvider(supabase, providerId))) {
      return errorResponse("Time clock is disabled", "FEATURE_DISABLED", 403);
    }

    const { data: staff } = await getSupabaseAdmin()
      .from("provider_staff")
      .select("id, user_id")
      .eq("id", id)
      .eq("provider_id", providerId)
      .single();

    if (!staff) {
      return notFoundResponse("Staff member not found");
    }

    if (!(await canActOnStaffTimeRecords(user, staff, request))) {
      return errorResponse(STAFF_TIME_RECORD_FORBIDDEN_MESSAGE, "FORBIDDEN", 403);
    }

    const admin = getSupabaseAdmin();
    try {
      const result = await clockOutStaffMember(admin, providerId, id);
      return successResponse(result);
    } catch (err) {
      if (err instanceof ClockInServiceError && err.code === "NO_ACTIVE_CLOCK_IN") {
        return errorResponse(err.message, err.code, 400);
      }
      if (isMissingRelationError(err)) {
        return migrationRequiredResponse("Staff time tracking");
      }
      throw err;
    }
  } catch (error) {
    return handleApiError(error, "Failed to clock out");
  }
}

/**
 * GET /api/provider/staff/[id]/time-clock
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { user } = await requireRoleInApi(['provider_owner', 'provider_staff', 'superadmin'], request);
    const supabase = await getSupabaseServer(request);
    const { id } = await params;
    const { searchParams } = new URL(request.url);
    const dateFrom = searchParams.get("date_from");
    const dateTo = searchParams.get("date_to");

    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const admin = getSupabaseAdmin();
    const { data: staff } = await admin
      .from("provider_staff")
      .select("id, name, user_id")
      .eq("id", id)
      .eq("provider_id", providerId)
      .single();

    if (!staff) {
      return notFoundResponse("Staff member not found");
    }

    if (!(await canActOnStaffTimeRecords(user, staff, request))) {
      return errorResponse(STAFF_TIME_RECORD_FORBIDDEN_MESSAGE, "FORBIDDEN", 403);
    }

    let timeCards: Array<{
      id: string;
      staff_id: string;
      date?: string;
      clock_in_time?: string | null;
      clock_out_time?: string | null;
      notes?: string | null;
      total_hours?: number | null;
    }> = [];
    try {
      timeCards = await fetchAllPaged(async (from, to) => {
        let page = admin
          .from("staff_time_cards")
          .select("*")
          .eq("staff_id", id)
          .eq("provider_id", providerId)
          .order("id", { ascending: true });
        if (dateFrom) page = page.gte("date", dateFrom);
        if (dateTo) page = page.lte("date", dateTo);
        const { data, error } = await page.range(from, to);
        return { data, error };
      });
    } catch (error) {
      if (isMissingRelationError(error)) {
        return migrationRequiredResponse("Staff time tracking");
      }
      throw error;
    }
    timeCards.sort((a, b) => {
      const byDate = String(b.date ?? "").localeCompare(String(a.date ?? ""));
      if (byDate !== 0) return byDate;
      const byIn = String(b.clock_in_time ?? "").localeCompare(String(a.clock_in_time ?? ""));
      return byIn !== 0 ? byIn : String(a.id).localeCompare(String(b.id));
    });

    const { data: provRow } = await admin
      .from("providers")
      .select("tenant_id")
      .eq("id", providerId)
      .maybeSingle();
    const tenantRegion = await getTenantRegionConfig(
      (provRow as { tenant_id?: string | null } | null)?.tenant_id ?? null,
    );
    const intlLocale = getTenantLocaleTagFromRegionConfig(tenantRegion);
    const { timezone } = await getProviderReportContext(admin, providerId);
    const clockFace = { hour: "2-digit" as const, minute: "2-digit" as const, timeZone: timezone };

    const transformed = timeCards.map((card) => ({
      id: card.id,
      team_member_id: card.staff_id,
      team_member_name: staff.name,
      date: card.date,
      clock_in_time: card.clock_in_time ? new Date(card.clock_in_time).toLocaleTimeString(intlLocale, clockFace) : null,
      clock_out_time: card.clock_out_time ? new Date(card.clock_out_time).toLocaleTimeString(intlLocale, clockFace) : null,
      clock_in_at: card.clock_in_time ?? null,
      clock_out_at: card.clock_out_time ?? null,
      notes: card.notes ?? null,
      total_hours: card.total_hours ?? null,
      status: card.clock_out_time ? "clocked_out" : "clocked_in",
    }));

    return successResponse(transformed);
  } catch (error) {
    return handleApiError(error, "Failed to fetch time cards");
  }
}