import type { UnpaidCheckoutResume } from "@beautonomi/utils";

type ReleasedHold = {
  booking_services_snapshot: { offering_id?: string; id?: string }[];
  staff_id?: string | null;
  location_id?: string | null;
  location_type?: string;
};

type PackageItem = { type?: string; id?: string; quantity?: number; product_variant_id?: string | null };

/**
 * `/book` params that rebuild the cart after an unpaid booking is cancelled.
 * There is no `hold_id`: the hold went with the booking.
 */
export function releasedBookingParams(args: {
  slug: string;
  hold: ReleasedHold;
  resume: UnpaidCheckoutResume | null;
  packageId?: string | null;
  packageItems?: PackageItem[];
  rescheduleBookingId?: string;
}): Record<string, string> {
  const { slug, hold, resume, packageId, packageItems = [], rescheduleBookingId } = args;
  const serviceIds = hold.booking_services_snapshot
    .map((s) => s.offering_id || s.id)
    .filter((id): id is string => Boolean(id));
  const addonIds = (resume?.addons ?? []).map((a) => a.id);

  // `/book` adds the package's own products itself, so only pass what the customer added on top.
  const included = packageId ? packageItems.filter((i) => i.type === "product") : [];
  const products = (resume?.products ?? [])
    .map((p) => {
      const inPackage = included
        .filter(
          (i) =>
            i.id === p.product_id &&
            (!i.product_variant_id || i.product_variant_id === p.product_variant_id),
        )
        .reduce((sum, i) => sum + (Number(i.quantity) || 1), 0);
      return {
        product_id: p.product_id,
        product_variant_id: p.product_variant_id,
        quantity: p.quantity - inPackage,
      };
    })
    .filter((p) => p.quantity > 0);

  return {
    slug,
    step: "date",
    ...(serviceIds.length > 0 ? { service_ids: serviceIds.join(",") } : {}),
    ...(hold.staff_id ? { staff_id: hold.staff_id } : {}),
    ...(hold.location_type !== "at_home" && hold.location_id ? { location_id: hold.location_id } : {}),
    ...(hold.location_type ? { location_type: hold.location_type } : {}),
    ...(packageId ? { package: packageId } : {}),
    ...(addonIds.length > 0 ? { addons: addonIds.join(",") } : {}),
    ...(products.length > 0 ? { products: encodeURIComponent(JSON.stringify(products)) } : {}),
    ...(rescheduleBookingId ? { reschedule_booking_id: rescheduleBookingId } : {}),
  };
}
