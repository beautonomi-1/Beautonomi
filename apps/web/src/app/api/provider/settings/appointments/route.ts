import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import {
  requireRoleInApi,
  successResponse,
  handleApiError,
  getProviderIdForUser,
} from "@/lib/supabase/api-helpers";
import { requirePermission } from "@/lib/auth/requirePermission";
import { APPOINTMENT_STATUS, DEFAULT_APPOINTMENT_STATUS } from "@/lib/provider-portal/constants";

/**
 * GET /api/provider/settings/appointments
 * Get provider appointment settings
 */
export async function GET(request: NextRequest) {
  try {
    const { user } = await requireRoleInApi(["provider_owner", "provider_staff"], request);
    const supabase = await getSupabaseServer(request);
    const providerId = await getProviderIdForUser(user.id, supabase);

    if (!providerId) {
      return handleApiError(
        new Error("Provider not found"),
        "Provider not found",
        "NOT_FOUND",
        404
      );
    }

    // Get provider appointment settings
    const { data: provider, error: providerError } = await supabase
      .from("providers")
      .select("default_appointment_status, auto_confirm_appointments, require_confirmation_for_bookings, appointment_settings_updated_at, confirmation_sla_hours, unconfirmed_expire_hours_before_slot, closeout_grace_minutes_salon, closeout_grace_minutes_at_home, late_arrival_grace_minutes")
      .eq("id", providerId)
      .single();

    if (providerError) {
      throw providerError;
    }

    const { data: scheduling } = await supabase
      .from("provider_settings")
      .select("allow_double_booking_manual")
      .eq("provider_id", providerId)
      .maybeSingle();

    // Return settings with defaults if not set
    const result = {
      defaultAppointmentStatus: provider?.default_appointment_status || DEFAULT_APPOINTMENT_STATUS,
      autoConfirmAppointments: provider?.auto_confirm_appointments ?? false,
      requireConfirmationForBookings: provider?.require_confirmation_for_bookings ?? true,
      confirmationSlaHours: provider?.confirmation_sla_hours ?? 4,
      unconfirmedExpireHoursBeforeSlot: provider?.unconfirmed_expire_hours_before_slot ?? 2,
      closeoutGraceMinutesSalon: provider?.closeout_grace_minutes_salon ?? 20,
      closeoutGraceMinutesAtHome: provider?.closeout_grace_minutes_at_home ?? 30,
      lateArrivalGraceMinutes: provider?.late_arrival_grace_minutes ?? 0,
      allowDoubleBooking: scheduling?.allow_double_booking_manual === true,
      updatedAt: provider?.appointment_settings_updated_at || null,
      // Include available status options for UI
      availableStatuses: Object.values(APPOINTMENT_STATUS),
    };

    return successResponse(result);
  } catch (error) {
    return handleApiError(error, "Failed to load appointment settings");
  }
}

/**
 * PATCH /api/provider/settings/appointments
 * Update provider appointment settings
 */
export async function PATCH(request: NextRequest) {
  try {
    // Check permission to edit settings
    const permissionCheck = await requirePermission('edit_settings', request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const supabase = await getSupabaseServer(request);
    const body = await request.json();
    const providerId = await getProviderIdForUser(user.id, supabase);

    if (!providerId) {
      return handleApiError(
        new Error("Provider not found"),
        "Provider not found",
        "NOT_FOUND",
        404
      );
    }

    const { appointmentSettingsTimingError } = await import(
      "@/lib/provider/appointment-settings-bounds"
    );
    const timingErr = appointmentSettingsTimingError(body);
    if (timingErr) {
      return handleApiError(new Error(timingErr), "Validation failed", "VALIDATION_ERROR", 400);
    }

    // Validate default_appointment_status if provided
    if (body.defaultAppointmentStatus !== undefined) {
      const validStatuses = Object.values(APPOINTMENT_STATUS);
      if (!validStatuses.includes(body.defaultAppointmentStatus)) {
        return handleApiError(
          new Error(`Invalid status: ${body.defaultAppointmentStatus}. Must be one of: ${validStatuses.join(', ')}`),
          "Invalid appointment status",
          "VALIDATION_ERROR",
          400
        );
      }
    }

    const updates: Record<string, unknown> = {};

    if (body.defaultAppointmentStatus !== undefined) {
      updates.default_appointment_status = body.defaultAppointmentStatus;
    }
    if (body.autoConfirmAppointments !== undefined) {
      updates.auto_confirm_appointments = body.autoConfirmAppointments;
    }
    if (body.requireConfirmationForBookings !== undefined) {
      updates.require_confirmation_for_bookings = body.requireConfirmationForBookings;
    }
    if (body.confirmationSlaHours !== undefined) {
      updates.confirmation_sla_hours = body.confirmationSlaHours;
    }
    if (body.unconfirmedExpireHoursBeforeSlot !== undefined) {
      updates.unconfirmed_expire_hours_before_slot = body.unconfirmedExpireHoursBeforeSlot;
    }
    if (body.closeoutGraceMinutesSalon !== undefined) {
      updates.closeout_grace_minutes_salon = body.closeoutGraceMinutesSalon;
    }
    if (body.closeoutGraceMinutesAtHome !== undefined) {
      updates.closeout_grace_minutes_at_home = body.closeoutGraceMinutesAtHome;
    }
    if (body.lateArrivalGraceMinutes !== undefined) {
      updates.late_arrival_grace_minutes = body.lateArrivalGraceMinutes;
    }

    const allowDoubleBooking =
      typeof body.allowDoubleBooking === "boolean" ? body.allowDoubleBooking : undefined;
    if (allowDoubleBooking !== undefined) {
      const { error: settingsError } = await supabase.from("provider_settings").upsert(
        {
          provider_id: providerId,
          allow_double_booking_manual: allowDoubleBooking,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "provider_id" },
      );
      if (settingsError) throw settingsError;
    }

    // Only update if there are changes
    if (Object.keys(updates).length === 0 && allowDoubleBooking === undefined) {
      return successResponse({ message: "No changes provided" });
    }

    const providerColumns = "default_appointment_status, auto_confirm_appointments, require_confirmation_for_bookings, appointment_settings_updated_at, confirmation_sla_hours, unconfirmed_expire_hours_before_slot, closeout_grace_minutes_salon, closeout_grace_minutes_at_home, late_arrival_grace_minutes";
    const { data: provider, error } = Object.keys(updates).length > 0
      ? await supabase.from("providers").update(updates).eq("id", providerId).select(providerColumns).single()
      : await supabase.from("providers").select(providerColumns).eq("id", providerId).single();

    if (error) {
      throw error;
    }

    let savedAllowDoubleBooking = allowDoubleBooking;
    if (savedAllowDoubleBooking === undefined) {
      const { data: scheduling } = await supabase
        .from("provider_settings")
        .select("allow_double_booking_manual")
        .eq("provider_id", providerId)
        .maybeSingle();
      savedAllowDoubleBooking = scheduling?.allow_double_booking_manual === true;
    }

    return successResponse({
      defaultAppointmentStatus: provider.default_appointment_status || DEFAULT_APPOINTMENT_STATUS,
      autoConfirmAppointments: provider.auto_confirm_appointments ?? false,
      requireConfirmationForBookings: provider.require_confirmation_for_bookings ?? true,
      confirmationSlaHours: provider.confirmation_sla_hours ?? 4,
      unconfirmedExpireHoursBeforeSlot: provider.unconfirmed_expire_hours_before_slot ?? 2,
      closeoutGraceMinutesSalon: provider.closeout_grace_minutes_salon ?? 20,
      closeoutGraceMinutesAtHome: provider.closeout_grace_minutes_at_home ?? 30,
      lateArrivalGraceMinutes: provider.late_arrival_grace_minutes ?? 0,
      allowDoubleBooking: savedAllowDoubleBooking,
      updatedAt: provider.appointment_settings_updated_at,
    });
  } catch (error) {
    return handleApiError(error, "Failed to update appointment settings");
  }
}
