import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { SupabaseClient, User } from "@supabase/supabase-js";

const mockAdminSignIn = vi.fn();
const mockAnonSignIn = vi.fn();
const mockGetSupabaseAdmin = vi.fn();

vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => mockGetSupabaseAdmin(),
}));

vi.mock("@supabase/supabase-js", () => ({
  createClient: () => ({ auth: { signInWithPassword: (...args: unknown[]) => mockAnonSignIn(...args) } }),
}));

const user = { id: "user_1", email: "person@example.com", phone: "27123456789" } as unknown as User;
const callerClient = {} as SupabaseClient;

describe("verifyCurrentPasswordForUser", () => {
  const env = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://abc.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon-key";
    mockGetSupabaseAdmin.mockReturnValue({
      auth: { signInWithPassword: (...args: unknown[]) => mockAdminSignIn(...args) },
    });
  });

  afterEach(() => {
    process.env = { ...env };
  });

  it("checks the password with the service-role client, which Auth captcha does not gate", async () => {
    mockAdminSignIn.mockResolvedValue({ error: null });
    const { verifyCurrentPasswordForUser } = await import("../verify-current-password");
    await expect(verifyCurrentPasswordForUser(callerClient, user, "secret")).resolves.toBe(true);
    expect(mockAdminSignIn).toHaveBeenCalledWith({ email: "person@example.com", password: "secret", options: undefined });
    expect(mockAnonSignIn).not.toHaveBeenCalled();
  });

  it("falls back to phone when the email attempt fails", async () => {
    mockAdminSignIn
      .mockResolvedValueOnce({ error: { message: "Invalid login credentials" } })
      .mockResolvedValueOnce({ error: null });
    const { verifyCurrentPasswordForUser } = await import("../verify-current-password");
    await expect(verifyCurrentPasswordForUser(callerClient, user, "secret")).resolves.toBe(true);
    expect(mockAdminSignIn).toHaveBeenLastCalledWith({ phone: "27123456789", password: "secret", options: undefined });
  });

  it("uses the anon client with the caller's captcha token when no service role is configured", async () => {
    mockGetSupabaseAdmin.mockImplementation(() => {
      throw new Error("Supabase admin client not configured (SUPABASE_SERVICE_ROLE_KEY)");
    });
    mockAnonSignIn.mockResolvedValue({ error: null });
    const { verifyCurrentPasswordForUser } = await import("../verify-current-password");
    await expect(verifyCurrentPasswordForUser(callerClient, user, "secret", " tok ")).resolves.toBe(true);
    expect(mockAnonSignIn).toHaveBeenCalledWith({
      email: "person@example.com",
      password: "secret",
      options: { captchaToken: "tok" },
    });
  });

  it("surfaces a captcha rejection as captchaRequired instead of a wrong-password result", async () => {
    mockAdminSignIn.mockResolvedValue({
      error: { message: "captcha protection: request disallowed (no captcha_token found)" },
    });
    const { verifyCurrentPasswordForUser } = await import("../verify-current-password");
    await expect(verifyCurrentPasswordForUser(callerClient, user, "secret")).rejects.toMatchObject({
      captchaRequired: true,
    });
  });
});
