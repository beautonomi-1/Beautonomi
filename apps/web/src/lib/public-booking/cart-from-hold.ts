import type { UnpaidCheckoutResume } from "@beautonomi/utils";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import type { BookingState } from "@/app/booking/components/booking-flow";

export type HoldCartExtras = {
  addons?: Array<{
    id: string;
    title: string;
    price: number;
    duration_minutes?: number;
    currency?: string;
  }>;
  products?: Array<{
    product_id: string;
    product_variant_id?: string | null;
    name: string;
    unit_price: number;
    quantity: number;
    currency?: string;
  }>;
};

type Cart = Pick<BookingState, "selectedServices" | "selectedAddons" | "selectedProducts">;

export function cartFromHold(hold: {
  booking_services_snapshot?: Array<Record<string, unknown>> | null;
  cart_extras?: HoldCartExtras | null;
}): Cart {
  const lines = hold.booking_services_snapshot ?? [];
  return {
    selectedServices: lines.map((s) => ({
      id: String(s.offering_id ?? s.id ?? ""),
      title: String(s.service_name ?? s.title ?? ""),
      duration: Number(s.duration_minutes) || 0,
      price: Number(s.price) || 0,
      currency: String(s.currency ?? LAST_RESORT_CURRENCY),
      // The services step needs a staff choice on every line.
      staffId: (s.staff_id as string | null | undefined) || "any",
      base_price: s.base_price != null ? Number(s.base_price) : undefined,
      at_home_price_adjustment:
        s.at_home_price_adjustment != null ? Number(s.at_home_price_adjustment) : undefined,
    })),
    selectedAddons: (hold.cart_extras?.addons ?? []).map((a) => ({
      id: a.id,
      title: a.title,
      price: Number(a.price) || 0,
      duration: Number(a.duration_minutes) || 0,
    })),
    selectedProducts: (hold.cart_extras?.products ?? []).map((p) => ({
      id: p.product_variant_id ? `${p.product_id}:${p.product_variant_id}` : p.product_id,
      name: p.name,
      price: Number(p.unit_price) || 0,
      quantity: p.quantity,
      currency: p.currency ?? LAST_RESORT_CURRENCY,
    })),
  };
}

export function cartFromReleasedBooking(
  hold: Parameters<typeof cartFromHold>[0],
  resume: UnpaidCheckoutResume,
): Partial<BookingState> {
  const guests = resume.group?.participants.filter((p) => !p.is_primary) ?? [];
  return {
    ...cartFromHold({
      booking_services_snapshot: hold.booking_services_snapshot,
      cart_extras: {
        addons: resume.addons.map((a) => ({
          id: a.id,
          title: a.title,
          price: a.price,
          duration_minutes: a.duration_minutes,
        })),
        products: resume.products.map((p) => ({
          product_id: p.product_id,
          product_variant_id: p.product_variant_id,
          name: p.name,
          unit_price: p.unit_price,
          quantity: p.quantity,
          currency: resume.currency,
        })),
      },
    }),
    tipAmount: resume.totals.tip,
    ...(resume.group
      ? {
          isGroupBooking: true,
          groupPaymentMode: resume.group.payment_mode,
          groupParticipants: guests.map((p, i) => ({
            id: `restored-${i}`,
            name: p.name,
            email: p.email ?? undefined,
            phone: p.phone ?? undefined,
            notes: p.notes ?? undefined,
            serviceIds: p.service_id ? [p.service_id] : [],
          })),
        }
      : {}),
  };
}