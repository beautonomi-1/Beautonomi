import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { POST } from "../route";
import { checkAccountSignInGate } from "@/lib/rate-limit/sign-in-account";

const mockCheckSignInPasswordRateLimit = vi.fn();
const mockNoteSignInPasswordFailure = vi.fn();
const mockGetSupabaseServer = vi.fn();
const mockNoteAuthAttempt = vi.fn();
const mockSignInWithPassword = vi.fn();
const mockAuthCaptchaConfigured = vi.fn(() => false);
const mockVerifyAuthCaptcha = vi.fn();

vi.mock("@/lib/rate-limit/sign-in-password", () => ({
  checkSignInPasswordRateLimit: (...args: unknown[]) => mockCheckSignInPasswordRateLimit(...args),
  noteSignInPasswordFailure: (...args: unknown[]) => mockNoteSignInPasswordFailure(...args),
  getClientIp: () => "127.0.0.1",
}));

vi.mock("@/lib/supabase/server", () => ({
  getSupabaseServer: (...args: unknown[]) => mockGetSupabaseServer(...args),
}));

vi.mock("@/lib/auth/auth-risk", () => ({
  noteAuthAttemptAndShouldChallenge: (...args: unknown[]) => mockNoteAuthAttempt(...args),
  authCaptchaConfigured: () => mockAuthCaptchaConfigured(),
}));

vi.mock("@/lib/auth/verify-auth-captcha", () => ({
  verifyAuthCaptcha: (...args: unknown[]) => mockVerifyAuthCaptcha(...args),
}));

vi.mock("@/lib/rate-limit/sign-in-account", () => ({
  checkAccountSignInGate: vi.fn().mockResolvedValue({
    requireCaptcha: false,
    locked: false,
    signal: { allowed: true, remaining: 5 },
  }),
  noteAccountSignInFailure: vi.fn().mockResolvedValue({ allowed: true, remaining: 4 }),
}));

vi.mock("@/lib/seo/admin-host", () => ({
  isAdminHostRequest: vi.fn().mockResolvedValue(false),
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    set: vi.fn(),
  }),
}));

describe("POST /api/auth/sign-in", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockNoteAuthAttempt.mockResolvedValue({ requireCaptcha: false });
    mockNoteSignInPasswordFailure.mockResolvedValue({ allowed: true, remaining: 9 });
    mockCheckSignInPasswordRateLimit.mockResolvedValue({ allowed: true, remaining: 5 });
    mockSignInWithPassword.mockResolvedValue({
      data: { user: { id: "u1", identities: [] }, session: null },
      error: null,
    });
    mockGetSupabaseServer.mockResolvedValue({
      auth: { signInWithPassword: mockSignInWithPassword },
    });
    mockAuthCaptchaConfigured.mockReturnValue(false);
    mockVerifyAuthCaptcha.mockResolvedValue({ ok: true });
    delete process.env.AUTH_CAPTCHA_VERIFY_LOCALLY;
  });

  afterEach(() => {
    delete process.env.AUTH_CAPTCHA_VERIFY_LOCALLY;
  });

  it("returns 429 with Retry-After when password rate limit exceeded", async () => {
    mockCheckSignInPasswordRateLimit.mockResolvedValue({
      allowed: false,
      remaining: 0,
      retryAfterSeconds: 120,
    });

    const req = new Request("http://localhost/api/auth/sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "a@b.com", password: "secret" }),
    });

    const res = await POST(req as import("next/server").NextRequest);
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("120");
  });

  it("forwards captcha_token to Supabase", async () => {
    const req = new Request("http://localhost/api/auth/sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "a@b.com",
        password: "secret",
        captcha_token: "turnstile-token",
      }),
    });
    const res = await POST(req as import("next/server").NextRequest);
    expect(res.status).toBe(200);
    expect(mockSignInWithPassword).toHaveBeenCalledWith({
      email: "a@b.com",
      password: "secret",
      options: { captchaToken: "turnstile-token" },
    });
  });

  it("asks for a security check when Supabase rejects a missing captcha token", async () => {
    mockSignInWithPassword.mockResolvedValue({
      data: { user: null, session: null },
      error: { message: "captcha protection: request disallowed (no captcha_token found)" },
    });
    const req = new Request("http://localhost/api/auth/sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "a@b.com", password: "secret" }),
    });
    const res = await POST(req as import("next/server").NextRequest);
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({
      error: "Complete the security check and try again.",
      captcha_required: true,
    });
  });

  it("still locks an account when captcha is not configured", async () => {
    vi.mocked(checkAccountSignInGate).mockResolvedValueOnce({
      requireCaptcha: true,
      locked: true,
      signal: { allowed: false, remaining: 0, retryAfterSeconds: 90 },
    });
    const req = new Request("http://localhost/api/auth/sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "a@b.com", password: "secret" }),
    });
    const res = await POST(req as import("next/server").NextRequest);
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("90");
    expect(mockSignInWithPassword).not.toHaveBeenCalled();
  });

  it("requires a captcha token before calling Supabase when the app risk gate is open", async () => {
    mockAuthCaptchaConfigured.mockReturnValue(true);
    mockNoteAuthAttempt.mockResolvedValue({ requireCaptcha: true });
    const req = new Request("http://localhost/api/auth/sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "a@b.com", password: "secret" }),
    });
    const res = await POST(req as import("next/server").NextRequest);
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ captcha_required: true });
    expect(mockSignInWithPassword).not.toHaveBeenCalled();
    expect(mockVerifyAuthCaptcha).not.toHaveBeenCalled();
  });

  it("forwards a risk-gate token to Supabase without consuming it locally", async () => {
    mockAuthCaptchaConfigured.mockReturnValue(true);
    mockNoteAuthAttempt.mockResolvedValue({ requireCaptcha: true });
    const req = new Request("http://localhost/api/auth/sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "a@b.com",
        password: "secret",
        captcha_token: "  turnstile-token  ",
      }),
    });
    const res = await POST(req as import("next/server").NextRequest);
    expect(res.status).toBe(200);
    expect(mockVerifyAuthCaptcha).not.toHaveBeenCalled();
    expect(mockSignInWithPassword).toHaveBeenCalledWith({
      email: "a@b.com",
      password: "secret",
      options: { captchaToken: "turnstile-token" },
    });
  });

  it("keeps local Turnstile verification when AUTH_CAPTCHA_VERIFY_LOCALLY=1", async () => {
    process.env.AUTH_CAPTCHA_VERIFY_LOCALLY = "1";
    mockAuthCaptchaConfigured.mockReturnValue(true);
    mockNoteAuthAttempt.mockResolvedValue({ requireCaptcha: true });
    const req = new Request("http://localhost/api/auth/sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        email: "a@b.com",
        password: "secret",
        captcha_token: "turnstile-token",
      }),
    });
    const res = await POST(req as import("next/server").NextRequest);
    expect(res.status).toBe(200);
    expect(mockVerifyAuthCaptcha).toHaveBeenCalledTimes(1);
    expect(mockSignInWithPassword).toHaveBeenCalledWith({
      email: "a@b.com",
      password: "secret",
    });
  });

  it("still returns the invalid-credentials message", async () => {
    mockSignInWithPassword.mockResolvedValue({
      data: { user: null, session: null },
      error: { message: "Invalid login credentials" },
    });
    const req = new Request("http://localhost/api/auth/sign-in", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "a@b.com", password: "secret" }),
    });
    const res = await POST(req as import("next/server").NextRequest);
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({
      error: "Invalid login credentials. Please check your email and password.",
    });
  });
});
