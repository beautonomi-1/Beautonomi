import AsyncStorage from "@react-native-async-storage/async-storage";
import type { UnpaidCheckoutResume } from "@beautonomi/utils";
import {
  clearCheckoutExtras,
  loadCheckoutExtras,
  saveCheckoutExtras,
} from "@/lib/checkout-extras-storage";
import { releasedBookingParams } from "@/lib/released-booking-params";

describe("checkout extras storage", () => {
  beforeEach(() => AsyncStorage.clear());

  const extras = (id: string) => ({ addonIds: [id], productLines: [] });

  it("returns extras only for the hold they were saved with", async () => {
    await saveCheckoutExtras("hold-1", extras("a1"));
    expect(await loadCheckoutExtras("hold-1")).toEqual(extras("a1"));
    expect(await loadCheckoutExtras("hold-2")).toBeNull();
  });

  it("drops older holds and the old unscoped keys, and nothing else", async () => {
    await AsyncStorage.setItem("beautonomi_booking_gift_card_code", "OLD");
    await AsyncStorage.setItem("unrelated", "keep");
    await saveCheckoutExtras("hold-1", extras("a1"));
    await saveCheckoutExtras("hold-2", extras("a2"));
    expect(await loadCheckoutExtras("hold-1")).toBeNull();
    expect(await AsyncStorage.getItem("beautonomi_booking_gift_card_code")).toBeNull();
    expect(await AsyncStorage.getItem("unrelated")).toBe("keep");
    await clearCheckoutExtras("hold-2");
    expect(await loadCheckoutExtras("hold-2")).toBeNull();
  });

  it("treats a corrupt entry as nothing saved", async () => {
    await AsyncStorage.setItem("beautonomi_checkout_extras:hold-1", "{oops");
    expect(await loadCheckoutExtras("hold-1")).toBeNull();
  });
});

describe("releasedBookingParams", () => {
  const hold = {
    booking_services_snapshot: [{ offering_id: "s1" }, { id: "s2" }],
    staff_id: "st1",
    location_id: "loc1",
    location_type: "at_salon",
  };
  const resume = {
    addons: [{ id: "a1" }, { id: "a2" }],
    products: [
      { product_id: "p1", product_variant_id: null, quantity: 3 },
      { product_id: "p2", product_variant_id: "v1", quantity: 1 },
    ],
  } as unknown as UnpaidCheckoutResume;
  const products = (params: Record<string, string>) =>
    params.products ? JSON.parse(decodeURIComponent(params.products)) : [];

  it("rebuilds the cart without the dead hold", () => {
    const params = releasedBookingParams({ slug: "salon", hold, resume, rescheduleBookingId: "old-1" });
    expect(params).toMatchObject({
      slug: "salon",
      step: "date",
      service_ids: "s1,s2",
      staff_id: "st1",
      location_id: "loc1",
      addons: "a1,a2",
      reschedule_booking_id: "old-1",
    });
    expect(params).not.toHaveProperty("hold_id");
    expect(products(params)).toHaveLength(2);
  });

  it("leaves out products the package adds by itself", () => {
    const params = releasedBookingParams({
      slug: "salon",
      hold,
      resume,
      packageId: "pkg",
      packageItems: [
        { type: "product", id: "p1", quantity: 2 },
        { type: "product", id: "p2", product_variant_id: "v1" },
      ],
    });
    expect(params.package).toBe("pkg");
    expect(products(params)).toEqual([{ product_id: "p1", product_variant_id: null, quantity: 1 }]);
  });

  it("does not send a salon location for a house call", () => {
    const params = releasedBookingParams({
      slug: "salon",
      hold: { ...hold, location_type: "at_home" },
      resume: null,
    });
    expect(params.location_type).toBe("at_home");
    expect(params).not.toHaveProperty("location_id");
  });
});
