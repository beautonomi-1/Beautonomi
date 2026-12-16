import { beforeEach, describe, expect, it, vi } from "vitest";

const fromPrivate = vi.fn();
const fromSettings = vi.fn();

vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => ({
    from: (table: string) => {
      if (table === "platform_security_settings") {
        return {
          select: () => ({
            is: () => ({
              limit: () => ({
                maybeSingle: fromPrivate,
              }),
            }),
          }),
        };
      }
      if (table === "platform_settings") {
        return {
          select: () => ({
            eq: () => ({
              is: () => ({
                order: () => ({
                  limit: () => ({
                    maybeSingle: fromSettings,
                  }),
                }),
              }),
            }),
          }),
        };
      }
      throw new Error(`unexpected table ${table}`);
    },
  }),
}));

import {
  __resetPlatformSecuritySettingsCacheForTests,
  loadPlatformSecuritySettings,
} from "@/lib/security/platform-security-settings";

describe("loadPlatformSecuritySettings", () => {
  beforeEach(() => {
    __resetPlatformSecuritySettingsCacheForTests();
    vi.clearAllMocks();
  });

  it("prefers platform_security_settings over platform_settings", async () => {
    fromPrivate.mockResolvedValue({
      data: {
        id: "sec-1",
        security: {
          two_factor: { enabled: true, required_for_admins: true, required_roles: [] },
          admin_session_max_age: 240,
          admin_ip_allowlist: ["198.51.100.0/24"],
          rate_limiting: { enabled: true, max_attempts: 5, window_minutes: 15, lockout_minutes: 30 },
        },
      },
      error: null,
    });
  fromSettings.mockResolvedValue({
      data: {
        settings: {
          security: {
            two_factor: { enabled: false, required_for_admins: false, required_roles: [] },
          },
        },
      },
      error: null,
    });

    const { settings, privateRowId } = await loadPlatformSecuritySettings();
    expect(privateRowId).toBe("sec-1");
    expect(settings.two_factor.enabled).toBe(true);
    expect(settings.admin_ip_allowlist).toEqual(["198.51.100.0/24"]);
    expect(fromSettings).not.toHaveBeenCalled();
  });

  it("falls back to platform_settings when private table empty", async () => {
    fromPrivate.mockResolvedValue({ data: null, error: null });
    fromSettings.mockResolvedValue({
      data: {
        settings: {
          security: {
            two_factor: { enabled: true, required_for_admins: true, required_roles: ["superadmin"] },
            admin_session_max_age: 120,
          },
        },
      },
      error: null,
    });

    const { settings } = await loadPlatformSecuritySettings();
    expect(settings.two_factor.required_roles).toEqual(["superadmin"]);
    expect(settings.admin_session_max_age).toBe(120);
  });
});