import { afterEach, describe, expect, it, vi } from "vitest";

const mockGetAal = vi.fn();
const mockGetSupabaseServer = vi.fn();

vi.mock("@/lib/supabase/server", () => ({
  getSupabaseServer: (...args: unknown[]) => mockGetSupabaseServer(...args),
}));

vi.mock("@/lib/security/platform-security-settings", () => ({
  loadPlatformSecuritySettings: vi.fn().mockResolvedValue({
    settings: {
      two_factor: {
        enabled: false,
        required_for_admins: true,
        required_roles: [],
        enforce_all_from: null,
      },
      admin_session_max_age: 720,
      admin_ip_allowlist: [],
      rate_limiting: { enabled: true, max_attempts: 5, window_minutes: 15, lockout_minutes: 30 },
    },
    privateRowId: null,
  }),
}));

import { requireAdminMfaIfRequired } from "@/lib/supabase/api-helpers";
import type { NextRequest } from "next/server";

describe("ADMIN_MFA_ALWAYS floor", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it("requires AAL2 when ADMIN_MFA_ALWAYS=true even if DB disables MFA", async () => {
    vi.stubEnv("ADMIN_MFA_ALWAYS", "true");
    mockGetSupabaseServer.mockResolvedValue({
      auth: {
        mfa: {
          getAuthenticatorAssuranceLevel: mockGetAal,
        },
      },
    });
    mockGetAal.mockResolvedValue({ data: { currentLevel: "aal1" }, error: null });

    const req = new Request("http://localhost/api/admin/nav-counts", {
      headers: { cookie: "sb-test=1" },
    }) as NextRequest;

    await expect(requireAdminMfaIfRequired(req, "superadmin")).rejects.toMatchObject({
      code: "MFA_REQUIRED",
    });
  });
});