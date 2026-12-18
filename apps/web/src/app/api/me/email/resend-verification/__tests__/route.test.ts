import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const mockRequireRoleInApi = vi.fn();
const mockGetSupabaseServer = vi.fn();
const mockAdminResend = vi.fn();

vi.mock("@/lib/supabase/server", () => ({
  getSupabaseServer: (...args: unknown[]) => mockGetSupabaseServer(...args),
}));

vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => ({ auth: { resend: (...args: unknown[]) => mockAdminResend(...args) } }),
}));

vi.mock("@/lib/supabase/api-helpers", () => ({
  requireRoleInApi: (...args: unknown[]) => mockRequireRoleInApi(...args),
  successResponse: (data: unknown) => NextResponse.json({ data }),
  errorResponse: (message: string, code: string, status = 400) =>
    NextResponse.json({ error: { message, code } }, { status }),
  handleApiError: (error: unknown) =>
    NextResponse.json({ error: error instanceof Error ? error.message : "Failed" }, { status: 500 }),
}));

function request(body?: Record<string, unknown>) {
  return new NextRequest("https://app.example.com/api/me/email/resend-verification", {
    method: "POST",
    body: JSON.stringify(body ?? {}),
    headers: { "content-type": "application/json" },
  });
}

function signedInAs(user: Record<string, unknown> | null) {
  mockGetSupabaseServer.mockResolvedValue({
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user }, error: null }) },
  });
}

describe("POST /api/me/email/resend-verification", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRequireRoleInApi.mockResolvedValue({ user: { id: "user_1" } });
    mockAdminResend.mockResolvedValue({ error: null });
  });

  it("resends the signup email through the service-role client so Auth captcha does not apply", async () => {
    signedInAs({ id: "user_1", email: "Person@Example.com", email_confirmed_at: null });
    const { POST } = await import("../route");
    const res = await POST(request({ redirect_to: "beautonomi-provider://auth/callback" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { sent: true } });
    expect(mockAdminResend).toHaveBeenCalledWith({
      type: "signup",
      email: "person@example.com",
      options: { emailRedirectTo: "beautonomi-provider://auth/callback" },
    });
  });

  it("does not send when the address is already confirmed", async () => {
    signedInAs({ id: "user_1", email: "person@example.com", email_confirmed_at: "2026-01-01T00:00:00Z" });
    const { POST } = await import("../route");
    const res = await POST(request());
    expect(await res.json()).toEqual({ data: { sent: false, already_verified: true } });
    expect(mockAdminResend).not.toHaveBeenCalled();
  });

  it("rejects placeholder phone emails", async () => {
    signedInAs({ id: "user_1", email: "27123456789@phone.local", email_confirmed_at: null });
    const { POST } = await import("../route");
    const res = await POST(request());
    expect(res.status).toBe(400);
    expect(mockAdminResend).not.toHaveBeenCalled();
  });

  it("passes Supabase's resend cooldown through as 429", async () => {
    signedInAs({ id: "user_1", email: "person@example.com", email_confirmed_at: null });
    mockAdminResend.mockResolvedValue({
      error: { message: "For security purposes, you can only request this after 42 seconds.", status: 429 },
    });
    const { POST } = await import("../route");
    const res = await POST(request());
    expect(res.status).toBe(429);
  });
});
