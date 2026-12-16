/**
 * Live permission answers for the legacy /api/permissions endpoints.
 * Those routes used to read role_permissions / has_permission, which is not
 * the provider staff catalog or the admin section matrix.
 */

import type { NextRequest } from "next/server";
import {
  ADMIN_SECTION_FINANCE,
  ADMIN_SECTION_OVERVIEW,
  ADMIN_SECTION_PLATFORM_CONFIG,
  ADMIN_SECTION_PROVIDERS_OPERATIONS,
  ADMIN_SECTION_USERS_TRUST,
  ALL_ADMIN_ROLES,
  canAccessSection,
  type AdminSection,
  type StoredSectionRoles,
} from "@/lib/admin-sections";
import { getAllPermissions, hasPermission, type StaffPermissions } from "@/lib/auth/permissions";
import type { UserRole } from "@/types/beautonomi";

const LEGACY_ADMIN_SECTIONS: Record<string, AdminSection> = {
  "admin:view_dashboard": ADMIN_SECTION_OVERVIEW,
  "admin:manage_users": ADMIN_SECTION_USERS_TRUST,
  "admin:manage_providers": ADMIN_SECTION_PROVIDERS_OPERATIONS,
  "admin:manage_bookings": ADMIN_SECTION_PROVIDERS_OPERATIONS,
  "admin:manage_settings": ADMIN_SECTION_PLATFORM_CONFIG,
  "admin:manage_feature_flags": ADMIN_SECTION_PLATFORM_CONFIG,
  "admin:view_reports": ADMIN_SECTION_OVERVIEW,
  "admin:manage_finance": ADMIN_SECTION_FINANCE,
};

const LEGACY_PROVIDER_KEYS: Record<string, keyof StaffPermissions> = {
  "provider:manage_services": "edit_services",
  "provider:manage_staff": "manage_team",
  "provider:view_bookings": "view_calendar",
};

export function staffPermissionKeyFor(permissionKey: string): keyof StaffPermissions | null {
  const mapped = LEGACY_PROVIDER_KEYS[permissionKey];
  if (mapped) return mapped;
  if (permissionKey === "calendar_scope") return null;
  if (Object.prototype.hasOwnProperty.call(getAllPermissions(), permissionKey)) {
    return permissionKey as keyof StaffPermissions;
  }
  return null;
}

export function legacyAdminPermissionAllowed(
  role: string,
  permissionKey: string,
  sectionRoles?: Record<AdminSection, UserRole[]> | StoredSectionRoles,
): boolean | null {
  if (!permissionKey.startsWith("admin:")) return null;
  if (permissionKey === "admin:full_access") return role === "superadmin";
  const section = LEGACY_ADMIN_SECTIONS[permissionKey];
  if (!section) return false;
  if (!(ALL_ADMIN_ROLES as readonly string[]).includes(role)) return false;
  return canAccessSection(role as UserRole, section, sectionRoles);
}

export async function sessionHasLivePermission(
  user: { id: string; role?: string | null },
  permissionKey: string,
  request?: NextRequest | Request,
  sectionRoles?: Record<AdminSection, UserRole[]> | StoredSectionRoles,
): Promise<boolean> {
  const role = String(user.role ?? "");
  const adminAnswer = legacyAdminPermissionAllowed(role, permissionKey, sectionRoles);
  if (adminAnswer !== null) return adminAnswer;

  const staffKey = staffPermissionKeyFor(permissionKey);
  if (!staffKey) return false;
  if (role !== "provider_owner" && role !== "provider_staff" && role !== "superadmin") {
    return false;
  }
  return hasPermission(user.id, staffKey, undefined, request);
}

export function grantedAdminPermissionKeys(
  role: string,
  sectionRoles?: Record<AdminSection, UserRole[]> | StoredSectionRoles,
): string[] {
  const keys = Object.keys(LEGACY_ADMIN_SECTIONS).filter((key) =>
    legacyAdminPermissionAllowed(role, key, sectionRoles),
  );
  if (role === "superadmin") keys.unshift("admin:full_access");
  return keys;
}
