import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/tax/resolve-provider-vat", () => ({
  resolveProviderVat: vi.fn(async () => ({
    registered: false,
    ratePercent: 0,
    inclusive: true,
    vatNumber: null,
    source: "none",
  })),
}));

vi.mock("@/lib/resources/assignment", () => ({
  getRequiredResourcesForOffering: vi.fn(async () => []),
  checkResourceAvailability: vi.fn(async () => ({ available: true })),
  assignResourcesToBooking: vi.fn(async () => undefined),
}));

import { createGroupParticipantChildBooking } from "../create-group-participant-booking";

function buildAdmin() {
  const inserted: Record<string, unknown>[] = [];
  const serviceLines: Record<string, unknown>[] = [];
  const chain = (result: unknown) => {
    const c: Record<string, unknown> = {};
    c.select = vi.fn(() => c);
    c.eq = vi.fn(() => c);
    c.maybeSingle = vi.fn(async () => result);
    c.single = vi.fn(async () => result);
    c.insert = vi.fn((payload: unknown) => {
      if (Array.isArray(payload)) return Promise.resolve({ error: null });
      return c;
    });
    return c;
  };

  return {
    inserted,
    serviceLines,
    from: vi.fn((table: string) => {
      if (table === "providers") {
        return chain({ data: { tenant_id: "tenant-1" }, error: null });
      }
      if (table === "bookings") {
        const c = chain({ data: { id: "booking-1" }, error: null });
        c.insert = vi.fn((payload: Record<string, unknown>) => {
          inserted.push(payload);
          return c;
        });
        return c;
      }
      if (table === "booking_services") {
        return {
          insert: vi.fn(async (payload: Record<string, unknown>) => {
            serviceLines.push(payload);
            return { error: null };
          }),
        };
      }
      return {
        insert: vi.fn(async () => ({ error: null })),
        delete: vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) })),
      };
    }),
  };
}

describe("createGroupParticipantChildBooking", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("charges add-ons once and includes products and the package discount", async () => {
    const admin = buildAdmin();
    const result = await createGroupParticipantChildBooking(
      admin as never,
      {
        providerId: "provider-1",
        groupBookingId: "group-1",
        groupRef: "GB-1",
        scheduledAt: "2026-12-28T09:00:00.000Z",
        staffId: null,
        locationId: null,
        locationType: "at_salon",
        currency: "ZAR",
      },
      {
        customerId: "customer-1",
        serviceId: "service-1",
        price: 350,
        durationMinutes: 60,
        addons: [{ addon_id: "addon-1", price: 50 }],
        products: [{ product_id: "product-1", quantity: 1, unit_price: 80, total_price: 80 }],
        discountAmount: 30,
      },
    );

    expect(result).toEqual({ bookingId: "booking-1" });
    expect(admin.inserted[0]?.subtotal).toBe(430);
    expect(admin.inserted[0]?.discount_amount).toBe(30);
    expect(admin.inserted[0]?.total_amount).toBe(400);
    expect(admin.serviceLines[0]?.price).toBe(300);
  });
});
