import { describe, it, expect, vi, beforeEach } from "vitest";

const mockResolveSalon = vi.fn();

vi.mock("@/lib/bookings/resolve-default-salon-location", () => ({
  resolveDefaultSalonLocationId: (...args: unknown[]) => mockResolveSalon(...args),
}));

function mockSupabaseUserOk() {
  return {
    from: (table: string) => {
      if (table === "users") {
        return {
          select: () => ({
            eq: () => ({
              single: async () => ({ data: { id: "user-1" }, error: null }),
            }),
          }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    },
  };
}

describe("validateBooking salon fallback", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns SALON_NOT_OFFERED when no default salon exists", async () => {
    mockResolveSalon.mockResolvedValue(null);
    const { validateBooking } = await import("../validate-booking");
    const draft = {
      provider_id: "provider-1",
      location_type: "at_salon" as const,
      location_id: null,
      services: [{ offering_id: "off-1" }],
      start_at: "2026-12-20T09:00:00.000Z",
      end_at: "2026-12-20T10:00:00.000Z",
    };
    const result = await validateBooking(
      mockSupabaseUserOk() as never,
      {} as never,
      draft as never,
      { services: [{ offering_id: "off-1" }] } as never,
      "user-1",
    );
    expect(result).toBeInstanceOf(Response);
    const json = await (result as Response).json();
    expect(json.error?.code).toBe("SALON_NOT_OFFERED");
  });

});