import { describe, expect, it } from "vitest";
import { ADMIN_SECTION_ROLES } from "@/lib/admin-sections";
import {
  grantedAdminPermissionKeys,
  legacyAdminPermissionAllowed,
  staffPermissionKeyFor,
} from "@/lib/auth/live-permission-check";
import { setStaffPermission } from "@/lib/auth/permission-editor";

describe("live permission check", () => {
  it("maps legacy admin keys onto the section matrix", () => {
    expect(legacyAdminPermissionAllowed("admin_finance", "admin:manage_finance", ADMIN_SECTION_ROLES)).toBe(
      true,
    );
    expect(legacyAdminPermissionAllowed("admin_finance", "admin:manage_users", ADMIN_SECTION_ROLES)).toBe(
      false,
    );
    expect(legacyAdminPermissionAllowed("admin_finance", "admin:full_access", ADMIN_SECTION_ROLES)).toBe(
      false,
    );
    expect(legacyAdminPermissionAllowed("superadmin", "admin:full_access")).toBe(true);
    expect(legacyAdminPermissionAllowed("admin_finance", "view_calendar")).toBeNull();
  });

  it("maps legacy provider keys onto staff permissions and ignores unknown keys", () => {
    expect(staffPermissionKeyFor("provider:manage_staff")).toBe("manage_team");
    expect(staffPermissionKeyFor("edit_services")).toBe("edit_services");
    expect(staffPermissionKeyFor("manage_clients")).toBeNull();
    expect(staffPermissionKeyFor("calendar_scope")).toBeNull();
  });

  it("lists finance access for the finance admin role", () => {
    expect(grantedAdminPermissionKeys("admin_finance", ADMIN_SECTION_ROLES)).toContain(
      "admin:manage_finance",
    );
    expect(grantedAdminPermissionKeys("admin_finance", ADMIN_SECTION_ROLES)).not.toContain(
      "admin:full_access",
    );
  });
});

describe("permission editor finance link", () => {
  it("turns manage finance on with edit settings and keeps it on", () => {
    const next = setStaffPermission({ manage_finance: false }, "edit_settings", true);
    expect(next.edit_settings).toBe(true);
    expect(next.manage_finance).toBe(true);
    const locked = setStaffPermission(next, "manage_finance", false);
    expect(locked.manage_finance).toBe(true);
  });
});
