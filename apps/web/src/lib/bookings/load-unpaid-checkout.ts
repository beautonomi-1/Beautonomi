import type { SupabaseClient } from "@supabase/supabase-js";
import type { UnpaidCheckoutResume } from "@beautonomi/utils";
import { issuedCheckoutAmountMajor } from "@/lib/bookings/issued-checkout-amount";

const num = (v: unknown) => Number(v ?? 0) || 0;
const round = (v: number) => Math.round(v * 100) / 100;

export async function loadUnpaidCheckout(
  admin: SupabaseClient,
  args: { bookingId: string; userId: string; taxInclusive: boolean },
): Promise<UnpaidCheckoutResume | null> {
  const { data, error } = await admin
    .from("bookings")
    .select(
      "id, booking_number, currency, subtotal, travel_fee, service_fee_amount, tax_amount, tip_amount, total_amount, wallet_amount, gift_card_amount, reschedule_credit_pending, deposit_amount, payment_option, payment_reference, special_requests, house_call_instructions, group_booking_id",
    )
    .eq("id", args.bookingId)
    .eq("customer_id", args.userId)
    .maybeSingle();
  if (error || !data) {
    if (error) console.error("[loadUnpaidCheckout] booking", args.bookingId, error);
    return null;
  }
  const row = data as Record<string, unknown>;

  const [services, addons, products, group, people] = await Promise.all([
    admin
      .from("booking_services")
      .select("offering_id, staff_id, guest_name, duration_minutes, price, scheduled_start_at")
      .eq("booking_id", row.id)
      .order("scheduled_start_at", { ascending: true }),
    admin.from("booking_addons").select("addon_id, addon_name, quantity, price").eq("booking_id", row.id),
    admin
      .from("booking_products")
      .select("product_id, product_variant_id, quantity, unit_price, total_price")
      .eq("booking_id", row.id),
    row.group_booking_id
      ? admin
          .from("group_bookings")
          .select("group_payment_mode")
          .eq("id", row.group_booking_id as string)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    row.group_booking_id
      ? admin
          .from("booking_participants")
          .select(
            "participant_name, participant_email, participant_phone, notes, service_id, service_name, is_primary_contact",
          )
          .eq("group_booking_id", row.group_booking_id as string)
          .order("is_primary_contact", { ascending: false })
      : Promise.resolve({ data: [], error: null }),
  ]);
  const failed = [services, addons, products, group, people].find((r) => r.error);
  const serviceRows = (services.data ?? []) as Array<Record<string, unknown>>;
  if (failed || serviceRows.length === 0) {
    console.error("[loadUnpaidCheckout] lines", row.id, failed?.error ?? "no services");
    return null;
  }

  const addonRows = (addons.data ?? []) as Array<Record<string, unknown>>;
  const productRows = (products.data ?? []) as Array<Record<string, unknown>>;
  const unique = (ids: unknown[]) => [...new Set(ids.filter(Boolean))] as string[];
  const offeringIds = unique([...serviceRows.map((s) => s.offering_id), ...addonRows.map((a) => a.addon_id)]);
  const staffIds = unique(serviceRows.map((s) => s.staff_id));
  const productIds = unique(productRows.map((p) => p.product_id));
  const none = Promise.resolve({ data: [] as Array<Record<string, unknown>> });
  const [offerings, staff, productNames] = await Promise.all([
    offeringIds.length
      ? admin.from("offerings").select("id, title, duration_minutes").in("id", offeringIds)
      : none,
    staffIds.length ? admin.from("provider_staff").select("id, name").in("id", staffIds) : none,
    productIds.length ? admin.from("products").select("id, name").in("id", productIds) : none,
  ]);
  const titleOf = new Map(
    (offerings.data ?? []).map((o) => [String(o.id), String(o.title)] as [string, string]),
  );
  const minutesOf = new Map(
    (offerings.data ?? []).map((o) => [String(o.id), num(o.duration_minutes)] as [string, number]),
  );
  const staffOf = new Map(
    (staff.data ?? []).map((s) => [String(s.id), String(s.name)] as [string, string]),
  );
  const productOf = new Map(
    (productNames.data ?? []).map((p) => [String(p.id), String(p.name)] as [string, string]),
  );

  const total = num(row.total_amount);
  const tax = num(row.tax_amount);
  const applied =
    num(row.wallet_amount) + num(row.gift_card_amount) + num(row.reschedule_credit_pending);
  const dueNow = await issuedCheckoutAmountMajor(admin, row as Parameters<typeof issuedCheckoutAmountMajor>[1]);
  const gross =
    num(row.subtotal) +
    num(row.travel_fee) +
    num(row.service_fee_amount) +
    num(row.tip_amount) +
    (args.taxInclusive ? 0 : tax);

  return {
    booking_id: row.id as string,
    booking_number: (row.booking_number as string | null) ?? null,
    currency: row.currency as string,
    services: serviceRows.map((s) => ({
      offering_id: s.offering_id as string,
      title: titleOf.get(s.offering_id as string) ?? "",
      staff_id: (s.staff_id as string | null) ?? null,
      staff_name: staffOf.get(s.staff_id as string) ?? null,
      guest_name: (s.guest_name as string | null) ?? null,
      duration_minutes: num(s.duration_minutes),
      price: num(s.price),
    })),
    addons: addonRows.map((a) => ({
      id: a.addon_id as string,
      title: (a.addon_name as string) ?? titleOf.get(a.addon_id as string) ?? "",
      quantity: num(a.quantity) || 1,
      price: num(a.price),
      duration_minutes: minutesOf.get(a.addon_id as string) ?? 0,
    })),
    products: productRows.map((p) => ({
      product_id: p.product_id as string,
      product_variant_id: (p.product_variant_id as string | null) ?? null,
      name: productOf.get(p.product_id as string) ?? "",
      quantity: num(p.quantity),
      unit_price: num(p.unit_price),
      total_price: num(p.total_price),
    })),
    group: row.group_booking_id
      ? {
          payment_mode:
            (group.data as { group_payment_mode?: string } | null)?.group_payment_mode === "split"
              ? "split"
              : "organizer_pays_all",
          participants: ((people.data ?? []) as Array<Record<string, unknown>>).map((p) => ({
            name: p.participant_name as string,
            email: (p.participant_email as string | null) ?? null,
            phone: (p.participant_phone as string | null) ?? null,
            notes: (p.notes as string | null) ?? null,
            service_id: (p.service_id as string | null) ?? null,
            service_name: (p.service_name as string | null) ?? null,
            is_primary: p.is_primary_contact === true,
          })),
        }
      : null,
    special_requests: (row.special_requests as string | null) ?? null,
    house_call_instructions: (row.house_call_instructions as string | null) ?? null,
    payment_option: row.payment_option === "deposit" ? "deposit" : "full",
    totals: {
      travel_fee: num(row.travel_fee),
      service_fee: num(row.service_fee_amount),
      tax,
      tax_inclusive: args.taxInclusive,
      tip: num(row.tip_amount),
      discount: Math.max(0, round(gross - total)),
      total,
      wallet_applied: num(row.wallet_amount),
      gift_card_applied: num(row.gift_card_amount),
      reschedule_credit_applied: num(row.reschedule_credit_pending),
      amount_due_now: dueNow,
      remaining_later: Math.max(0, round(total - applied - dueNow)),
    },
  };
}