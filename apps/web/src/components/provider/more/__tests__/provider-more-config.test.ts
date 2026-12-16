import { describe, expect, it } from "vitest";
import { passesMorePermissionGate } from "../provider-more-config";
import {
  getDefaultStaffPermissionsForDbRole,
  getReceptionistPresetPermissions,
} from "@/lib/provider/staff-invite-default-permissions";
import { resolveStaffJobPreset } from "@/lib/provider/staff-job-presets";

const opts = (permissions: ReturnType<typeof getReceptionistPresetPermissions>) => ({
  isOwner: false,
  permissions,
  canRequestPayouts: false,
  canViewSales:
    permissions.create_sales === true ||
    permissions.process_payments === true ||
    permissions.view_sales === true,
});

describe("provider more menu matches salon roles", () => {
  it("shows the front desk the till and the book, not the books or salon setup", () => {
    const gate = opts(getReceptionistPresetPermissions());
    expect(passesMorePermissionGate("sales", gate)).toBe(true);
    expect(passesMorePermissionGate("team", gate)).toBe(true);
    expect(passesMorePermissionGate("books", gate)).toBe(false);
    expect(passesMorePermissionGate("reports", gate)).toBe(false);
    expect(passesMorePermissionGate("payouts", gate)).toBe(false);
    expect(passesMorePermissionGate("marketing", gate)).toBe(false);
    expect(passesMorePermissionGate("catalogue", gate)).toBe(false);
    expect(passesMorePermissionGate("edit_settings", gate)).toBe(false);
  });

  it("shows a manager finance, reports, marketing, catalogue, and team, not business settings", () => {
    const gate = opts(getDefaultStaffPermissionsForDbRole("manager"));
    expect(passesMorePermissionGate("books", gate)).toBe(true);
    expect(passesMorePermissionGate("reports", gate)).toBe(true);
    expect(passesMorePermissionGate("marketing", gate)).toBe(true);
    expect(passesMorePermissionGate("catalogue", gate)).toBe(true);
    expect(passesMorePermissionGate("team", gate)).toBe(true);
    expect(passesMorePermissionGate("sales", gate)).toBe(true);
    expect(passesMorePermissionGate("edit_settings", gate)).toBe(false);
    expect(passesMorePermissionGate("payouts", gate)).toBe(false);
  });

  it("shows a stylist their own work and hides the till, team, and books", () => {
    const gate = opts(getDefaultStaffPermissionsForDbRole("employee"));
    expect(passesMorePermissionGate("sales", gate)).toBe(false);
    expect(passesMorePermissionGate("books", gate)).toBe(false);
    expect(passesMorePermissionGate("team", gate)).toBe(false);
    expect(passesMorePermissionGate("catalogue", gate)).toBe(false);
    expect(passesMorePermissionGate(undefined, gate)).toBe(true);
  });

  it("lets a senior stylist take payment without opening the books", () => {
    const gate = opts(resolveStaffJobPreset("senior").permissions);
    expect(passesMorePermissionGate("sales", gate)).toBe(true);
    expect(passesMorePermissionGate("books", gate)).toBe(false);
    expect(passesMorePermissionGate("team", gate)).toBe(false);
  });
});
