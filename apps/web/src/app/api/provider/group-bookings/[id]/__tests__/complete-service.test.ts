import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/auth/calendar-scope", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/auth/calendar-scope")>();
  return {
    ...actual,
    assertCalendarScopeAllowsGroupBooking: vi.fn(async () => ({
      allowed: true,
      scope: "all" as const,
      staffId: null,
    })),
  };
});

vi.mock("@/lib/payments/open-terminal-payments", () => ({
  findOpenTerminalPayments: vi.fn(async () => []),
  cancelOpenTerminalPaymentsForEntity: vi.fn(async () => ({ cancelled: [], errors: [] })),
}));
vi.mock("@/lib/bookings/completion-guards", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/bookings/completion-guards")>()),
  evaluateGroupCompletion: vi.fn(async () => ({ allowed: true, blockers: [], balanceDue: 0 })),
}));

const GROUP_ID = "33333333-3333-4333-8333-333333333333";
const PROVIDER_ID = "44444444-4444-4444-8444-444444444444";

const mockGetSupabaseAdmin = vi.fn();
let productOrderRows: { status: string }[] = [];
const mockGetSupabaseServer = vi.fn();
const mockGetProviderIdForUser = vi.fn();
const mockRequirePermission = vi.fn();

const bookingsUpdateChain: {
  eq: ReturnType<typeof vi.fn>;
  in: ReturnType<typeof vi.fn>;
  select: ReturnType<typeof vi.fn>;
  then: (resolve: (v: { error: null }) => unknown) => unknown;
} = {
  eq: vi.fn(),
  in: vi.fn(),
  select: vi.fn(),
  then: (resolve) => resolve({ error: null }),
};

vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => mockGetSupabaseAdmin(),
}));

vi.mock("@/lib/supabase/server", () => ({
  getSupabaseServer: (...args: unknown[]) => mockGetSupabaseServer(...args),
}));

vi.mock("@/lib/supabase/api-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/api-helpers")>();
  return {
    ...actual,
    getProviderIdForUser: (...args: unknown[]) => mockGetProviderIdForUser(...args),
  };
});

vi.mock("@/lib/auth/requirePermission", () => ({
  requirePermission: (...args: unknown[]) => mockRequirePermission(...args),
  requireAnyPermission: (...args: unknown[]) => mockRequirePermission(...args),
}));

describe("POST /api/provider/group-bookings/[id]?action=complete_service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    productOrderRows = [];
    mockRequirePermission.mockResolvedValue({
      authorized: true,
      user: { id: "user-1", role: "provider_owner" },
    });
    mockGetProviderIdForUser.mockResolvedValue(PROVIDER_ID);
    mockGetSupabaseServer.mockResolvedValue({});

    bookingsUpdateChain.eq.mockReturnValue(bookingsUpdateChain);
    bookingsUpdateChain.in.mockReturnValue(bookingsUpdateChain);
    bookingsUpdateChain.select.mockImplementation(() => ({
      then: (resolve: (value: { data: { id: string }[]; error: null }) => unknown) =>
        resolve({ data: [{ id: "child-paid" }], error: null }),
    }));

    const groupUpdateSingle = vi.fn().mockResolvedValue({
      data: { id: GROUP_ID, status: "completed" },
      error: null,
    });

    mockGetSupabaseAdmin.mockReturnValue({
      from: vi.fn().mockImplementation((table: string) => {
        if (table === "group_bookings") {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  maybeSingle: vi.fn().mockResolvedValue({
                    data: { id: GROUP_ID, status: "started", total_price: 100 },
                    error: null,
                  }),
                }),
              }),
            }),
            update: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  select: vi.fn().mockReturnValue({
                    single: groupUpdateSingle,
                  }),
                }),
              }),
            }),
          };
        }
        if (table === "bookings") {
          const childRows = {
            data: [
              { id: "child-paid", status: "in_progress", payment_status: "paid" },
              { id: "child-refunded", status: "in_progress", payment_status: "refunded" },
              { id: "child-cancelled", status: "cancelled", payment_status: "pending" },
            ],
            error: null,
          };
          const selectChain: Record<string, unknown> = {};
          selectChain.eq = vi.fn().mockReturnValue(selectChain);
          selectChain.then = (resolve: (v: typeof childRows) => unknown) => resolve(childRows);
          return {
            select: vi.fn().mockReturnValue(selectChain),
            update: vi.fn().mockReturnValue(bookingsUpdateChain),
          };
        }
        if (table === "booking_services" || table === "booking_resources") {
          const occupancyChain: Record<string, unknown> = {};
          occupancyChain.select = vi.fn().mockReturnValue(occupancyChain);
          occupancyChain.eq = vi.fn().mockResolvedValue({ data: [], error: null });
          occupancyChain.update = vi.fn().mockReturnValue(occupancyChain);
          return occupancyChain;
        }
        if (table === "booking_products") {
          const productChain: Record<string, unknown> = {};
          productChain.select = vi.fn().mockReturnValue(productChain);
          productChain.eq = vi.fn().mockReturnValue(productChain);
          productChain.is = vi.fn().mockResolvedValue({ data: [], error: null });
          return productChain;
        }
        if (table === "product_orders") {
          const orderChain: Record<string, unknown> = {};
          orderChain.select = vi.fn().mockReturnValue(orderChain);
          orderChain.eq = vi.fn().mockReturnValue(orderChain);
          orderChain.in = vi.fn().mockImplementation(() =>
            Promise.resolve({ data: productOrderRows, error: null }),
          );
          return orderChain;
        }
        throw new Error(`unexpected ${table}`);
      }),
    });
  });

  it("completes child bookings in widened status set and marks group completed", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      new NextRequest(
        `http://localhost/api/provider/group-bookings/${GROUP_ID}?action=complete_service`,
        { method: "POST", body: "{}" }
      ),
      { params: Promise.resolve({ id: GROUP_ID }) }
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.group_booking.status).toBe("completed");
    expect(body.data.products_still_open).toBeUndefined();
    expect(bookingsUpdateChain.in).toHaveBeenCalledWith("id", ["child-paid"]);
    expect(bookingsUpdateChain.in).toHaveBeenCalledWith("status", [
      "in_progress",
      "confirmed",
      "waiting",
      "checked_in",
    ]);
  });

  it("reports open product orders without blocking completion", async () => {
    productOrderRows = [{ status: "confirmed" }, { status: "delivered" }];
    const { POST } = await import("../route");
    const res = await POST(
      new NextRequest(
        `http://localhost/api/provider/group-bookings/${GROUP_ID}?action=complete_service`,
        { method: "POST", body: "{}" }
      ),
      { params: Promise.resolve({ id: GROUP_ID }) }
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.group_booking.status).toBe("completed");
    expect(body.data.products_still_open).toBe(1);
  });
});
