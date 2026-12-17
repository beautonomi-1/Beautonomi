import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import {
  requireRoleInApi,
  getProviderIdForUser,
  successResponse,
  notFoundResponse,
  handleApiError,
  errorResponse,
} from "@/lib/supabase/api-helpers";
import { commissionRatePatch } from "@/lib/provider/staff-commission-patch-fields";
import type { PermissionRequestContext } from "@/lib/auth/permissions";
import { isProviderOwner, hasPermission } from "@/lib/auth/permissions";
import { requirePermission } from "@/lib/auth/requirePermission";
import {
  findFutureBookingsForStaff,
  futureBookingsConflictResponse,
} from "@/lib/provider/find-future-bookings-for-staff";
import {
  canViewStaffPay,
  getTeamRosterDetailLevel,
  getProviderStaffIdForUser,
  redactStaffPayFields,
  redactStaffRowForViewer,
} from "@/lib/auth/provider-team-roster-access";
import { z } from "zod";
import { syncPortalRoleAfterWorkplaceChange } from "@/lib/auth/effective-provider-role";
import { reassignStaffWorkload } from "@/lib/provider/reassign-staff-workload";
import { replaceStaffServicesForStaff } from "@/lib/provider/sync-staff-services";
import { writeAuditLog, extractRequestMeta } from "@/lib/audit/audit";
import {
  revokeStaffInvitesForMember,
  revokeStaffUserSessionsIfOrphaned,
} from "@/lib/provider/staff-offboarding";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { applyTakesAppointments, parseStaffJobPreset, resolveStaffJobPreset } from "@/lib/provider/staff-job-presets";

const updateStaffSchema = z.object({
  name: z.string().optional(),
  email: z.string().email().optional(),
  phone: z.string().optional().nullable(),
  avatar_url: z.string().url().optional().nullable(),
  role: z.string().optional(),
  job: z.enum(["stylist", "senior", "front_desk", "manager"]).optional(),
  takes_appointments: z.boolean().optional(),
  is_active: z.boolean().optional(),
  mobileReady: z.boolean().optional(),
  commission_rate: z.number().min(0).max(100).optional().nullable(),
  location_ids: z.array(z.string().uuid()).optional(),
  service_ids: z.array(z.string().uuid()).optional(),
  /** Staff id or "any": move future bookings before deactivating. */
  reassign_to: z.string().min(1).optional().nullable(),
  /** Proceed despite future bookings (they stay assigned to the inactive staff). */
  force: z.boolean().optional(),
});

function staffAuditEntry(
  request: NextRequest,
  user: { id: string; role?: string },
  action: string,
  staffId: string,
  providerId: string,
  extra: { before?: Record<string, unknown> | null; after?: Record<string, unknown> | null; metadata?: Record<string, unknown> } = {},
) {
  return writeAuditLog({
    actor_user_id: user.id,
    actor_role: user.role ?? null,
    action,
    entity_type: "provider_staff",
    entity_id: staffId,
    module: "staff",
    risk_level: "medium",
    retention_tier: "access",
    before_json: extra.before ?? null,
    after_json: extra.after ?? null,
    metadata: { provider_id: providerId, ...(extra.metadata ?? {}) },
    ...extractRequestMeta(request),
  });
}

/** Staff may update their own row without manage_team (name/phone/avatar/mobile only). */
const selfEditStaffSchema = z.object({
  name: z.string().optional(),
  phone: z.string().optional().nullable(),
  avatar_url: z.string().url().optional().nullable(),
  mobileReady: z.boolean().optional(),
});

async function respondWithStaffDetail(
  supabase: Awaited<ReturnType<typeof getSupabaseServer>>,
  viewerUserId: string,
  staffId: string,
  providerId: string,
  request?: PermissionRequestContext,
) {
  const detail = await fetchStaffDetailForApi(supabase, staffId, providerId);
  if (!detail) {
    return notFoundResponse("Staff member not found");
  }
  const payVisible =
    detail.user_id === viewerUserId || (await canViewStaffPay(viewerUserId, request));
  const detailForViewer = redactStaffPayFields(detail, payVisible);
  const rosterDetailLevel = await getTeamRosterDetailLevel(viewerUserId, request);
  const redacted = redactStaffRowForViewer(
    {
      ...detailForViewer,
      user_id: (detail.user_id as string | null) ?? null,
      email: detail.email as string,
      phone: detail.phone as string | null,
    },
    viewerUserId,
    rosterDetailLevel,
  );
  const { user_id: _omitUserId, ...safe } = redacted;
  return successResponse(safe);
}

async function canManageOwnerSensitiveOps(
  user: { id: string; role?: string },
  request?: PermissionRequestContext,
): Promise<boolean> {
  if (user.role === "superadmin") return true;
  return isProviderOwner(user.id, request);
}

async function countOwners(
  supabase: Awaited<ReturnType<typeof getSupabaseServer>>,
  providerId: string,
): Promise<number> {
  const { count, error } = await supabase
    .from("provider_staff")
    .select("id", { count: "exact", head: true })
    .eq("provider_id", providerId)
    .eq("role", "owner");
  if (error) {
    console.warn("countOwners:", error);
    return 1;
  }
  return count ?? 0;
}

function mapDbRoleToApi(dbRole: string | null | undefined): string {
  if (dbRole === "owner") return "provider_owner";
  if (dbRole === "manager") return "provider_manager";
  return "provider_staff";
}

async function fetchStaffDetailForApi(
  supabase: Awaited<ReturnType<typeof getSupabaseServer>>,
  staffId: string,
  providerId: string,
): Promise<Record<string, unknown> | null> {
  const { data: row, error } = await getSupabaseAdmin()
    .from("provider_staff")
    .select(
      `
        id,
        user_id,
        provider_id,
        name,
        email,
        phone,
        avatar_url,
        role,
        is_active,
        mobile_ready,
        commission_rate,
        commission_percentage,
        commission_enabled,
        service_commission_rate,
        product_commission_rate,
        public_title,
        bookable_from,
        is_service_provider,
        enable_in_online_booking,
        time_clock_enabled,
        users:user_id(id, full_name, email, phone, avatar_url)
      `,
    )
    .eq("id", staffId)
    .eq("provider_id", providerId)
    .is("deleted_at", null)
    .single();

  if (error || !row) return null;

  const r = row as {
    id: string;
    user_id?: string | null;
    name?: string | null;
    email?: string | null;
    phone?: string | null;
    avatar_url?: string | null;
    role?: string;
    is_active?: boolean | null;
    mobile_ready?: boolean | null;
    commission_rate?: number | null;
    commission_percentage?: number | null;
    service_commission_rate?: number | null;
    product_commission_rate?: number | null;
    public_title?: string | null;
    bookable_from?: string | null;
    is_service_provider?: boolean | null;
    enable_in_online_booking?: boolean | null;
    time_clock_enabled?: boolean | null;
    users?: { full_name?: string; email?: string; phone?: string; avatar_url?: string } | null;
  };

  const locations: Array<{
    location_id: string;
    location_name: string | null;
    location_city: string | null;
    is_primary: boolean;
  }> = [];

  try {
    const { data: assignments } = await supabase
      .from("provider_staff_locations")
      .select("location_id, is_primary")
      .eq("staff_id", staffId);
    const assignmentRows = assignments ?? [];
    if (assignmentRows.length > 0) {
      const locationIds = assignmentRows.map((a: { location_id: string }) => a.location_id);
      const { data: locationDetails } = await supabase
        .from("provider_locations")
        .select("id, name, city")
        .in("id", locationIds);
      type StaffLocationRow = { id: string; name?: string | null; city?: string | null };
      const locMap = new Map<string, StaffLocationRow>(
        ((locationDetails ?? []) as StaffLocationRow[]).map((loc) => [loc.id, loc]),
      );
      for (const sl of assignmentRows as { location_id: string; is_primary?: boolean }[]) {
        const loc = locMap.get(sl.location_id);
        locations.push({
          location_id: sl.location_id,
          location_name: loc?.name ?? null,
          location_city: loc?.city ?? null,
          is_primary: sl.is_primary ?? false,
        });
      }
    }
  } catch (e) {
    console.warn("fetchStaffDetail locations:", e);
  }

  const { data: svcRows } = await supabase
    .from("staff_services")
    .select("offering_id")
    .eq("staff_id", staffId);
  const service_ids = (svcRows ?? []).map((x: { offering_id: string }) => x.offering_id);

  const apiRole = mapDbRoleToApi(r.role);

  return {
    id: r.id,
    user_id: r.user_id ?? null,
    name: r.name || r.users?.full_name || "Staff Member",
    email: r.email || r.users?.email || "",
    phone: r.phone || r.users?.phone || null,
    avatar_url: r.avatar_url || r.users?.avatar_url || null,
    role: apiRole,
    is_active: r.is_active ?? true,
    mobileReady: r.mobile_ready ?? false,
    commission_rate: r.commission_rate ?? null,
    commission_percentage: r.commission_percentage ?? null,
    service_commission_rate: r.service_commission_rate ?? null,
    product_commission_rate: r.product_commission_rate ?? null,
    public_title: r.public_title ?? null,
    bookable_from: r.bookable_from ?? null,
    is_service_provider: r.is_service_provider ?? true,
    enable_in_online_booking: r.enable_in_online_booking ?? true,
    time_clock_enabled: r.time_clock_enabled ?? false,
    locations,
    primary_location_id: locations.find((l) => l.is_primary)?.location_id ?? null,
    service_ids,
  };
}

/**
 * GET /api/provider/staff/[id]
 *
 * Get a specific staff member
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { user } = await requireRoleInApi(["provider_owner", "provider_staff", "superadmin"], request);

    const supabase = await getSupabaseServer(request);
    const { id } = await params;

    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    return respondWithStaffDetail(supabase, user.id, id, providerId, request);
  } catch (error) {
    return handleApiError(error, "Failed to fetch staff member");
  }
}

/**
 * PATCH /api/provider/staff/[id]
 *
 * Update a staff member
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { user } = await requireRoleInApi(["provider_owner", "provider_staff", "superadmin"], request);
    const supabase = await getSupabaseServer(request);
    const { id } = await params;
    const body = await request.json();

    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const ownStaffId = await getProviderStaffIdForUser(user.id, providerId);
    const editingSelf = ownStaffId === id;

    const canManageTeam =
      user.role === "superadmin" ||
      (await isProviderOwner(user.id, request)) ||
      (await hasPermission(user.id, "manage_team", undefined, request));

    if (!canManageTeam && !editingSelf) {
      return errorResponse(
        "You do not have permission to update team members.",
        "FORBIDDEN",
        403,
      );
    }

    if (!canManageTeam && editingSelf) {
      const selfParsed = selfEditStaffSchema.safeParse(body);
      if (!selfParsed.success) {
        return errorResponse("Validation failed", "VALIDATION_ERROR", 400, selfParsed.error.issues);
      }
      const d = selfParsed.data;
      const updateData: Record<string, unknown> = {};
      if (d.name !== undefined) updateData.name = d.name;
      if (d.phone !== undefined) updateData.phone = d.phone;
      if (d.avatar_url !== undefined) updateData.avatar_url = d.avatar_url;
      if (d.mobileReady !== undefined) updateData.mobile_ready = d.mobileReady;
      if (Object.keys(updateData).length > 0) {
        const { error: updateError } = await supabase.from("provider_staff").update(updateData).eq("id", id);
        if (updateError) {
          throw updateError;
        }
      }
      return respondWithStaffDetail(supabase, user.id, id, providerId, request);
    }

    const validationResult = updateStaffSchema.safeParse(body);
    if (!validationResult.success) {
      return errorResponse(
        "Validation failed",
        "VALIDATION_ERROR",
        400,
        validationResult.error.issues,
      );
    }

    const replaceLocations = Object.prototype.hasOwnProperty.call(body, "location_ids");
    const replaceServices = Object.prototype.hasOwnProperty.call(body, "service_ids");

    const { data: existingRow, error: existingErr } = await getSupabaseAdmin()
      .from("provider_staff")
      .select(
        "id, role, user_id, commission_rate, commission_percentage, service_commission_rate, product_commission_rate",
      )
      .eq("id", id)
      .eq("provider_id", providerId)
      .is("deleted_at", null)
      .single();

    if (existingErr || !existingRow) {
      return notFoundResponse("Staff member not found");
    }

    const existing = existingRow as {
      id: string;
      role: string;
      user_id?: string | null;
      commission_rate?: number | null;
      commission_percentage?: number | null;
      service_commission_rate?: number | null;
      product_commission_rate?: number | null;
    };
    const ownerOps = await canManageOwnerSensitiveOps(user, request);

    if (existing.role === "owner" && !ownerOps) {
      return errorResponse(
        "Only the business owner can change this team member.",
        "FORBIDDEN",
        403,
      );
    }

    const newRoleApi = validationResult.data.role;

    // F3-14: a non-owner (even with manage_team) may not change their own
    // role or job preset — that would let them self-assign the manager preset.
    if (
      editingSelf &&
      !ownerOps &&
      (newRoleApi !== undefined || validationResult.data.job !== undefined)
    ) {
      return errorResponse(
        "You cannot change your own role. Ask the business owner.",
        "FORBIDDEN",
        403,
      );
    }

    if (newRoleApi === "provider_owner" && existing.role !== "owner") {
      if (!ownerOps) {
        return errorResponse(
          "Only the business owner can assign the owner role.",
          "FORBIDDEN",
          403,
        );
      }
    }

    if (existing.role === "owner" && newRoleApi !== undefined && newRoleApi !== "provider_owner") {
      const n = await countOwners(supabase, providerId);
      if (n <= 1) {
        return errorResponse(
          "Cannot demote the only business owner. Add another owner first.",
          "VALIDATION_ERROR",
          400,
        );
      }
    }

    const updateData: Record<string, unknown> = {};
    const d = validationResult.data;
    const jobPreset = parseStaffJobPreset(d.job);
    const forceProceed = d.force === true || d.reassign_to != null;

    if (jobPreset) {
      const preset = resolveStaffJobPreset(jobPreset);
      if (existing.role === "owner" && preset.dbRole !== "owner") {
        const n = await countOwners(supabase, providerId);
        if (n <= 1) {
          return errorResponse(
            "Cannot demote the only business owner. Add another owner first.",
            "VALIDATION_ERROR",
            400,
          );
        }
      }
    }

    if (jobPreset && replaceServices && !forceProceed) {
      const sids = d.service_ids ?? [];
      const { data: currentServices } = await supabase
        .from("staff_services")
        .select("offering_id")
        .eq("staff_id", id);
      const nextSet = new Set(sids);
      const removed = (currentServices ?? [])
        .map((r: { offering_id: string }) => r.offering_id)
        .filter((oid) => !nextSet.has(oid));
      if (removed.length > 0) {
        const conflicts = await findFutureBookingsForStaff(supabase, providerId, id, {
          serviceIds: removed,
        });
        if (conflicts.length > 0) {
          return errorResponse(
            futureBookingsConflictResponse(conflicts).message,
            "FUTURE_BOOKINGS_CONFLICT",
            409,
            futureBookingsConflictResponse(conflicts),
          );
        }
      }
    }

    if (jobPreset) {
      const preset = resolveStaffJobPreset(jobPreset);
      const bookable = applyTakesAppointments(preset, d.takes_appointments);
      const permissions =
        jobPreset === "front_desk" && d.takes_appointments === true
          ? { ...preset.permissions, view_own_earnings: true }
          : preset.permissions;
      updateData.role = preset.dbRole;
      updateData.permissions = permissions;
      updateData.role_id = null;
      updateData.work_hours_enabled = preset.work_hours_enabled;
      updateData.is_service_provider = bookable.is_service_provider;
      updateData.enable_in_online_booking = bookable.enable_in_online_booking;
    }
    if (d.name !== undefined) updateData.name = d.name;
    if (d.email !== undefined) updateData.email = d.email;
    if (d.phone !== undefined) updateData.phone = d.phone;
    if (d.avatar_url !== undefined) updateData.avatar_url = d.avatar_url;
    if (d.role !== undefined && !jobPreset) {
      const dbRole =
        d.role === "provider_owner" ? "owner" : d.role === "provider_manager" ? "manager" : "employee";
      updateData.role = dbRole;
    }
    if (d.is_active !== undefined) updateData.is_active = d.is_active;
    if (d.mobileReady !== undefined) updateData.mobile_ready = d.mobileReady;
    if (d.commission_rate !== undefined) {
      Object.assign(updateData, commissionRatePatch(d.commission_rate, existing));
    }
    if (!forceProceed && d.is_active === false) {
      const conflicts = await findFutureBookingsForStaff(supabase, providerId, id);
      if (conflicts.length > 0) {
        return errorResponse(
          futureBookingsConflictResponse(conflicts).message,
          "FUTURE_BOOKINGS_CONFLICT",
          409,
          futureBookingsConflictResponse(conflicts),
        );
      }
    }

    let reassignedBookingIds: string[] = [];
    if (d.is_active === false && d.reassign_to) {
      const reassign = await reassignStaffWorkload(supabase, {
        providerId,
        fromStaffId: id,
        reassignTo: d.reassign_to,
        actorUserId: user.id,
      });
      if (reassign.ok === false) {
        return errorResponse(reassign.message, reassign.code, 400);
      }
      reassignedBookingIds = reassign.bookingIds;
    }

    if (d.is_active === false) {
      // Manual deactivation clears any over-cap grace marker.
      updateData.over_cap_grace_until = null;
    }

    if (Object.keys(updateData).length > 0) {
      const { error: updateError } = await supabase.from("provider_staff").update(updateData).eq("id", id);
      if (updateError) {
        throw updateError;
      }
    }

    if (d.is_active === false && existing.user_id) {
      await syncPortalRoleAfterWorkplaceChange(existing.user_id);
    }

    if (d.is_active === false) {
      const admin = getSupabaseAdmin();
      await revokeStaffInvitesForMember(admin, id, providerId, user.id);
      if (existing.user_id) {
        await revokeStaffUserSessionsIfOrphaned(admin, existing.user_id);
      }
      void staffAuditEntry(request, user, "staff.deactivated", id, providerId, {
        before: { is_active: true },
        after: { is_active: false },
        metadata: {
          reassign_to: d.reassign_to ?? null,
          force: d.force === true,
          reassigned_booking_ids: reassignedBookingIds.slice(0, 100),
        },
      });
    } else if (d.is_active === true) {
      void staffAuditEntry(request, user, "staff.reactivated", id, providerId, {
        before: { is_active: false },
        after: { is_active: true },
      });
    }

    if (updateData.role !== undefined && updateData.role !== existing.role) {
      void staffAuditEntry(request, user, "staff.role_changed", id, providerId, {
        before: { role: existing.role },
        after: { role: updateData.role },
      });
    }

    if (replaceLocations) {
      const locIds = d.location_ids ?? [];
      if (!forceProceed) {
        const locConflicts = await findFutureBookingsForStaff(supabase, providerId, id, {
          notAtLocationIds: locIds,
        });
        if (locConflicts.length > 0) {
          return errorResponse(
            `${locConflicts.length} future booking(s) are at a location being removed. Reassign or reschedule them, or pass force to proceed.`,
            "FUTURE_BOOKINGS_CONFLICT",
            409,
            futureBookingsConflictResponse(locConflicts),
          );
        }
      }
      await supabase.from("provider_staff_locations").delete().eq("staff_id", id);
      if (locIds.length > 0) {
        const { data: locs } = await supabase
          .from("provider_locations")
          .select("id")
          .eq("provider_id", providerId)
          .in("id", locIds);
        const valid = new Set((locs ?? []).map((l: { id: string }) => l.id));
        const assignments = locIds
          .filter((lid) => valid.has(lid))
          .map((locId, i) => ({
            staff_id: id,
            location_id: locId,
            is_primary: i === 0,
          }));
        if (assignments.length > 0) {
          await supabase.from("provider_staff_locations").insert(assignments);
        }
      }
    }

    if (replaceServices) {
      const sids = d.service_ids ?? [];
      if (!forceProceed && sids.length >= 0) {
        const { data: currentServices } = await supabase
          .from("staff_services")
          .select("offering_id")
          .eq("staff_id", id);
        const nextSet = new Set(sids);
        const removed = (currentServices ?? [])
          .map((r: { offering_id: string }) => r.offering_id)
          .filter((oid) => !nextSet.has(oid));
        if (removed.length > 0) {
          const conflicts = await findFutureBookingsForStaff(supabase, providerId, id, {
            serviceIds: removed,
          });
          if (conflicts.length > 0) {
            return errorResponse(
              futureBookingsConflictResponse(conflicts).message,
              "FUTURE_BOOKINGS_CONFLICT",
              409,
              futureBookingsConflictResponse(conflicts),
            );
          }
        }
      }
      await replaceStaffServicesForStaff(supabase, providerId, id, sids);
    }

    return respondWithStaffDetail(supabase, user.id, id, providerId, request);
  } catch (error) {
    return handleApiError(error, "Failed to update staff member");
  }
}

/**
 * DELETE /api/provider/staff/[id]
 *
 * Remove a staff member
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const permissionCheck = await requirePermission("manage_team", request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;

    const supabase = await getSupabaseServer(request);
    const { id } = await params;

    // `reassign_to` / `force` come from the query string or an optional JSON body.
    const url = new URL(request.url);
    let body: Record<string, unknown> = {};
    try {
      const text = await request.text();
      if (text) body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      body = {};
    }
    const reassignTo =
      (typeof body.reassign_to === "string" && body.reassign_to) ||
      url.searchParams.get("reassign_to") ||
      null;
    const force = body.force === true || url.searchParams.get("force") === "true";

    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const { data: existingRow, error: existingErr } = await getSupabaseAdmin()
      .from("provider_staff")
      .select("id, role, user_id, name, is_active")
      .eq("id", id)
      .eq("provider_id", providerId)
      .is("deleted_at", null)
      .single();

    if (existingErr || !existingRow) {
      return notFoundResponse("Staff member not found");
    }

    const existing = existingRow as { id: string; role: string; user_id?: string | null; name?: string | null; is_active?: boolean | null };
    const ownerOps = await canManageOwnerSensitiveOps(user, request);

    if (existing.role === "owner") {
      if (!ownerOps) {
        return errorResponse(
          "Only the business owner can remove this account.",
          "FORBIDDEN",
          403,
        );
      }
      const n = await countOwners(supabase, providerId);
      if (n <= 1) {
        return errorResponse("Cannot remove the only business owner.", "VALIDATION_ERROR", 400);
      }
    }

    // Future bookings guard: 409 with the list unless reassigning or forcing.
    if (!reassignTo && !force) {
      const conflicts = await findFutureBookingsForStaff(supabase, providerId, id);
      if (conflicts.length > 0) {
        return errorResponse(
          futureBookingsConflictResponse(conflicts).message,
          "FUTURE_BOOKINGS_CONFLICT",
          409,
          futureBookingsConflictResponse(conflicts),
        );
      }
    }

    let reassignedBookingIds: string[] = [];
    let reassignedTo: string | null = null;
    if (reassignTo) {
      const reassign = await reassignStaffWorkload(supabase, {
        providerId,
        fromStaffId: id,
        reassignTo,
        actorUserId: user.id,
      });
      if (reassign.ok === false) {
        return errorResponse(reassign.message, reassign.code, 400);
      }
      reassignedBookingIds = reassign.bookingIds;
      reassignedTo = reassign.toStaffId;
    }

    // Soft delete: FKs on money/time tables are RESTRICT (872), so nothing is wiped.
    const { error: deleteError } = await supabase
      .from("provider_staff")
      .update({
        deleted_at: new Date().toISOString(),
        is_active: false,
        over_cap_grace_until: null,
        invite_token: null,
        invite_token_expires_at: null,
      })
      .eq("id", id)
      .is("deleted_at", null);

    if (deleteError) {
      throw deleteError;
    }

    if (existing.user_id) {
      await syncPortalRoleAfterWorkplaceChange(existing.user_id);
    }

    const admin = getSupabaseAdmin();
    await revokeStaffInvitesForMember(admin, id, providerId, user.id);
    if (existing.user_id) {
      await revokeStaffUserSessionsIfOrphaned(admin, existing.user_id);
    }

    void staffAuditEntry(request, user, "staff.removed", id, providerId, {
      before: { is_active: existing.is_active ?? true, deleted_at: null, role: existing.role },
      after: { is_active: false, deleted_at: "now", role: existing.role },
      metadata: {
        staff_name: existing.name ?? null,
        reassign_to: reassignedTo,
        force,
        reassigned_booking_ids: reassignedBookingIds.slice(0, 100),
      },
    });

    return successResponse({
      success: true,
      reassigned_to: reassignedTo,
      reassigned_booking_count: reassignedBookingIds.length,
    });
  } catch (error) {
    return handleApiError(error, "Failed to delete staff member");
  }
}
