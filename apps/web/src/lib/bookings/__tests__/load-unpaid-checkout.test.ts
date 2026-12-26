import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { loadUnpaidCheckout } from "../load-unpaid-checkout";

type Row = Record<string, unknown>;
let tables: Record<string, Row[]>;
let failing: Set<string>;
let filters: Array<[string, string, unknown]>;

const admin = {
  from(table: string) {
    let rows = tables[table] ?? [];
    const result = () => ({
      data: failing.has(table) ? null : rows,
      error: failing.has(table) ? { message: `${table} failed` } : null,
    });
    const chain: Record<string, unknown> = {
      select: () => chain,
      order: () => chain,
      limit: () => chain,
      eq: (column: string, value: unknown) => {
        filters.push([table, column, value]);
        rows = rows.filter((r) => r[column] === value);
        return chain;
      },
      in: (column: string, values: unknown[]) => {
        rows = rows.filter((r) => values.includes(r[column]));
        return chain;
      },
      maybeSingle: async () => {
        const { data, error } = result();
        return { data: data?.[0] ?? null, error };
      },
      then: (resolve: (v: unknown) => unknown) => Promise.resolve(result()).then(resolve),
    };
    return chain;
  },
} as unknown as SupabaseClient;

const booking = (over: Row = {}): Row => ({
  id: "b1",
  customer_id: "u1",
  booking_number: "B-1",
  currency: "ZAR",
  subtotal: 500,
  travel_fee: 50,
  service_fee_amount: 10,
  tax_amount: 0,
  tip_amount: 40,
  total_amount: 600,
  wallet_amount: 0,
  gift_card_amount: 0,
  reschedule_credit_pending: 0,
  deposit_amount: 0,
  payment_option: "full",
  payment_reference: "ref_1",
  special_requests: null,
  house_call_instructions: null,
  group_booking_id: null,
  ...over,
});
const issued = (amount: number) => [
  { booking_id: "b1", payment_provider_transaction_id: "ref_1", amount },
];
const load = (taxInclusive = true) =>
  loadUnpaidCheckout(admin, { bookingId: "b1", userId: "u1", taxInclusive });

describe("loadUnpaidCheckout", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    failing = new Set();
    filters = [];
    tables = {
      bookings: [booking()],
      booking_services: [
        { booking_id: "b1", offering_id: "s1", staff_id: "st1", guest_name: null, duration_minutes: 90, price: 420 },
      ],
      booking_addons: [{ booking_id: "b1", addon_id: "a1", addon_name: "Wash", quantity: 1, price: 80 }],
      booking_products: [],
      payments: issued(600),
      offerings: [
        { id: "s1", title: "Braids", duration_minutes: 90 },
        { id: "a1", title: "Wash", duration_minutes: 15 },
      ],
      provider_staff: [{ id: "st1", name: "Thandi" }],
      products: [],
      group_bookings: [],
      booking_participants: [],
    };
  });

  it("returns every line and a full amount that adds up", async () => {
    const r = await load();
    expect(r?.services[0]).toMatchObject({ title: "Braids", staff_name: "Thandi", price: 420 });
    expect(r?.addons[0]).toMatchObject({ id: "a1", title: "Wash", price: 80, duration_minutes: 15 });
    expect(r?.totals).toMatchObject({ total: 600, discount: 0, amount_due_now: 600, remaining_later: 0 });
  });

  it("only reads a booking that belongs to the caller", async () => {
    tables.bookings = [booking({ customer_id: "someone-else" })];
    expect(await load()).toBeNull();
    expect(filters).toContainEqual(["bookings", "customer_id", "u1"]);
  });

  it("shows the deposit now and the rest later", async () => {
    tables.bookings = [booking({ payment_option: "deposit", deposit_amount: 180 })];
    tables.payments = issued(180);
    const r = await load();
    expect(r?.payment_option).toBe("deposit");
    expect(r?.totals).toMatchObject({ amount_due_now: 180, remaining_later: 420 });
  });

  it("subtracts wallet, gift card and reschedule credit", async () => {
    tables.bookings = [booking({ wallet_amount: 100, gift_card_amount: 50, reschedule_credit_pending: 150 })];
    tables.payments = issued(300);
    const r = await load();
    expect(r?.totals).toMatchObject({
      wallet_applied: 100,
      gift_card_applied: 50,
      reschedule_credit_applied: 150,
      amount_due_now: 300,
      remaining_later: 0,
    });
  });

  it("works the amount out from the booking when no payment was issued", async () => {
    tables.payments = [];
    tables.bookings = [booking({ wallet_amount: 100 })];
    expect((await load())?.totals.amount_due_now).toBe(500);
  });

  it("derives the discount for tax-exclusive bookings", async () => {
    tables.bookings = [booking({ tax_amount: 90, total_amount: 640 })];
    tables.payments = issued(640);
    // 500 + 50 + 10 + 40 + 90 - 640
    expect((await load(false))?.totals).toMatchObject({ tax: 90, tax_inclusive: false, discount: 50 });
  });

  it("loads guests by group booking and keeps the organiser's split share", async () => {
    tables.bookings = [booking({ group_booking_id: "g1" })];
    tables.group_bookings = [{ id: "g1", group_payment_mode: "split" }];
    tables.booking_participants = [
      { group_booking_id: "g1", participant_name: "Me", is_primary_contact: true },
      { group_booking_id: "g1", participant_name: "Guest", service_id: "s1", is_primary_contact: false },
    ];
    tables.payments = issued(250);
    const r = await load();
    expect(filters).toContainEqual(["booking_participants", "group_booking_id", "g1"]);
    expect(r?.group?.payment_mode).toBe("split");
    expect(r?.group?.participants.map((p) => p.name)).toEqual(["Me", "Guest"]);
    expect(r?.totals).toMatchObject({ amount_due_now: 250, remaining_later: 350 });
  });

  it.each(["booking_services", "booking_addons", "booking_products"])(
    "returns null rather than a partial checkout when %s fails",
    async (table) => {
      failing.add(table);
      expect(await load()).toBeNull();
    },
  );
});
