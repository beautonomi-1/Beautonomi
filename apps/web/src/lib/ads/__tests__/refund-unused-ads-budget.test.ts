import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/finance/resolve-tenant-id-for-ledger", () => ({
  resolveTenantIdForFinanceLedger: vi.fn(async () => "tenant-1"),
}));

import { refundUnusedAdsBudget } from "../refund-unused-ads-budget";

type Row = Record<string, unknown>;

function makeDb() {
  const inserts: Row[] = [];
  const supabase = {
    from(table: string) {
      const api = {
        select: () => api,
        eq: () => api,
        contains: () => api,
        maybeSingle: async () => {
          if (table === "ads_campaigns") {
            return {
              data: {
                id: "camp-1",
                budget: 150.4,
                spent: 0.4,
                billing_model: "cpc_budget",
                paid_order_id: "order-1",
                status: "ended",
              },
              error: null,
            };
          }
          if (table === "ads_budget_orders") {
            return {
              data: { payment_method: "paystack", paystack_reference: null, currency: "xof" },
              error: null,
            };
          }
          return { data: null, error: null };
        },
        insert: async (row: Row) => {
          inserts.push(row);
          return { error: null };
        },
      };
      return api;
    },
  };
  return { supabase, inserts };
}

describe("refundUnusedAdsBudget", () => {
  it("stores the order currency and rounds a zero-decimal leftover", async () => {
    const db = makeDb();
    const result = await refundUnusedAdsBudget({
      supabase: db.supabase as never,
      campaignId: "camp-1",
      providerId: "prov-1",
      reason: "ended",
    });

    expect(result).toMatchObject({ refunded: true, amountMajor: 150, tender: "paystack" });
    expect(db.inserts[0]).toMatchObject({
      transaction_type: "provider_ads_refund",
      amount: -150,
      currency: "XOF",
    });
  });
});
