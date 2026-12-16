import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import {
  requireRoleInApi,
  getProviderIdForUser,
  successResponse,
  notFoundResponse,
  handleApiError,
  errorResponse,
} from "@/lib/supabase/api-helpers";
import { checkStaffSmsNotificationsFeatureAccess } from "@/lib/subscriptions/feature-access";
import { getUpgradeMessage } from "@/lib/subscriptions/subscription-upgrade-copy";
import { requirePermission } from "@/lib/auth/requirePermission";
import { isProviderOwner } from "@/lib/auth/permissions";
import { canViewStaffPay, redactStaffPayFields } from "@/lib/auth/provider-team-roster-access";
import { z } from "zod";
import { isValidKioskPin, pinStorageFieldsForUpdate } from "@/lib/time-clock/pin";
import { isStaffTimeTrackingEnabledForProvider } from "@/lib/time-clock/feature-gate";

/**
 * GET /api/provider/staff/[id]/settings
 * 
 * Get staff member settings
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { user } = await requireRoleInApi(['provider_owner', 'provider_staff', 'superadmin'], request);
    const supabase = await getSupabaseServer(request);
    const { id } = await params;

    // Get provider ID
    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const admin = getSupabaseAdmin();
    const { data: staff, error } = await admin
      .from("provider_staff")
      .select(`
        id,
        user_id,
        name,
        email,
        phone,
        role,
        public_title,
        is_active,
        is_service_provider,
        enable_in_online_booking,
        can_be_assigned_to_product_sales,
        is_admin,
        email_notifications_enabled,
        sms_notifications_enabled,
        desktop_notifications_enabled,
        work_hours_enabled,
        commission_enabled,
        commission_rate,
        commission_percentage,
        hourly_rate,
        salary,
        tips_enabled,
        time_clock_enabled,
        time_clock_pin,
        time_clock_pin_fingerprint,
        phone_call_availability_enabled,
        mobile_ready,
        bookable_from,
        service_commission_rate,
        product_commission_rate
      `)
      .eq("id", id)
      .eq("provider_id", providerId)
      .single();

    if (error || !staff) {
      return notFoundResponse("Staff member not found");
    }

    const planAllowsSms = await checkStaffSmsNotificationsFeatureAccess(providerId, supabase);
    const rawStaffSms = staff.sms_notifications_enabled === true;

    // Map database role to API format
    const apiRole = staff.role === "owner" ? "provider_owner"
                 : staff.role === "manager" ? "provider_manager"
                 : "provider_staff";

    const payVisible =
      user.role === "superadmin" ||
      staff.user_id === user.id ||
      (await canViewStaffPay(user.id, request));

    return successResponse(redactStaffPayFields({
      id: staff.id,
      name: staff.name,
      email: staff.email,
      phone: staff.phone,
      role: apiRole,
      public_title: staff.public_title ?? null,
      is_active: staff.is_active ?? true,
      is_service_provider: staff.is_service_provider ?? true,
      enable_in_online_booking: staff.enable_in_online_booking ?? true,
      can_be_assigned_to_product_sales: staff.can_be_assigned_to_product_sales ?? false,
      // Only owner role defaults to admin; managers use permission packs (not full is_admin).
      is_admin: staff.is_admin ?? staff.role === "owner",
      email_notifications_enabled: staff.email_notifications_enabled ?? true,
      sms_notifications_enabled: planAllowsSms && rawStaffSms,
      sms_plan_allowed: planAllowsSms,
      desktop_notifications_enabled: staff.desktop_notifications_enabled ?? false,
      work_hours_enabled: staff.work_hours_enabled ?? true,
      commission_enabled: staff.commission_enabled ?? false,
      commission_rate: staff.commission_rate ?? null,
      commission_percentage:
        (staff as { commission_percentage?: number | null }).commission_percentage ?? null,
      hourly_rate: staff.hourly_rate ?? 0,
      salary: staff.salary ?? 0,
      tips_enabled: staff.tips_enabled ?? true,
      time_clock_enabled: staff.time_clock_enabled ?? false,
      time_clock_pin: "",
      time_clock_pin_configured: Boolean(
        (staff as { time_clock_pin_fingerprint?: string | null }).time_clock_pin_fingerprint ||
          staff.time_clock_pin,
      ),
      phone_call_availability_enabled: staff.phone_call_availability_enabled ?? false,
      mobileReady: staff.mobile_ready ?? false,
      bookable_from: (staff as { bookable_from?: string | null }).bookable_from ?? null,
      service_commission_rate:
        (staff as { service_commission_rate?: number | null }).service_commission_rate ?? null,
      product_commission_rate:
        (staff as { product_commission_rate?: number | null }).product_commission_rate ?? null,
    }, payVisible));
  } catch (error) {
    return handleApiError(error, "Failed to fetch staff settings");
  }
}

const updateSettingsSchema = z.object({
  public_title: z.string().max(120).optional().nullable(),
  is_service_provider: z.boolean().optional(),
  enable_in_online_booking: z.boolean().optional(),
  can_be_assigned_to_product_sales: z.boolean().optional(),
  is_admin: z.boolean().optional(),
  email_notifications_enabled: z.boolean().optional(),
  sms_notifications_enabled: z.boolean().optional(),
  desktop_notifications_enabled: z.boolean().optional(),
  work_hours_enabled: z.boolean().optional(),
  commission_enabled: z.boolean().optional(),
  commission_rate: z.number().min(0).max(100).optional(),
  service_commission_rate: z.number().min(0).max(100).optional(),
  product_commission_rate: z.number().min(0).max(100).optional(),
  hourly_rate: z.number().optional(),
  salary: z.number().optional(),
  tips_enabled: z.boolean().optional(),
  time_clock_enabled: z.boolean().optional(),
  time_clock_pin: z.string().optional(),
  phone_call_availability_enabled: z.boolean().optional(),
  mobileReady: z.boolean().optional(),
  bookable_from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .nullable(),
});

/**
 * PATCH /api/provider/staff/[id]/settings
 *
 * Update staff member settings. Owners/superadmins: full schema. Staff: own row only,
 * limited keys (see STAFF_SELF_SETTINGS_KEYS).
 */

/** Fields a logged-in staff member may change on their own profile (not pay/commission). */
const STAFF_SELF_SETTINGS_KEYS = new Set([
  "work_hours_enabled",
  "email_notifications_enabled",
  "sms_notifications_enabled",
  "desktop_notifications_enabled",
  "mobileReady",
  "phone_call_availability_enabled",
  "tips_enabled",
  "time_clock_enabled",
  "time_clock_pin",
]);

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { user } = await requireRoleInApi(["provider_owner", "provider_staff", "superadmin"], request);
    const supabase = await getSupabaseServer(request);
    const admin = getSupabaseAdmin();
    const { id } = await params;
    const body = await request.json();

    // Validate input
    const validationResult = updateSettingsSchema.safeParse(body);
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

    // Verify staff belongs to provider
    const { data: existingStaff } = await getSupabaseAdmin()
      .from("provider_staff")
      .select("id, user_id")
      .eq("id", id)
      .eq("provider_id", providerId)
      .single();

    if (!existingStaff) {
      return notFoundResponse("Staff member not found");
    }

    const isSelfStaff =
      user.role === "provider_staff" &&
      existingStaff.user_id != null &&
      existingStaff.user_id === user.id;
    let isOwnerOrSuper =
      user.role === "provider_owner" || user.role === "superadmin";
    if (!isOwnerOrSuper && !isSelfStaff) {
      // Managers with manage_team may edit other members' settings.
      const manage = await requirePermission("manage_team", request);
      if (!manage.authorized) {
        return errorResponse("Forbidden", "FORBIDDEN", 403);
      }
      isOwnerOrSuper = true;
    }

    // `is_admin` grants every permission — only the linked business owner or a
    // superadmin may set it (F3-13). manage_team managers and self-edits get 403.
    if (validationResult.data.is_admin !== undefined) {
      const canGrantAdmin =
        user.role === "superadmin" || (await isProviderOwner(user.id, request));
      if (!canGrantAdmin) {
        return errorResponse(
          "Only the business owner can change admin access.",
          "FORBIDDEN",
          403,
        );
      }
    }

    // Map camelCase to snake_case for database
    let updateData: Record<string, unknown> = { ...validationResult.data };

    if (isSelfStaff && !isOwnerOrSuper) {
      updateData = Object.fromEntries(
        Object.entries(updateData).filter(([key]) => STAFF_SELF_SETTINGS_KEYS.has(key))
      );
      if (Object.keys(updateData).length === 0) {
        return errorResponse("No allowed fields to update", "VALIDATION_ERROR", 400);
      }
    }

    const payFieldKeys = new Set([
      "commission_enabled",
      "commission_rate",
      "service_commission_rate",
      "product_commission_rate",
      "hourly_rate",
      "salary",
    ]);
    const { getStaffPermissions } = await import("@/lib/auth/permissions");
    const perms = await getStaffPermissions(user.id, undefined, request);
    if (!perms.manage_payroll) {
      updateData = Object.fromEntries(
        Object.entries(updateData).filter(([key]) => !payFieldKeys.has(key)),
      );
    }

    const mapped: any = { ...updateData };
    if (mapped.mobileReady !== undefined) {
      mapped.mobile_ready = mapped.mobileReady;
      delete mapped.mobileReady;
    }

    const timeTrackingOn = await isStaffTimeTrackingEnabledForProvider(supabase, providerId);
    const incomingPin =
      mapped.time_clock_pin !== undefined ? String(mapped.time_clock_pin ?? "").trim() : undefined;
    if (mapped.time_clock_enabled === true && !timeTrackingOn) {
      return errorResponse(
        "Staff time tracking is disabled for this workspace",
        "FEATURE_DISABLED",
        403,
      );
    }
    if (incomingPin && !timeTrackingOn) {
      return errorResponse(
        "Staff time tracking is disabled for this workspace",
        "FEATURE_DISABLED",
        403,
      );
    }

    if (incomingPin !== undefined) {
      if (incomingPin === "") {
        delete mapped.time_clock_pin;
      } else if (!isValidKioskPin(incomingPin)) {
        return errorResponse("PIN must be exactly 4 digits", "VALIDATION_ERROR", 400);
      } else {
        Object.assign(mapped, pinStorageFieldsForUpdate(providerId, incomingPin));
      }
    }

    const planAllowsSms = await checkStaffSmsNotificationsFeatureAccess(providerId, supabase);
    if (mapped.sms_notifications_enabled === true && !planAllowsSms) {
      return errorResponse(
        getUpgradeMessage("staff.sms"),
        "SUBSCRIPTION_REQUIRED",
        403,
      );
    }
    if (!planAllowsSms) {
      mapped.sms_notifications_enabled = false;
    }

    const touchesNotificationToggles =
      mapped.email_notifications_enabled !== undefined ||
      mapped.sms_notifications_enabled !== undefined ||
      mapped.desktop_notifications_enabled !== undefined;

    if (touchesNotificationToggles) {
      const { data: row } = await supabase
        .from("provider_staff")
        .select("notification_settings")
        .eq("id", id)
        .single();
      const { mergeStaffSettingsPatchIntoNotificationJson } = await import(
        "@/lib/notifications/staff-notification-settings-sync"
      );
      mapped.notification_settings = mergeStaffSettingsPatchIntoNotificationJson(
        row?.notification_settings,
        {
          email_notifications_enabled: mapped.email_notifications_enabled as boolean | undefined,
          sms_notifications_enabled: mapped.sms_notifications_enabled as boolean | undefined,
          desktop_notifications_enabled: mapped.desktop_notifications_enabled as boolean | undefined,
        },
      );
    }

    // Update settings
    const { error: updateError } = await supabase
      .from("provider_staff")
      .update(mapped)
      .eq("id", id)
      .eq("provider_id", providerId);

    if (updateError) {
      throw updateError;
    }

    const { data: updatedStaff, error: reloadError } = await admin
      .from("provider_staff")
      .select(
        `
        id,
        user_id,
        name,
        email,
        phone,
        role,
        public_title,
        is_active,
        is_service_provider,
        enable_in_online_booking,
        can_be_assigned_to_product_sales,
        is_admin,
        email_notifications_enabled,
        sms_notifications_enabled,
        desktop_notifications_enabled,
        work_hours_enabled,
        commission_enabled,
        commission_rate,
        commission_percentage,
        hourly_rate,
        salary,
        tips_enabled,
        time_clock_enabled,
        time_clock_pin,
        time_clock_pin_fingerprint,
        phone_call_availability_enabled,
        mobile_ready,
        bookable_from,
        service_commission_rate,
        product_commission_rate
      `,
      )
      .eq("id", id)
      .eq("provider_id", providerId)
      .single();

    if (reloadError) throw reloadError;

    const row = updatedStaff as {
      time_clock_pin?: string | null;
      time_clock_pin_fingerprint?: string | null;
    };
    const configured = Boolean(row.time_clock_pin_fingerprint || row.time_clock_pin);
    const rest = { ...(row as Record<string, unknown>) };
    delete rest.time_clock_pin_fingerprint;
    return successResponse({
      ...rest,
      time_clock_pin: "",
      time_clock_pin_configured: configured,
    });
  } catch (error) {
    return handleApiError(error, "Failed to update staff settings");
  }
}
