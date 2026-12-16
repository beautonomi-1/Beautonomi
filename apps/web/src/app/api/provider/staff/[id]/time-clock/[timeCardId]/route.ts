import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { requireRoleInApi, getProviderIdForUser, successResponse, notFoundResponse, handleApiError, errorResponse } from "@/lib/supabase/api-helpers";
import { isMissingRelationError, migrationRequiredResponse } from "@/lib/supabase/migration-required";
import { z } from "zod";
import {
  canActOnStaffTimeRecords,
  STAFF_TIME_RECORD_FORBIDDEN_MESSAGE,
} from "@/lib/auth/staff-time-record-access";

const updateTimeCardSchema = z.object({
  clock_in_time: z.string().datetime().optional(),
  clock_out_time: z.string().datetime().nullable().optional(),
  notes: z.string().optional(),
});

/**
 * GET /api/provider/staff/[id]/time-clock/[timeCardId]
 * 
 * Get a specific time card
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; timeCardId: string }> }
) {
  try {
    const { user } = await requireRoleInApi(['provider_owner', 'provider_staff', 'superadmin'], request);
    const supabase = await getSupabaseServer(request);
    const { id, timeCardId } = await params;

    // Get provider ID
    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    // Verify staff belongs to provider
    const { getSupabaseAdmin } = await import("@/lib/supabase/admin");
    const { data: staff } = await getSupabaseAdmin()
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

    // Get time card
    const { data: timeCard, error } = await getSupabaseAdmin()
      .from("staff_time_cards")
      .select("*")
      .eq("id", timeCardId)
      .eq("staff_id", id)
      .eq("provider_id", providerId)
      .single();

    if (error) {
      if (error.code === 'PGRST116') {
        return notFoundResponse("Time card not found");
      }
      if (isMissingRelationError(error)) {
        return migrationRequiredResponse("Staff time tracking");
      }
      throw error;
    }

    return successResponse({
      id: timeCard.id,
      staff_id: id,
      team_member_name: staff.name,
      date: timeCard.date,
      clock_in_time: timeCard.clock_in_time,
      clock_out_time: timeCard.clock_out_time,
      total_hours: timeCard.total_hours,
      notes: timeCard.notes,
      status: timeCard.clock_out_time ? "clocked_out" : "clocked_in",
    });
  } catch (error) {
    return handleApiError(error, "Failed to fetch time card");
  }
}

/**
 * PUT /api/provider/staff/[id]/time-clock/[timeCardId]
 * 
 * Update a time card
 */
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; timeCardId: string }> }
) {
  try {
    const { user } = await requireRoleInApi(['provider_owner', 'provider_staff', 'superadmin'], request);
    const supabase = await getSupabaseServer(request);
    const { id, timeCardId } = await params;
    const body = await request.json();

    // Validate input
    const validationResult = updateTimeCardSchema.safeParse(body);
    if (!validationResult.success) {
      return errorResponse(
        "Validation failed",
        "VALIDATION_ERROR",
        400,
        validationResult.error.issues
      );
    }

    // Get provider ID
    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const { getSupabaseAdmin } = await import("@/lib/supabase/admin");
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

    const { data: existingCard, error: existingError } = await admin
      .from("staff_time_cards")
      .select("id, clock_in_time, clock_out_time")
      .eq("id", timeCardId)
      .eq("staff_id", id)
      .eq("provider_id", providerId)
      .single();

    if (existingError) {
      if (existingError.code === "PGRST116") {
        return notFoundResponse("Time card not found");
      }
      if (isMissingRelationError(existingError)) {
        return migrationRequiredResponse("Staff time tracking");
      }
      throw existingError;
    }

    if (!existingCard) {
      return notFoundResponse("Time card not found");
    }

    // Build update data
    const updateData: any = {};
    if (validationResult.data.clock_in_time !== undefined) {
      updateData.clock_in_time = new Date(validationResult.data.clock_in_time).toISOString();
    }
    if (validationResult.data.clock_out_time !== undefined) {
      updateData.clock_out_time = validationResult.data.clock_out_time 
        ? new Date(validationResult.data.clock_out_time).toISOString() 
        : null;
    }
    if (validationResult.data.notes !== undefined) {
      updateData.notes = validationResult.data.notes;
    }

    const clockIn = (updateData.clock_in_time as string | undefined) ?? existingCard.clock_in_time;
    const clockOut =
      updateData.clock_out_time !== undefined ? updateData.clock_out_time : existingCard.clock_out_time;

    if (validationResult.data.clock_in_time !== undefined && clockIn) {
      const { getProviderPayrollTimezone } = await import("@/lib/payroll/provider-payroll-context");
      const { calendarDayInTimezone } = await import("@/lib/payroll/period-bounds");
      const tz = await getProviderPayrollTimezone(admin, providerId);
      updateData.date = calendarDayInTimezone(clockIn, tz);
    }
    if (clockIn && clockOut) {
      const hours = (new Date(clockOut).getTime() - new Date(clockIn).getTime()) / 3600000;
      if (!Number.isFinite(hours) || hours < 0) {
        return errorResponse("Clock out is before clock in", "INVALID_TIME", 400);
      }
      if (hours > 999.99) {
        return errorResponse("That shift is longer than the hours field can store", "INVALID_TIME", 400);
      }
      updateData.total_hours = Math.round(hours * 100) / 100;
    } else if (updateData.clock_out_time === null) {
      updateData.total_hours = null;
    }

    // Note: total_hours will be automatically calculated by database trigger
    // when clock_out_time is set

    // Update time card
    const { data: updatedCard, error: updateError } = await admin
      .from("staff_time_cards")
      .update(updateData)
      .eq("id", timeCardId)
      .eq("staff_id", id)
      .eq("provider_id", providerId)
      .select()
      .single();

    if (updateError) {
      if (isMissingRelationError(updateError)) {
        return migrationRequiredResponse("Staff time tracking");
      }
      throw updateError;
    }

    return successResponse({
      id: updatedCard.id,
      staff_id: id,
      team_member_name: staff.name,
      date: updatedCard.date,
      clock_in_time: updatedCard.clock_in_time,
      clock_out_time: updatedCard.clock_out_time,
      total_hours: updatedCard.total_hours,
      notes: updatedCard.notes,
      status: updatedCard.clock_out_time ? "clocked_out" : "clocked_in",
    });
  } catch (error) {
    return handleApiError(error, "Failed to update time card");
  }
}

/**
 * DELETE /api/provider/staff/[id]/time-clock/[timeCardId]
 * 
 * Delete a time card
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; timeCardId: string }> }
) {
  try {
    const { user } = await requireRoleInApi(['provider_owner', 'provider_staff', 'superadmin'], request);
    const supabase = await getSupabaseServer(request);
    const { id, timeCardId } = await params;

    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const { getSupabaseAdmin } = await import("@/lib/supabase/admin");
    const admin = getSupabaseAdmin();
    const { data: staff } = await admin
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

    const { data: deleted, error: deleteError } = await admin
      .from("staff_time_cards")
      .delete()
      .eq("id", timeCardId)
      .eq("staff_id", id)
      .eq("provider_id", providerId)
      .select("id");

    if (!deleteError && (!deleted || deleted.length === 0)) {
      return notFoundResponse("Time card not found");
    }

    if (deleteError) {
      if (isMissingRelationError(deleteError)) {
        return migrationRequiredResponse("Staff time tracking");
      }
      throw deleteError;
    }

    return successResponse({ success: true });
  } catch (error) {
    return handleApiError(error, "Failed to delete time card");
  }
}
