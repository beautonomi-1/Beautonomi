import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mockFeatureEnabled = vi.fn();
const mockFindStaff = vi.fn();
const mockClockIn = vi.fn();
const mockRateLimit = vi.fn();

vi.mock("@/lib/time-clock/feature-gate", () => ({
  isStaffTimeTrackingEnabledForProvider: (...args: unknown[]) => mockFeatureEnabled(...args),
}));

vi.mock("@/lib/time-clock/kiosk-rate-limit", () => ({
  assertKioskPinRateLimit: (...args: unknown[]) => mockRateLimit(...args),
}));

vi.mock("@/lib/time-clock/clock-in-service", () => ({
  findStaffByKioskPin: (...args: unknown[]) => mockFindStaff(...args),
  clockInStaffMember: (...args: unknown[]) => mockClockIn(...args),
  ClockInServiceError: class ClockInServiceError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  },
}));

vi.mock("@/lib/supabase/api-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/api-helpers")>();
  return {
    ...actual,
    requireRoleInApi: async () => ({ user: { id: "u1", role: "provider_staff" } }),
    getProviderIdForUser: async () => "prov-1",
  };
});

vi.mock("@/lib/supabase/server", () => ({ getSupabaseServer: vi.fn(async () => ({})) }));
vi.mock("@/lib/supabase/admin", () => ({ getSupabaseAdmin: () => ({}) }));

describe("POST /api/provider/time-clock — feature gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRateLimit.mockResolvedValue({ blocked: false });
  });

  it("returns 403 when staff_time_tracking is disabled", async () => {
    mockFeatureEnabled.mockResolvedValue(false);
    const { POST } = await import("../route");
    const res = await POST(
      new NextRequest("http://localhost/api/provider/time-clock", {
        method: "POST",
        body: JSON.stringify({ pin: "1234" }),
      }),
    );
    expect(res.status).toBe(403);
    expect(mockFindStaff).not.toHaveBeenCalled();
  });
});