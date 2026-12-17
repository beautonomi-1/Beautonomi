import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockRequireSuperadmin = vi.fn();
const mockRequireAdminSection = vi.fn();
const mockPersist = vi.fn();
const mockLoad = vi.fn();
const mockSlack = vi.fn();

vi.mock("@/lib/supabase/api-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/api-helpers")>();
  return {
    ...actual,
    requireSuperadmin: (...args: unknown[]) => mockRequireSuperadmin(...args),
    requireAdminSection: (...args: unknown[]) => mockRequireAdminSection(...args),
  };
});

vi.mock("@/lib/security/platform-security-settings", () => ({
  loadPlatformSecuritySettings: (...args: unknown[]) => mockLoad(...args),
  persistPlatformSecuritySettings: (...args: unknown[]) => mockPersist(...args),
}));

vi.mock("@/lib/audit/audit", () => ({
  writeAuditLog: vi.fn().mockResolvedValue(undefined),
  extractRequestMeta: () => ({ ip_address: "198.51.100.1", user_agent: "vitest" }),
  computeChangedFields: (before: Record<string, unknown>, after: Record<string, unknown>) =>
    Object.keys(after).filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k])),
}));

vi.mock("@/lib/integrations/slack/ops-triggers", () => ({
  slackNotifySecurityPolicyChanged: (...args: unknown[]) => mockSlack(...args),
}));

import { PATCH } from "../route";

describe("PATCH /api/admin/security", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLoad.mockResolvedValue({
      settings: {
        two_factor: { enabled: true, required_for_admins: true, required_roles: [], enforce_all_from: null },
        rate_limiting: { enabled: true, max_attempts: 5, window_minutes: 15, lockout_minutes: 30 },
        admin_ip_allowlist: [],
        admin_session_max_age: 720,
      },
      privateRowId: "row-1",
    });
    mockPersist.mockResolvedValue("row-1");
    mockSlack.mockResolvedValue(undefined);
  });

  it("merges partial two_factor without dropping enabled", async () => {
    mockRequireSuperadmin.mockResolvedValue({ user: { id: "u1", role: "superadmin" } });

    const req = new NextRequest("http://localhost/api/admin/security", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ two_factor: { required_for_admins: false } }),
    });

    const res = await PATCH(req);
    expect(res.status).toBe(200);
    const persistArg = mockPersist.mock.calls[0][0] as { two_factor: { enabled: boolean } };
    expect(persistArg.two_factor.enabled).toBe(true);
    expect(persistArg.two_factor.required_for_admins).toBe(false);
  });

  it("notifies Slack when MFA changes", async () => {
    mockRequireSuperadmin.mockResolvedValue({ user: { id: "u1", role: "superadmin" } });
    mockLoad.mockResolvedValue({
      settings: {
        two_factor: { enabled: false, required_for_admins: true, required_roles: [], enforce_all_from: null },
        rate_limiting: { enabled: true, max_attempts: 5, window_minutes: 15, lockout_minutes: 30 },
        admin_ip_allowlist: [],
        admin_session_max_age: 720,
      },
      privateRowId: "row-1",
    });

    const req = new NextRequest("http://localhost/api/admin/security", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ two_factor: { enabled: true } }),
    });

    await PATCH(req);
    expect(mockSlack).toHaveBeenCalled();
  });
});