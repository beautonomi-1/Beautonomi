import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { requireRoleInApi, getProviderIdForUser, successResponse, notFoundResponse, handleApiError, errorResponse } from "@/lib/supabase/api-helpers";
import { isMissingRelationError, migrationRequiredResponse } from "@/lib/supabase/migration-required";
import {
  canActOnStaffTimeRecords,
  STAFF_TIME_RECORD_FORBIDDEN_MESSAGE,
} from "@/lib/auth/staff-time-record-access";
import { isStaffTimeTrackingEnabledForProvider } from "@/lib/time-clock/feature-gate";
import {
  clockInStaffMember,
  verifyStaffPinForClockIn,
  ClockInServiceError,
} from "@/lib/time-clock/clock-in-service";
import type { StaffPinRow } from "@/lib/time-clock/pin";

/**
 * POST /api/provider/staff/[id]/time-clock/clock-in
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