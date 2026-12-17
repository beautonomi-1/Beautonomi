import { z } from "zod";
import {
  getAllPermissions,
  normalizeStaffPermissions,
  type StaffPermissions,
} from "@/lib/auth/permissions";

const calendarScopeSchema = z.enum(["own", "all"]).optional();

export const staffPermissionsPatchSchema = z.object({
  permissions: z.record(z.string(), z.boolean()),
  calendar_scope: calendarScopeSchema,
});

export const rolePermissionsPayloadSchema = z.object({
  permissions: z.record(z.string(), z.boolean()).optional(),
  calendar_scope: calendarScopeSchema,
});

/**
 * True canonical keys after alias mapping and the edit_settings → manage_finance rule.
 * Legacy keys such as manage_clients are included here so a save cannot drop them.
 */
export function grantedStaffPermissionBooleans(
  source: Record<string, boolean> | Record<string, unknown> | null | undefined,
): Record<string, boolean> {
  const normalized = normalizeStaffPermissions((source ?? {}) as Record<string, unknown>);
  const out: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(normalized)) {
    if (key !== "calendar_scope" && value === true) out[key] = true;
  }
  return out;
}

/** Merge boolean toggles + scope for DB JSON on provider_staff / provider_roles. */
export function staffPermissionsToStoredJson(
  booleans: Record<string, boolean>,
  calendarScope?: "own" | "all",
): Record<string, unknown> {
  const normalized = normalizeStaffPermissions(booleans) as StaffPermissions;
  const scope =
    calendarScope ??
    normalized.calendar_scope ??
    (normalized.view_calendar && (normalized.manage_team || normalized.edit_settings)
      ? "all"
      : "own");
  // Always persist a scope. An empty object is the stored signal for
  // "use the role default pack", so a save of all-off must not write {}.
  return { ...normalized, calendar_scope: scope };
}

export function booleanKeysFromStaffPermissions(): string[] {
  return Object.keys(getAllPermissions()).filter((k) => k !== "calendar_scope");
}
