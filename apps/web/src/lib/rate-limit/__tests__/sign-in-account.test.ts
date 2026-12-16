import { beforeEach, describe, expect, it, vi } from "vitest";

const mockLoad = vi.fn();

vi.mock("@/lib/security/platform-security-settings", () => ({
  loadPlatformSecuritySettings: (...args: unknown[]) => mockLoad(...args),
}));

import {
  __resetSignInAccountConfigCacheForTests,
  checkAccountSignInGate,
  noteAccountSignInFailure,
} from "@/lib/rate-limit/sign-in-account";

const enabledPolicy = {
  settings: {
    rate_limiting: {
      enabled: true,
      max_attempts: 3,
      window_minutes: 15,
      lockout_minutes: 30,
    },
  },
  privateRowId: null,
};

describe("sign-in-account", () => {
  beforeEach(() => {
    __resetSignInAccountConfigCacheForTests();
    mockLoad.mockReset();
    mockLoad.mockResolvedValue(enabledPolicy);
  });

  it("starts open for a fresh email", async () => {
    const gate = await checkAccountSignInGate("user@example.com");
    expect(gate.requireCaptcha).toBe(false);
    expect(gate.locked).toBe(false);
  });

  it("requires captcha after repeated failures", async () => {
    const email = "lockout@example.com";
    for (let i = 0; i < 3; i++) {
      await noteAccountSignInFailure(email);
    }
    const gate = await checkAccountSignInGate(email);
    expect(gate.requireCaptcha).toBe(true);
    expect(gate.locked).toBe(true);
  });

  it("stays open when rate limiting is disabled, including later requests in the cache window", async () => {
    mockLoad.mockResolvedValue({
      settings: {
        rate_limiting: {
          enabled: false,
          max_attempts: 1,
          window_minutes: 15,
          lockout_minutes: 30,
        },
      },
      privateRowId: null,
    });
    const email = "disabled@example.com";
    await checkAccountSignInGate(email);
    await noteAccountSignInFailure(email);
    await noteAccountSignInFailure(email);
    const gate = await checkAccountSignInGate(email);
    expect(gate.locked).toBe(false);
  });

  it("fails open when security settings cannot be loaded", async () => {
    mockLoad.mockRejectedValue(new Error("db down"));
    const gate = await checkAccountSignInGate("outage@example.com");
    expect(gate.locked).toBe(false);
    expect(gate.requireCaptcha).toBe(false);
  });
});