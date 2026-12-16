import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => ({
    from: () => ({
      insert: async () => ({ error: { code: "23505" } }),
    }),
  }),
}));

vi.mock("@/lib/notifications/onesignal", () => ({
  getNotificationTemplate: vi.fn(),
  sendTemplateNotification: vi.fn(async () => ({ success: true })),
}));

describe("sendSecurityAlert idempotency", () => {
  it("skips duplicate sends when eventId was already claimed", async () => {
    const { sendSecurityAlert } = await import("../security-notifications");
    const result = await sendSecurityAlert({
      key: "password_changed",
      userId: "user-1",
      eventId: "evt-dup",
    });
    expect(result.sent).toBe(false);
    expect(result.deduped).toBe(true);
  });
});