import { describe, expect, it } from "vitest";
import { applyAdditionalChargeRefundState, isReceiptListedPaymentStatus } from "../apply-additional-charge-refund";

function mockSupabase(opts: {
  charge: { id: string; amount: number; status: string; refunded_amount: number };
  linkedRefunds: Array<{ amount: number; status: string }>;
  payments?: Array<{ id: string; status: string; payment_provider_data?: Record<string, unknown>; payment_provider_id?: string }>;
}) {
  const updates: Array<{ table: string; payload: Record<string, unknown> }> = [];
  const supabase = {
    from(table: string) {
      const api: Record<string, unknown> = {};
      api.select = () => api;
      api.eq = () => api;
      api.in = () => api;
      api.update = (payload: Record<string, unknown>) => {
        updates.push({ table, payload });
        return api;
      };
      api.maybeSingle = async () => ({ data: table === "additional_charges" ? opts.charge : null });
      api.then = undefined;
      if (table === "booking_refunds") {
        (api as { eq: () => typeof api }).eq = () => api;
        return {
          ...api,
          select: () => ({
            eq: () => ({
              eq: () => ({
                eq: async () => ({ data: opts.linkedRefunds }),
              }),
            }),
          }),
          update: (payload: Record<string, unknown>) => {
            updates.push({ table, payload });
            return { eq: async () => ({}) };
          },
        };
      }
      if (table === "booking_payments") {
        return {
          select: () => ({
            eq: () => ({
              in: async () => ({ data: opts.payments ?? [] }),
            }),
          }),
          update: (payload: Record<string, unknown>) => {
            updates.push({ table, payload });
            return { eq: async () => ({}) };
          },
        };
      }
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: opts.charge }),
          }),
        }),
        update: (payload: Record<string, unknown>) => {
          updates.push({ table, payload });
          return { eq: async () => ({}) };
        },
      };
    },
  };
  return { supabase: supabase as never, updates };
}

describe("applyAdditionalChargeRefundState", () => {
  it("marks a full charge refund as refunded from summed linked refunds", async () => {
    const { supabase, updates } = mockSupabase({
      charge: { id: "c1", amount: 20, status: "paid", refunded_amount: 0 },
      linkedRefunds: [{ amount: 20, status: "completed" }],
    });
    const result = await applyAdditionalChargeRefundState(supabase, {
      chargeId: "c1",
      bookingId: "b1",
      refundId: "r1",
      refundAmount: 20,
    });
    expect(result.status).toBe("refunded");
    expect(result.refunded_amount).toBe(20);
    expect(updates.some((u) => u.table === "additional_charges" && u.payload.status === "refunded")).toBe(true);
  });

  it("marks a partial refund as partially_refunded", async () => {
    const { supabase } = mockSupabase({
      charge: { id: "c1", amount: 20, status: "paid", refunded_amount: 0 },
      linkedRefunds: [{ amount: 8, status: "completed" }],
    });
    const result = await applyAdditionalChargeRefundState(supabase, {
      chargeId: "c1",
      bookingId: "b1",
      refundAmount: 8,
    });
    expect(result.status).toBe("partially_refunded");
    expect(result.refunded_amount).toBe(8);
  });
});

describe("isReceiptListedPaymentStatus", () => {
  it("keeps refunded payments visible on receipts", () => {
    expect(isReceiptListedPaymentStatus("refunded")).toBe(true);
    expect(isReceiptListedPaymentStatus("pending")).toBe(false);
  });
});