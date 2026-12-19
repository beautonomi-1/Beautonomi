import { addMoney, multiplyMoney, sumMoney } from "@beautonomi/utils";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { buildBookingStatement, type BookingStatement } from "./build-booking-statement";

/** Load the canonical statement for a booking. Used by receipt email. */
export async function loadBookingStatementForBookingId(
  bookingId: string,
): Promise<BookingStatement | null> {
  const supabase = getSupabaseAdmin();
  const { data: booking } = await supabase
    .from("bookings")
    .select(
      `
      *,
      booking_services(id, price, offering:offerings(title)),
      booking_addons(id, addon_name, quantity, price),
      booking_products(id, quantity, unit_price, total_price, products:products!booking_products_product_id_fkey(name, retail_price)),
      additional_charges(id, description, amount, currency, status, refunded_amount, requested_at, paid_at),
      booking_payments(id, amount, status, payment_method, payment_provider, created_at, payment_provider_data, payment_provider_id)
    `,
    )
    .eq("id", bookingId)
    .maybeSingle();

  if (!booking) return null;

  const row = booking as Record<string, unknown>;
  const services = Array.isArray(row.booking_services) ? row.booking_services : [];
  const addons = Array.isArray(row.booking_addons) ? row.booking_addons : [];
  const products = Array.isArray(row.booking_products) ? row.booking_products : [];

  const servicesTotal = services.reduce((sum: number, bs: unknown) => {
    const line = bs as { price?: number };
    return addMoney(sum, Number(line.price ?? 0));
  }, 0);
  const addonsTotal = addons.reduce((sum: number, ba: unknown) => {
    const line = ba as { price?: number; quantity?: number };
    return addMoney(sum, multiplyMoney(Number(line.price ?? 0), Number(line.quantity ?? 1)));
  }, 0);
  const productsTotal = products.reduce((sum: number, bp: unknown) => {
    const line = bp as {
      total_price?: number;
      unit_price?: number;
      quantity?: number;
      products?: { retail_price?: number } | null;
    };
    return addMoney(
      sum,
      Number(
        line.total_price ||
          multiplyMoney(line.unit_price || line.products?.retail_price || 0, line.quantity || 1),
      ),
    );
  }, 0);

  const { data: refundRows } = await supabase
    .from("booking_refunds")
    .select("id, amount, status, refund_method, additional_charge_id, reason, created_at")
    .eq("booking_id", bookingId);

  const lines = [
    ...services.map((bs: unknown) => {
      const line = bs as { offering?: { title?: string }; price?: number };
      return {
        kind: "service" as const,
        name: String(line.offering?.title ?? "Service"),
        quantity: 1,
        total: Number(line.price ?? 0),
      };
    }),
    ...addons.map((ba: unknown) => {
      const line = ba as { addon_name?: string; quantity?: number; price?: number };
      return {
        kind: "addon" as const,
        name: String(line.addon_name ?? "Add-on"),
        quantity: Number(line.quantity ?? 1),
        total: multiplyMoney(Number(line.price ?? 0), Number(line.quantity ?? 1)),
      };
    }),
    ...products.map((bp: unknown) => {
      const line = bp as {
        quantity?: number;
        unit_price?: number;
        total_price?: number;
        products?: { name?: string; retail_price?: number } | null;
      };
      return {
        kind: "product" as const,
        name: String(line.products?.name ?? "Product"),
        quantity: Number(line.quantity ?? 1),
        total: Number(
          line.total_price ||
            multiplyMoney(line.unit_price || line.products?.retail_price || 0, line.quantity || 1),
        ),
      };
    }),
  ];

  return buildBookingStatement({
    row,
    linesSubtotal: sumMoney(servicesTotal, productsTotal, addonsTotal),
    lines,
    booking_payments: Array.isArray(row.booking_payments)
      ? (row.booking_payments as Array<Record<string, unknown>>)
      : [],
    additional_charges: Array.isArray(row.additional_charges)
      ? (row.additional_charges as Array<Record<string, unknown>>).map((ac) => ({
          id: String(ac.id),
          description: ac.description as string | undefined,
          amount: ac.amount as number | undefined,
          currency: ac.currency as string | undefined,
          status: ac.status as string | undefined,
          refunded_amount: ac.refunded_amount as number | undefined,
          requested_at: ac.requested_at as string | undefined,
          paid_at: ac.paid_at as string | undefined,
        }))
      : [],
    booking_refunds: refundRows ?? [],
    currency: typeof row.currency === "string" ? row.currency : undefined,
  });
}
