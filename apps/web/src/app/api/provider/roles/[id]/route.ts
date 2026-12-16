import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import {
  requireRoleInApi,
  successResponse,
  handleApiError,
  getProviderIdForUser,
  notFoundResponse,
  errorResponse,
} from "@/lib/supabase/api-helpers";
import { isProviderOwner, hasPermission, normalizeStaffPermissions } from "@/lib/auth/permissions";
import { staffPermissionsToStoredJson } from "@/lib/auth/staff-permissions-payload";
import { findRolePermissionsAboveCeiling } from "@/lib/auth/role-permission-ceiling";
import { z } from "zod";

const updateSchema = z.object({
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  permissions: z.record(z.string(), z.boolean()).optional(),
  calendar_scope: z.enum(["own", "all"]).optional(),
  is_active: z.boolean().optional(),
});

/**
 * PATCH /api/provider/roles/[id]
 * Update a role
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { user } = await requireRoleInApi(["provider_owner", "provider_staff", "superadmin"], request);
    if (user.role !== "superadmin") {
      const canManageRoles =
        (await isProviderOwner(user.id, request)) ||
        (await hasPermission(user.id, "manage_team", undefined, request));
      if (!canManageRoles) {
        return errorResponse(
          "Only owners or users with Manage team can update roles.",
          "FORBIDDEN",
          403,
        );
      }
    }
    const supabase = await getSupabaseServer(request);
    const { id } = await params;
    const providerId = await getProviderIdForUser(user.id, supabase);

    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const body = await request.json();
    const validationResult = updateSchema.safeParse(body);

    if (!validationResult.success) {
      return errorResponse(
        "Validation failed",
        "VALIDATION_ERROR",
        400,
        validationResult.error.issues,
      );
    }

    const { data: existing } = await supabase
      .from("provider_roles")
      .select("id, permissions")
      .eq("id", id)
      .eq("provider_id", providerId)
      .single();

    if (!existing) {
      return notFoundResponse("Role not found");
    }

    const updateData: Record<string, unknown> = {};
    if (validationResult.data.name !== undefined) {
      updateData.name = validationResult.data.name;
    }
    if (validationResult.data.description !== undefined) {
      updateData.description = validationResult.data.description || null;
    }
    if (
      validationResult.data.permissions !== undefined ||
      validationResult.data.calendar_scope !== undefined
    ) {
      const disallowed = await findRolePermissionsAboveCeiling(
        user,
        validationResult.data.permissions,
        validationResult.data.calendar_scope,
        request,
      );
      if (disallowed.length > 0) {
        return errorResponse(
          `You cannot grant permissions you do not have: ${disallowed.join(", ")}`,
          "FORBIDDEN",
          403,
          { disallowed_permissions: disallowed },
        );
      }
      let storedPermissions: unknown = existing.permissions;
      if (typeof storedPermissions === "string") {
        try {
          storedPermissions = JSON.parse(storedPermissions);
        } catch {
          storedPermissions = {};
        }
      }
      const existingNormalized = normalizeStaffPermissions(
        storedPermissions && typeof storedPermissions === "object"
          ? (storedPermissions as Record<string, unknown>)
          : {},
      );
      const existingBooleans: Record<string, boolean> = {};
      for (const [key, value] of Object.entries(existingNormalized)) {
        if (key !== "calendar_scope" && value === true) existingBooleans[key] = true;
      }
      const scope =
        validationResult.data.calendar_scope ??
        (existingNormalized.calendar_scope === "all" || existingNormalized.calendar_scope === "own"
          ? existingNormalized.calendar_scope
          : undefined);
      updateData.permissions = staffPermissionsToStoredJson(
        validationResult.data.permissions ?? existingBooleans,
        scope,
      );
    }
    if (validationResult.data.is_active !== undefined) {
      updateData.is_active = validationResult.data.is_active;
    }

    const { data, error } = await supabase
      .from("provider_roles")
      .update(updateData)
      .eq("id", id)
      .select()
      .single();

    if (error) {
      throw error;
    }

    return successResponse({
      ...data,
      permissions:
        data.permissions && typeof data.permissions === "string"
          ? normalizeStaffPermissions(JSON.parse(data.permissions))
          : normalizeStaffPermissions(data.permissions),
    });
  } catch (error) {
    return handleApiError(error, "Failed to update role");
  }
}

/**
 * DELETE /api/provider/roles/[id]
 * Delete a role
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { user } = await requireRoleInApi(["provider_owner", "provider_staff", "superadmin"], request);
    if (user.role !== "superadmin") {
      const canManageRoles =
        (await isProviderOwner(user.id, request)) ||
        (await hasPermission(user.id, "manage_team", undefined, request));
      if (!canManageRoles) {
        return errorResponse(
          "Only owners or users with Manage team can delete roles.",
          "FORBIDDEN",
          403,
        );
      }
    }
    const supabase = await getSupabaseServer(request);
    const { id } = await params;
    const providerId = await getProviderIdForUser(user.id, supabase);

    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const { data: existing } = await supabase
      .from("provider_roles")
      .select("id")
      .eq("id", id)
      .eq("provider_id", providerId)
      .single();

    if (!existing) {
      return notFoundResponse("Role not found");
    }

    const { error } = await supabase.from("provider_roles").delete().eq("id", id);

    if (error) {
      throw error;
    }

    return successResponse({ success: true });
  } catch (error) {
    return handleApiError(error, "Failed to delete role");
  }
}
