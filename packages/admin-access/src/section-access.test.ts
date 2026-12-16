import { describe, expect, it } from "vitest";
import {
  ADMIN_SECTION_FINANCE,
  ADMIN_SECTION_OVERVIEW,
  ADMIN_SECTION_SECURITY_COMPLIANCE,
  canAccessAdminPortalSection,
} from "./index";

describe("canAccessAdminPortalSection", () => {
  it("hides sections from non-superadmins until the matrix has loaded", () => {
    expect(
      canAccessAdminPortalSection({
        role: "admin_finance",
        section: ADMIN_SECTION_FINANCE,
        sectionRoles: null,
        withholdUntilMatrix: true,
      }),
    ).toBe(false);
  });

  it("keeps superadmin access while the matrix is missing", () => {
    expect(
      canAccessAdminPortalSection({
        role: "superadmin",
        section: ADMIN_SECTION_OVERVIEW,
        sectionRoles: null,
        withholdUntilMatrix: true,
      }),
    ).toBe(true);
  });

  it("requires the section matrix and a GRC overview grant for Security & Compliance", () => {
    expect(
      canAccessAdminPortalSection({
        role: "admin_grc",
        section: ADMIN_SECTION_SECURITY_COMPLIANCE,
        grcHubEnabled: true,
        canAccessSecurityCompliance: true,
      }),
    ).toBe(true);
    expect(
      canAccessAdminPortalSection({
        role: "admin_support",
        section: ADMIN_SECTION_SECURITY_COMPLIANCE,
        grcHubEnabled: true,
        canAccessSecurityCompliance: true,
      }),
    ).toBe(false);
    expect(
      canAccessAdminPortalSection({
        role: "admin_grc",
        section: ADMIN_SECTION_SECURITY_COMPLIANCE,
        grcHubEnabled: true,
        canAccessSecurityCompliance: false,
      }),
    ).toBe(false);
  });
});
