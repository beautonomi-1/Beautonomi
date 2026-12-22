/**
 * Unit tests for settleAdditionalChargePlatformHeld.
 *
 * Covers:
 *  - Happy path: produces exactly one additional_charge_payment + provider_earnings
 *    finance_transactions row; settle_additional_charge_on_booking marks paid + bumps totals.
 *  - Idempotency: only the call whose settle RPC flips the charge writes the ledger.
 *  - Missing booking: throws.
 *  - Already-paid charge: returns { ok: true, alreadySettled: true } early.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

// --- helpers ---

function makeInsert(mockFn: ReturnType<typeof vi.fn>) {
  return vi.fn().mockImplementation((data: unknown) => {
    mockFn(data);
    return Promise.resolve({ error: null });
  });
}

function makeUniqueInsert(
  callCount: { n: number },
  constraintError: unknown,
  trackFn: ReturnType<typeof vi.fn>,
) {
  return vi.fn().mockImplementation((data: unknown) => {
    trackFn(data);
    callCount.n += 1;
    if (callCount.n === 1) {
      return Promise.resolve({ error: constraintError });
    }
    return Promise.resolve({ error: null });
  });
}

/**
 * Build a minimal Supabase admin mock that provides enough surface for
 * settleAdditionalChargePlatformHeld to run.
 */
function buildAdminMock({
  booking = {
    id: "booking-1",
    provider_id: "provider-1",
    tenant_id: "tenant-1",
    booking_number: "B001",
    ref_number: null,
    total_amount: 500,
    currency: "ZAR",
  },
  charge = {
    id: "charge-1",
    status: "approved",
    amount: 100,
    description: "Extra service",
    currency: "ZAR",
  },
  ptInsertError = null as unknown,
  ftInsertCalls = [] as unknown[],
  bpInsertCalls = [] as unknown[],
  alreadySettled = false,
} = {}) {
  const rpc = vi.fn().mockResolvedValue({ data: { already_settled: alreadySettled }, error: null });
  const ptInsert = vi.fn().mockResolvedValue({ error: ptInsertError });
  const ftInsert = vi.fn().mockImplementation((row: unknown) => {
    ftInsertCalls.push(row);
    return Promise.resolve({ error: null });
  });
  const bpInsert = vi.fn().mockImplementation((row: unknown) => {
    bpInsertCalls.push(row);
    return Promise.resolve({ error: null });
  });
  const acUpdate = vi.fn().mockReturnValue({
    eq: vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ error: null }) }),
  });
  const bookingsUpdate = vi.fn().mockReturnValue({
    eq: vi.fn().mockResolvedValue({ error: null }),
  });
  const eventsInsert = vi.fn().mockResolvedValue({ error: null });
  const providersSelect = vi.fn().mockReturnValue({
    eq: vi.fn().mockReturnValue({ single: vi.fn().mockResolvedValue({ data: { user_id: "provider-user-1" }, error: null }) }),
  });

  let callIdx = 0;
  const from = vi.fn((table: string) => {
    if (table === "bookings") {
      callIdx += 1;
      if (callIdx <= 1) {
        // First bookings call = fetch booking
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({ single: vi.fn().mockResolvedValue({ data: booking, error: null }) }),
          }),
          update: bookingsUpdate,
        };
      }
      return { update: bookingsUpdate };
    }
    if (table === "additional_charges") {
      return {
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({ single: vi.fn().mockResolvedValue({ data: charge, error: null }) }),
          }),
        }),
        update: acUpdate,
      };
    }
    if (table === "payment_transactions") return { insert: ptInsert };
    if (table === "finance_transactions") return { insert: ftInsert };
    if (table === "booking_payments") return { insert: bpInsert };
    if (table === "booking_events") return { insert: eventsInsert };
    if (table === "providers") return { select: providersSelect };
    return { insert: vi.fn().mockResolvedValue({ error: null }) };
  });

  return { from, rpc, ptInsert, ftInsert, bpInsert, acUpdate, ftInsertCalls, bpInsertCalls };
}

// Mock the heavy external dependencies so the unit test stays lightweight
vi.mock("@/lib/finance/resolve-tenant-id-for-ledger", () => ({
  resolveTenantIdForFinanceLedger: vi.fn().mockResolvedValue("tenant-1"),
}));
vi.mock("@/lib/finance/resolve-commission-percentage-for-booking", () => ({
  resolveCommissionPercentageForBooking: vi.fn().mockResolvedValue(15),
}));
vi.mock("@/lib/notifications/insert-notification", () => ({
  insertNotification: vi.fn().mockResolvedValue(undefined),
}));

// Import under test (after mocks)
import { settleAdditionalChargePlatformHeld } from "../settle-additional-charge-platform-held";

describe("settleAdditionalChargePlatformHeld", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("happy path: returns ok, writes finance_transactions twice (commission + earnings)", async () => {
    const ftInsertCalls: unknown[] = [];
    const bpInsertCalls: unknown[] = [];
    const { from, rpc } = buildAdminMock({ ftInsertCalls, bpInsertCalls });

    const result = await settleAdditionalChargePlatformHeld(
      { from, rpc } as any,
      {
        reference: "ref-001",
        amountSmallestUnit: 10000, // 100 ZAR in kobo
        feesSmallestUnit: 0,
        bookingId: "booking-1",
        chargeId: "charge-1",
        customerId: "customer-1",
      }
    );

    expect(result).toEqual({ ok: true });

    // Two finance_transactions rows: additional_charge_payment + provider_earnings
    const types = (ftInsertCalls as Array<{ transaction_type: string }>).map((r) => r.transaction_type);
    expect(types).toContain("additional_charge_payment");
    expect(types).toContain("provider_earnings");

    // Exactly one booking_payments row
    expect(bpInsertCalls.length).toBe(1);
    expect(bpInsertCalls[0]).toMatchObject({ currency: "ZAR" });
    const commissionRow = (ftInsertCalls as Array<{ transaction_type: string; commission?: number }>).find(
      (r) => r.transaction_type === "additional_charge_payment",
    );
    expect(commissionRow?.commission).toBe(15);
  });

  it("rounds a zero-decimal extra charge before the commission split", async () => {
    const ftInsertCalls: unknown[] = [];
    const { from, rpc } = buildAdminMock({
      ftInsertCalls,
      booking: {
        id: "booking-1",
        provider_id: "provider-1",
        tenant_id: "tenant-1",
        booking_number: "B001",
        ref_number: null,
        total_amount: 500,
        currency: "XOF",
      },
      charge: {
        id: "charge-1",
        status: "approved",
        amount: 150.4,
        description: "Extra service",
        currency: "XOF",
      },
    });

    await settleAdditionalChargePlatformHeld(
      { from, rpc } as any,
      {
        reference: "ref-xof",
        amountSmallestUnit: 150,
        feesSmallestUnit: 0,
        bookingId: "booking-1",
        chargeId: "charge-1",
        customerId: "customer-1",
      },
    );

    const commissionRow = (ftInsertCalls as Array<{
      transaction_type: string;
      amount?: number;
      commission?: number;
      currency?: string;
    }>).find((row) => row.transaction_type === "additional_charge_payment");
    const earningsRow = (ftInsertCalls as Array<{
      transaction_type: string;
      amount?: number;
      currency?: string;
    }>).find((row) => row.transaction_type === "provider_earnings");
    expect(commissionRow).toMatchObject({ amount: 150, commission: 23, currency: "XOF" });
    expect(earningsRow).toMatchObject({ amount: 127, currency: "XOF" });
  });

  it("F2-60: provider_collected takes 0 platform commission", async () => {
    const ftInsertCalls: unknown[] = [];
    const { from, rpc } = buildAdminMock({ ftInsertCalls });

    await settleAdditionalChargePlatformHeld(
      { from, rpc } as any,
      {
        reference: "ref-terminal",
        amountSmallestUnit: 10000,
        feesSmallestUnit: 0,
        bookingId: "booking-1",
        chargeId: "charge-1",
        customerId: "customer-1",
        commissionMode: "provider_collected",
      },
    );

    const commissionRow = (ftInsertCalls as Array<{
      transaction_type: string;
      commission?: number;
      amount?: number;
    }>).find((r) => r.transaction_type === "additional_charge_payment");
    const earningsRow = (ftInsertCalls as Array<{
      transaction_type: string;
      amount?: number;
    }>).find((r) => r.transaction_type === "provider_earnings");
    expect(commissionRow?.commission).toBe(0);
    expect(earningsRow?.amount).toBe(100);
  });

  it("idempotency: 23505 replay after another call settled the charge -> alreadySettled, no ledger", async () => {
    const ftInsertCalls: unknown[] = [];
    const { from, rpc } = buildAdminMock({
      ptInsertError: { code: "23505", message: "unique violation" },
      alreadySettled: true,
      ftInsertCalls,
    });

    const result = await settleAdditionalChargePlatformHeld(
      { from, rpc } as any,
      {
        reference: "ref-dup",
        amountSmallestUnit: 10000,
        bookingId: "booking-1",
        chargeId: "charge-1",
        customerId: "customer-1",
      }
    );

    expect(result).toEqual({ ok: true, alreadySettled: true });
    expect(rpc).toHaveBeenCalledWith("settle_additional_charge_on_booking", {
      p_booking_id: "booking-1",
      p_charge_id: "charge-1",
    });
    expect(ftInsertCalls).toHaveLength(0);
  });

  it("recovery: 23505 but charge still unpaid -> this call settles and writes the ledger once", async () => {
    const ftInsertCalls: unknown[] = [];
    const { from, rpc } = buildAdminMock({
      ptInsertError: { code: "23505", message: "unique violation" },
      ftInsertCalls,
    });

    const result = await settleAdditionalChargePlatformHeld(
      { from, rpc } as any,
      {
        reference: "ref-crashed",
        amountSmallestUnit: 10000,
        bookingId: "booking-1",
        chargeId: "charge-1",
        customerId: "customer-1",
      }
    );

    expect(result).toEqual({ ok: true });
    expect(ftInsertCalls).toHaveLength(2);
  });

  it("non-unique payment_transactions error propagates before settlement", async () => {
    const { from, rpc } = buildAdminMock({
      ptInsertError: { code: "57014", message: "timeout" },
    });

    await expect(
      settleAdditionalChargePlatformHeld(
        { from, rpc } as any,
        {
          reference: "ref-err",
          amountSmallestUnit: 10000,
          bookingId: "booking-1",
          chargeId: "charge-1",
          customerId: "customer-1",
        },
      ),
    ).rejects.toMatchObject({ code: "57014" });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("already-paid charge -> alreadySettled early without writing payment_transactions", async () => {
    const { from, rpc, ptInsert } = buildAdminMock({
      charge: {
        id: "charge-1",
        status: "paid",
        amount: 100,
        description: "Extra",
        currency: "ZAR",
      },
    });

    const result = await settleAdditionalChargePlatformHeld(
      { from, rpc } as any,
      {
        reference: "ref-paid",
        amountSmallestUnit: 10000,
        bookingId: "booking-1",
        chargeId: "charge-1",
        customerId: "customer-1",
      }
    );

    expect(result).toEqual({ ok: true, alreadySettled: true });
    expect(ptInsert).not.toHaveBeenCalled();
    // Repair call so a paid charge missing from additional_charges_amount is counted.
    expect(rpc).toHaveBeenCalledTimes(1);
  });

  it("missing booking -> throws with descriptive message", async () => {
    const { from, rpc } = buildAdminMock({ booking: null as any });

    await expect(
      settleAdditionalChargePlatformHeld(
        { from, rpc } as any,
        {
          reference: "ref-x",
          amountSmallestUnit: 10000,
          bookingId: "missing-booking",
          chargeId: "charge-1",
          customerId: "customer-1",
        }
      )
    ).rejects.toThrow(/booking missing-booking not found/);
  });
});
