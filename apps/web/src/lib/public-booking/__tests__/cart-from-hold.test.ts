import { describe, expect, it } from "vitest";
import type { UnpaidCheckoutResume } from "@beautonomi/utils";
import { cartFromHold, cartFromReleasedBooking } from "../cart-from-hold";

describe("cartFromHold", () => {
  it("restores services, add-ons and variant products", () => {
    const cart = cartFromHold({
      booking_services_snapshot: [
        {
          offering_id: "s1",
          service_name: "Braids",
          duration_minutes: 90,
          price: 450,
          currency: "ZAR",
          staff_id: "st1",
        },
      ],
      cart_extras: {
        addons: [{ id: "a1", title: "Wash", price: 80, duration_minutes: 15 }],
        products: [
          {
            product_id: "p1",
            product_variant_id: "v1",
            name: "Oil",
            unit_price: 120,
            quantity: 2,
            currency: "ZAR",
          },
        ],
      },
    });
    expect(cart.selectedServices[0]).toMatchObject({ id: "s1", title: "Braids", price: 450, staffId: "st1" });
    expect(cart.selectedAddons[0]?.id).toBe("a1");
    expect(cart.selectedProducts[0]).toMatchObject({ id: "p1:v1", quantity: 2 });
  });

  it("restores a line held without a staff member as any staff", () => {
    const cart = cartFromHold({ booking_services_snapshot: [{ offering_id: "s1", staff_id: null }] });
    expect(cart.selectedServices[0]?.staffId).toBe("any");
  });
});

describe("cartFromReleasedBooking", () => {
  it("restores add-ons, products, tip and guests from the unpaid booking", () => {
    const cart = cartFromReleasedBooking(
      { booking_services_snapshot: [{ offering_id: "s1", price: 450, staff_id: "st1" }] },
      {
        booking_id: "b1",
        booking_number: "B-1",
        currency: "ZAR",
        services: [],
        addons: [{ id: "a1", title: "Wash", quantity: 1, price: 80, duration_minutes: 15 }],
        products: [
          { product_id: "p1", product_variant_id: null, name: "Oil", quantity: 2, unit_price: 120, total_price: 240 },
        ],
        group: {
          payment_mode: "split",
          participants: [
            { name: "Me", is_primary: true, service_id: "s1" },
            { name: "Lebo", is_primary: false, service_id: "s1", email: "lebo@example.com" },
          ],
        },
        totals: { tip: 30 },
      } as unknown as UnpaidCheckoutResume,
    );
    expect(cart.selectedServices?.[0]).toMatchObject({ id: "s1", staffId: "st1" });
    expect(cart.selectedAddons?.[0]).toMatchObject({ id: "a1", duration: 15 });
    expect(cart.selectedProducts?.[0]).toMatchObject({ id: "p1", quantity: 2, currency: "ZAR" });
    expect(cart.tipAmount).toBe(30);
    expect(cart.groupPaymentMode).toBe("split");
    expect(cart.groupParticipants).toEqual([
      expect.objectContaining({ name: "Lebo", email: "lebo@example.com", serviceIds: ["s1"] }),
    ]);
  });
});