import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/bookings/group-booking-package-pricing", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/bookings/group-booking-package-pricing")>();
  return {
    ...actual,
    validateAndPriceGroupPackage: vi.fn(async () => ({ ok: true, packageDiscount: 0 })),
  };
});

import { repairUnpaidProviderGroupChildTotals } from "../create-group-participant-booking";

function chain(result: unknown) {
  const c: Record<string, unknown> = {};
  c.select = vi.fn(() => c);
  c.eq = vi.fn(() => c);
  c.in = vi.fn(() => c);
  c.update = vi.fn(() => c);
  c.insert = vi.fn(async () => ({ error: null }));
  c.maybeSingle = vi.fn(async () => result);
  c.then = (resolve: (value: unknown) => void) => Promise.resolve(result).then(resolve);
  return c;
}

describe("repairUnpaidProviderGroupChildTotals", () => {
  it("removes a double-counted add-on from an unpaid provider child total", async () => {
    const updates: Record<string, unknown>[] = [];
    const admin = {
      from: vi.fn((table: string) => {
        if (table === "group_bookings") {
          return chain({
            data: {
              id: "group-1",
              provider_id: "provider-1",
              products: [],
              package_id: null,
              location_id: null,
              location_type: "at_salon",
              service_id: "service-1",
            },
            error: null,
          });
        }
        if (table === "booking_participants") {
          return chain({
            data: [{ id: "p1", booking_id: "booking-1", price: 350, service_id: "service-1", is_primary_contact: true }],
            error: null,
          });
        }
        if (table === "bookings") {
          const c = chain({
            data: [
              {
                id: "booking-1",
                booking_source: "provider",
                subtotal: 400,
                discount_amount: 0,
                tax_amount: 0,
                tax_rate: 0,
                tax_inclusive: true,
                travel_fee: 0,
                tip_amount: 0,
                service_fee_amount: 0,
                additional_charges_amount: 0,
                cancellation_fee: 0,
                total_amount: 400,
                total_paid: 0,
                payment_status: "pending",
                status: "confirmed",
                currency: "ZAR",
              },
            ],
            error: null,
          });
          c.update = vi.fn((payload: Record<string, unknown>) => {
            updates.push(payload);
            return c;
          });
          return c;
        }
        if (table === "booking_addons") {
          return chain({ data: [{ booking_id: "booking-1", price: 50 }], error: null });
        }
        if (table === "booking_products") {
          return chain({ data: [], error: null });
        }
        if (table === "booking_services") {
          const c = chain({ data: null, error: null });
          c.update = vi.fn(() => c);
          return c;
        }
        return chain({ data: [], error: null });
      }),
    };

    await repairUnpaidProviderGroupChildTotals(admin as never, "group-1");

    expect(updates[0]?.subtotal).toBe(350);
    expect(updates[0]?.total_amount).toBe(350);
  });

  it("still repairs when additional_charges_amount is missing from the schema", async () => {
    const updates: Record<string, unknown>[] = [];
    let bookingSelects = 0;
    const admin = {
      from: vi.fn((table: string) => {
        if (table === "group_bookings") {
          return chain({
            data: {
              id: "group-1",
              provider_id: "provider-1",
              products: [],
              package_id: null,
              location_id: null,
              location_type: "at_salon",
              service_id: "service-1",
            },
            error: null,
          });
        }
        if (table === "booking_participants") {
          return chain({
            data: [{ id: "p1", booking_id: "booking-1", price: 350, service_id: "service-1", is_primary_contact: true }],
            error: null,
          });
        }
        if (table === "bookings") {
          const bookingRow = {
            id: "booking-1",
            booking_source: "provider",
            subtotal: 400,
            discount_amount: 0,
            tax_amount: 0,
            tax_rate: 0,
            tax_inclusive: true,
            travel_fee: 0,
            tip_amount: 0,
            service_fee_amount: 0,
            cancellation_fee: 0,
            total_amount: 400,
            total_paid: 0,
            payment_status: "pending",
            status: "confirmed",
            currency: "ZAR",
          };
          const c = chain({ data: [bookingRow], error: null });
          c.select = vi.fn((columns: string) => {
            bookingSelects += 1;
            if (String(columns).includes("additional_charges_amount")) {
              return chain({
                data: null,
                error: { code: "42703", message: "column additional_charges_amount does not exist" },
              });
            }
            return chain({ data: [bookingRow], error: null });
          });
          c.update = vi.fn((payload: Record<string, unknown>) => {
            updates.push(payload);
            return c;
          });
          return c;
        }
        if (table === "booking_addons") {
          return chain({ data: [{ booking_id: "booking-1", price: 50 }], error: null });
        }
        if (table === "booking_products") {
          return chain({ data: [], error: null });
        }
        if (table === "booking_services") {
          const c = chain({ data: null, error: null });
          c.update = vi.fn(() => c);
          return c;
        }
        return chain({ data: [], error: null });
      }),
    };

    await repairUnpaidProviderGroupChildTotals(admin as never, "group-1");

    expect(bookingSelects).toBeGreaterThan(1);
    expect(updates[0]?.total_amount).toBe(350);
  });
});
