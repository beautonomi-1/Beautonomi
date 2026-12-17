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
import { clockOutStaffMember, ClockInServiceError } from "@/lib/time-clock/clock-in-service";

/**
 * POST /api/provider/staff/[id]/time-clock/clock-out
 */
export async function POST(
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
      .select("id, name, user_id")
      .eq("id", id)
      .eq("provider_id", providerId)
      .single();

    if (!staff) {
      return notFoundResponse("Staff member not found");
    }

    if (!(await canActOnStaffTimeRecords(user, staff as { user_id?: string | null }, request))) {
      return errorResponse(STAFF_TIME_RECORD_FORBIDDEN_MESSAGE, "FORBIDDEN", 403);
    }

    const admin = getSupabaseAdmin();
    try {
      const result = await clockOutStaffMember(admin, providerId, id);
      return successResponse({
        ...result,
        team_member_name: staff.name,
      });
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