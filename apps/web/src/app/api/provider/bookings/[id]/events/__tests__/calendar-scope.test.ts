import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";
import { createMockNextRequest } from "@/__tests__/helpers/mock-supabase";
import { GET } from "../route";

vi.mock("@/lib/auth/calendar-scope", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/calendar-scope")>();
  return {
    ...actual,
    assertCalendarScopeAllowsBooking: vi.fn(),
  };
});

vi.mock("@/lib/supabase/api-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/api-helpers")>();
  return {
    ...actual,
    requireRoleInApi: vi.fn(async () => ({ user: { id: "user-1", role: "provider_staff" } })),
    getProviderIdForUser: vi.fn(async () => "provider-1"),
  };
});

vi.mock("@/lib/supabase/server", () => ({
  getSupabaseServer: vi.fn(async () => ({ from: vi.fn() })),
}));

describe("GET /api/provider/bookings/[id]/events calendar scope", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns the calendar-scope response before reading events", async () => {
    const { assertCalendarScopeAllowsBooking } = await import("@/lib/auth/calendar-scope");
    vi.mocked(assertCalendarScopeAllowsBooking).mockResolvedValue({
      allowed: false,
      scope: "own",
      staffId: "staff-1",
      response: NextResponse.json(
        { code: "CALENDAR_SCOPE_FORBIDDEN" },
        { status: 403 },
      ),
    });

    const response = await GET(
      createMockNextRequest({ url: "http://localhost/api/provider/bookings/booking-1/events" }) as never,
      { params: Promise.resolve({ id: "booking-1" }) },
    );

    expect(response.status).toBe(403);
    const body = await response.json();
    expect(body.code).toBe("CALENDAR_SCOPE_FORBIDDEN");
    expect(assertCalendarScopeAllowsBooking).toHaveBeenCalledWith(
      expect.anything(),
      "user-1",
      "provider-1",
      "booking-1",
      expect.anything(),
    );
  });
});
