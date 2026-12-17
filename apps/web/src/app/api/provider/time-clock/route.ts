import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { requireRoleInApi, getProviderIdForUser, successResponse, errorResponse, handleApiError } from "@/lib/supabase/api-helpers";
import { isMissingRelationError, migrationRequiredResponse } from "@/lib/supabase/migration-required";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { getTenantLocaleTagFromRegionConfig } from "@/lib/locale/tenant-locale";
import { hasPermission, isProviderOwner } from "@/lib/auth/permissions";
import { getProviderStaffIdForUser } from "@/lib/auth/provider-team-roster-access";
import { getProviderReportContext } from "@/lib/reports/provider-report-utils";
import { fetchAllPaged } from "@/lib/provider-ops/postgrest-unbounded";
import { isStaffTimeTrackingEnabledForProvider } from "@/lib/time-clock/feature-gate";
import { assertKioskPinRateLimit } from "@/lib/time-clock/kiosk-rate-limit";
import {
  clockInStaffMember,
  findStaffByKioskPin,
  ClockInServiceError,
} from "@/lib/time-clock/clock-in-service";
import { isValidKioskPin } from "@/lib/time-clock/pin";

type StaffTimeCardRow = {
  id: string;
  staff_id: string;
  staff?: { name?: string | null } | null;
  date: string;
  clock_in_time?: string | null;
  clock_out_time?: string | null;
  notes?: string | null;
  total_hours?: number | null;
};

/**
 * GET /api/provider/time-clock
 * 
 * Get all time cards for the provider
 */
export async function GET(request: NextRequest) {
  try {
    const { user } = await requireRoleInApi(['provider_owner', 'provider_staff', 'superadmin'], request);
    const supabase = await getSupabaseServer(request);
    const { searchParams } = new URL(request.url);
    const dateFrom = searchParams.get("date_from");
    const dateTo = searchParams.get("date_to");

    // Get provider ID
    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return successResponse([]);
    }

    // Historical cards stay readable when the killswitch is off so payroll can still total them.
    // Clock-in mutations are gated in POST.

    // Build query
    const ownerAccount = await isProviderOwner(user.id, request);
    const canSeeAll =
      user.role === "superadmin" ||
      ownerAccount ||
      (await hasPermission(user.id, "manage_team", undefined, request));
    let ownStaffId: string | null = null;
    if (!canSeeAll) {
      ownStaffId = await getProviderStaffIdForUser(user.id, providerId);
      if (!ownStaffId) return successResponse([]);
    }

    const cardClient = canSeeAll && !ownerAccount ? getSupabaseAdmin() : supabase;
    let timeCards: StaffTimeCardRow[] = [];
    try {
      timeCards = await fetchAllPaged<StaffTimeCardRow>(async (from, to) => {
        let page = cardClient
          .from("staff_time_cards")
          .select(`
            *,
            staff:staff_id(id, name)
          `)
          .eq("provider_id", providerId)
          .order("id", { ascending: true });
        if (ownStaffId) page = page.eq("staff_id", ownStaffId);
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
      if (byIn !== 0) return byIn;
      return String(a.id).localeCompare(String(b.id));
    });

    const { data: provRow } = await supabase
      .from("providers")
      .select("tenant_id")
      .eq("id", providerId)
      .maybeSingle();
    const tenantRegion = await getTenantRegionConfig(
      (provRow as { tenant_id?: string | null } | null)?.tenant_id ?? null,
    );
    const intlLocale = getTenantLocaleTagFromRegionConfig(tenantRegion);
    const { timezone } = await getProviderReportContext(cardClient, providerId);
    const clockFace = { hour: "2-digit" as const, minute: "2-digit" as const, timeZone: timezone };

    // §Provider-audit 2026-04 (round 7): return raw ISO alongside the
    // locale-formatted string. The mobile "Edit time card" sheet prefilled
    // fields with the US-locale string ("02:45 PM") and then POSTed that
    // straight back, guaranteeing a 400. Expose the unformatted timestamps
    // so clients can parse them into the device's local HH:MM for editing.
    const transformed = ((timeCards || []) as StaffTimeCardRow[]).map((card) => ({
      id: card.id,
      team_member_id: card.staff_id,
      team_member_name: card.staff?.name || "Unknown",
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

/**
 * POST /api/provider/time-clock/clock-in-pin
 * 
 * Clock in using PIN
 */
export async function POST(request: NextRequest) {
  try {
    const { user } = await requireRoleInApi(['provider_owner', 'provider_staff', 'superadmin'], request);
    const supabase = await getSupabaseServer(request);
    const body = await request.json();
    const { pin } = body;

    if (!isValidKioskPin(pin)) {
      return errorResponse("Invalid PIN", "INVALID_PIN", 400);
    }

    // Get provider ID
    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return errorResponse("Provider not found", "PROVIDER_NOT_FOUND", 404);
    }

    if (!(await isStaffTimeTrackingEnabledForProvider(supabase, providerId))) {
      return errorResponse("Time clock is disabled", "FEATURE_DISABLED", 403);
    }

    const rate = await assertKioskPinRateLimit(request, providerId);
    if (rate.blocked) {
      return errorResponse(
        "Too many PIN attempts. Try again later.",
        "RATE_LIMITED",
        429,
        { retryAfterSeconds: rate.retryAfterSeconds },
      );
    }

    const admin = getSupabaseAdmin();
    const staff = await findStaffByKioskPin(admin, providerId, pin);

    if (!staff) {
      return errorResponse("Invalid PIN", "INVALID_PIN", 401);
    }

    try {
      const timeCard = await clockInStaffMember(admin, providerId, staff.id);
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
    return handleApiError(error, "Failed to clock in with PIN");
  }
}
