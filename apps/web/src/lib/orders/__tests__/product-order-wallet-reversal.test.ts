import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/finance/resolve-tenant-id-for-ledger", () => ({
  resolveTenantIdForFinanceLedger: vi.fn(async () => "tenant-1"),
}));

import { creditWalletForProductOrderIfNeeded } from "../product-order-lifecycle";

function buildClient(debits: Array<{ amount: number }>) {
  const updates: Record<string, unknown>[] = [];
  const rpc = vi.fn(async () => ({ data: { balance: 10 }, error: null }));
  return {
    updates,
    rpc,
    from: vi.fn((table: string) => {
      const chain: Record<string, unknown> = {};
      chain.select = vi.fn(() => chain);
      chain.update = vi.fn((payload: Record<string, unknown>) => {
        updates.push(payload);
        return chain;
      });
      chain.eq = vi.fn(() => chain);
      chain.gt = vi.fn(() => chain);
      chain.select = vi.fn(() => chain);
      chain.maybeSingle = vi.fn(async () => ({ data: { id: "order-1" }, error: null }));
      if (table === "wallet_transactions") {
        chain.eq = vi.fn(() => chain);
        chain.then = undefined;
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                eq: vi.fn(async () => ({ data: debits, error: null })),
              })),
            })),
          })),
        };
      }
      return chain;
    }),
  };
}

describe("creditWalletForProductOrderIfNeeded", () => {
  it("does not credit wallet money that was never debited", async () => {
    const supabase = buildClient([]);
    const result = await creditWalletForProductOrderIfNeeded(
      supabase as never,
      {
        id: "order-1",
        customer_id: "customer-1",
        provider_id: "provider-1",
        wallet_amount: 80,
        currency: "ZAR",
      },
      "Wallet refund",
      "product_order_checkout_failed",
    );

    expect(result).toEqual({ credited: false, failed: false });
    expect(supabase.rpc).not.toHaveBeenCalled();
    expect(supabase.updates).toContainEqual({ wallet_amount: 0 });
  });

  it("credits only the amount that was debited", async () => {
    const supabase = buildClient([{ amount: 40 }]);
    const result = await creditWalletForProductOrderIfNeeded(
      supabase as never,
      {
        id: "order-1",
        customer_id: "customer-1",
        provider_id: "provider-1",
        wallet_amount: 80,
        currency: "ZAR",
      },
      "Wallet refund",
      "product_order_checkout_failed",
    );

    expect(result.credited).toBe(true);
    expect(supabase.rpc).toHaveBeenCalledWith(
      "wallet_credit_admin",
      expect.objectContaining({ p_amount: 40 }),
    );
  });
});
