import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const GROUP_ID = "33333333-3333-4333-8333-333333333333";
const USER_ID = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const BOOKING_ID = "11111111-1111-4111-8111-111111111111";

const mockRequireAuthInApi = vi.fn();
const mockGetSupabaseServer = vi.fn();
const mockGetSupabaseAdmin = vi.fn();
const mockGetGroupBooking = vi.fn();
const mockIsPrimaryContact = vi.fn();
const mockRescheduleGroupBooking = vi.fn();
const mockEvaluateProviderSlotAgainstGrid = vi.fn();
const mockSendRescheduleNotification = vi.fn();
const mockEvaluateCustomerRescheduleWithLivePolicy = vi.fn();

vi.mock("@/lib/supabase/api-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/api-helpers")>();
  return {
    ...actual,
    requireAuthInApi: (...args: unknown[]) => mockRequireAuthInApi(...args),
  };
});

vi.mock("@/lib/supabase/server", () => ({
  getSupabaseServer: (...args: unknown[]) => mockGetSupabaseServer(...args),
}));

vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => mockGetSupabaseAdmin(),
}));

vi.mock("@/lib/bookings/group-booking", () => ({
  getGroupBooking: (...args: unknown[]) => mockGetGroupBooking(...args),
  isPrimaryContact: (...args: unknown[]) => mockIsPrimaryContact(...args),
  rescheduleGroupBooking: (...args: unknown[]) => mockRescheduleGroupBooking(...args),
}));

vi.mock("@/lib/provider-booking/compute-provider-slot-grid", () => ({
  evaluateProviderSlotAgainstGrid: (...args: unknown[]) =>
    mockEvaluateProviderSlotAgainstGrid(...args),
}));

vi.mock("@/lib/bookings/notifications", () => ({
  sendRescheduleNotification: (...args: unknown[]) => mockSendRescheduleNotification(...args),
}));

vi.mock("@/lib/bookings/reschedule-core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/bookings/reschedule-core")>();
  return {
    ...actual,
    evaluateCustomerRescheduleWithLivePolicy: (...args: unknown[]) =>
      mockEvaluateCustomerRescheduleWithLivePolicy(...args),
    messageForCustomerRescheduleBlock: () => "blocked",
  };
});

describe("POST /api/me/group-bookings/[id]/reschedule", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRequireAuthInApi.mockResolvedValue({ user: { id: USER_ID } });
    mockGetSupabaseAdmin.mockReturnValue({
      from: vi.fn().mockReturnValue({
        insert: vi.fn().mockResolvedValue({ error: null }),
        select: vi.fn().mockReturnValue({
          eq: vi.fn(() => {
            const result = Promise.resolve({ data: [], error: null });
            return Object.assign(result, {
              maybeSingle: vi.fn(async () => ({ data: null, error: null })),
            });
          }),
        }),
      }),
    });
    mockGetSupabaseServer.mockReturnValue({
      from: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockResolvedValue({ data: [], error: null }),
        }),
      }),
    });
    mockRescheduleGroupBooking.mockResolvedValue(undefined);
    mockSendRescheduleNotification.mockResolvedValue(undefined);
    mockEvaluateProviderSlotAgainstGrid.mockResolvedValue({ ok: true, conflicts: [] });
    mockEvaluateCustomerRescheduleWithLivePolicy.mockResolvedValue({ allowed: true });
  });

  it("returns 403 when caller is not the primary contact", async () => {
    mockGetGroupBooking.mockResolvedValue({
      id: GROUP_ID,
      scheduled_at: "2026-06-01T10:00:00.000Z",
      provider_id: "prov-1",
      bookings: [],
    });
    mockIsPrimaryContact.mockResolvedValue(false);

    const { POST } = await import("../route");
    const res = await POST(
      new NextRequest(`http://localhost/api/me/group-bookings/${GROUP_ID}/reschedule`, {
        method: "POST",
        body: JSON.stringify({ new_datetime: "2026-06-02T10:00:00.000Z" }),
      }),
      { params: Promise.resolve({ id: GROUP_ID }) }
    );

    expect(res.status).toBe(403);
    expect(mockRescheduleGroupBooking).not.toHaveBeenCalled();
  });

  it("reschedules group, writes booking_events, and notifies when primary contact", async () => {
    mockGetGroupBooking.mockResolvedValue({
      id: GROUP_ID,
      scheduled_at: "2026-06-01T10:00:00.000Z",
      provider_id: "prov-1",
      status: "confirmed",
      bookings: [
        {
          id: BOOKING_ID,
          provider_id: "prov-1",
          status: "confirmed",
          created_at: "2026-01-01T10:00:00.000Z",
          scheduled_at: "2026-06-01T10:00:00.000Z",
          location_type: "at_salon",
          location_id: "loc-1",
        },
      ],
    });
    mockIsPrimaryContact.mockResolvedValue(true);

    const { POST } = await import("../route");
    const res = await POST(
      new NextRequest(`http://localhost/api/me/group-bookings/${GROUP_ID}/reschedule`, {
        method: "POST",
        body: JSON.stringify({ new_datetime: "2026-06-02T10:00:00.000Z" }),
      }),
      { params: Promise.resolve({ id: GROUP_ID }) }
    );

    expect(res.status).toBe(200);
    expect(mockEvaluateProviderSlotAgainstGrid).toHaveBeenCalled();
    expect(mockRescheduleGroupBooking).toHaveBeenCalledWith(
      mockGetSupabaseAdmin(),
      GROUP_ID,
      expect.any(Date)
    );
    expect(mockSendRescheduleNotification).toHaveBeenCalledWith(
      BOOKING_ID,
      expect.any(Date),
      expect.any(Date)
    );
  });

  it("returns 403 when a child booking fails customer reschedule gate", async () => {
    mockGetGroupBooking.mockResolvedValue({
      id: GROUP_ID,
      scheduled_at: "2026-06-01T10:00:00.000Z",
      provider_id: "prov-1",
      status: "confirmed",
      bookings: [
        {
          id: BOOKING_ID,
          provider_id: "prov-1",
          status: "checked_in",
          created_at: "2026-01-01T10:00:00.000Z",
          scheduled_at: "2026-06-01T10:00:00.000Z",
          location_type: "at_salon",
        },
      ],
    });
    mockIsPrimaryContact.mockResolvedValue(true);
    mockEvaluateCustomerRescheduleWithLivePolicy.mockResolvedValue({
      allowed: false,
      code: "CUSTOMER_RESCHEDULE_STATUS",
    });

    const { POST } = await import("../route");
    const res = await POST(
      new NextRequest(`http://localhost/api/me/group-bookings/${GROUP_ID}/reschedule`, {
        method: "POST",
        body: JSON.stringify({ new_datetime: "2026-06-02T10:00:00.000Z" }),
      }),
      { params: Promise.resolve({ id: GROUP_ID }) },
    );

    expect(res.status).toBe(403);
    expect(mockRescheduleGroupBooking).not.toHaveBeenCalled();
    expect(mockSendRescheduleNotification).not.toHaveBeenCalled();
  });

  it("rejects a new time inside the provider notice window", async () => {
    mockGetGroupBooking.mockResolvedValue({
      id: GROUP_ID,
      scheduled_at: "2026-06-01T10:00:00.000Z",
      provider_id: "prov-1",
      status: "confirmed",
      bookings: [
        {
          id: BOOKING_ID,
          provider_id: "prov-1",
          status: "confirmed",
          created_at: "2026-01-01T10:00:00.000Z",
          scheduled_at: "2026-06-01T10:00:00.000Z",
          location_type: "at_salon",
          location_id: "loc-1",
        },
      ],
    });
    mockIsPrimaryContact.mockResolvedValue(true);
    mockGetSupabaseAdmin.mockReturnValue({
      from: vi.fn((table: string) => {
        if (table === "provider_online_booking_settings") {
          return {
            select: vi.fn(() => ({
              eq: vi.fn(() => ({
                maybeSingle: vi.fn(async () => ({
                  data: { min_notice_minutes: 24 * 60, max_advance_days: 30 },
                  error: null,
                })),
              })),
            })),
          };
        }
        return {
          insert: vi.fn().mockResolvedValue({ error: null }),
          select: vi.fn().mockReturnValue({
            eq: vi.fn(() => {
              const result = Promise.resolve({ data: [], error: null });
              return Object.assign(result, {
                maybeSingle: vi.fn(async () => ({ data: null, error: null })),
              });
            }),
          }),
        };
      }),
    });

    const soon = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const { POST } = await import("../route");
    const res = await POST(
      new NextRequest(`http://localhost/api/me/group-bookings/${GROUP_ID}/reschedule`, {
        method: "POST",
        body: JSON.stringify({ new_datetime: soon }),
      }),
      { params: Promise.resolve({ id: GROUP_ID }) },
    );

    expect(res.status).toBe(409);
    expect(mockRescheduleGroupBooking).not.toHaveBeenCalled();
  });
});
