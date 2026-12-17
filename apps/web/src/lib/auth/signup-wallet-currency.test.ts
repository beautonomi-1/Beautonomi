import { describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import { alignEmptyWalletCurrency } from "./signup-wallet-currency";

function walletClient(row: { id: string; balance: number; currency: string } | null) {
  const update = vi.fn(() => ({ eq: vi.fn(async () => ({ error: null })) }));
  const insert = vi.fn(async () => ({ error: null }));
  const client = {
    from: () => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({ data: row, error: null }),
        }),
      }),
      insert,
      update,
    }),
  };
  return { client: client as unknown as SupabaseClient, update, insert };
}

describe("alignEmptyWalletCurrency", () => {
  it("moves an empty wallet to the salon currency", async () => {
    const { client, update } = walletClient({ id: "w1", balance: 0, currency: "ZAR" });
    await alignEmptyWalletCurrency(client, "user-1", "usd");
    expect(update).toHaveBeenCalledWith({ currency: "USD" });
  });

  it("leaves a wallet that already holds money", async () => {
    const { client, update } = walletClient({ id: "w1", balance: 20, currency: "ZAR" });
    await alignEmptyWalletCurrency(client, "user-1", "USD");
    expect(update).not.toHaveBeenCalled();
  });
});
