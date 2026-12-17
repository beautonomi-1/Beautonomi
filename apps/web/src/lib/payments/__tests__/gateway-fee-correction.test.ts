import { describe, expect, it, vi } from "vitest";
import { applyGatewayFeeCorrection, shouldPatchGatewayFee } from "../gateway-fee-correction";

describe("shouldPatchGatewayFee", () => {
  it("allows patch for estimated and stripe_fee_missing", () => {
    expect(shouldPatchGatewayFee("estimated")).toBe(true);
    expect(shouldPatchGatewayFee("stripe_fee_missing")).toBe(true);
    expect(shouldPatchGatewayFee(null)).toBe(true);
  });

  it("blocks patch for PSP-reported sources", () => {
    expect(shouldPatchGatewayFee("paystack")).toBe(false);
    expect(shouldPatchGatewayFee("stripe")).toBe(false);
  });
});

describe("applyGatewayFeeCorrection", () => {
  it("stores a zero-decimal gateway fee as a whole unit", async () => {
    const rpc = vi.fn().mockResolvedValue({ error: null });
    const supabase = {
      from(table: string) {
        const row =
          table === "finance_transactions"
            ? {
                data: {
                  id: "fin-1",
                  fees: 0,
                  metadata: {},
                  created_at: "2026-06-01T00:00:00.000Z",
                  tenant_id: "tenant-1",
                  provider_id: "provider-1",
                  booking_id: "booking-1",
                  transaction_type: "payment",
                  currency: "XOF",
                },
                error: null,
              }
            : { data: null, error: null };
        const chain = {
          select: () => chain,
          eq: () => chain,
          lte: () => chain,
          gte: () => chain,
          maybeSingle: async () => row,
        };
        return chain;
      },
      rpc,
    };

    const result = await applyGatewayFeeCorrection(supabase as never, {
      financeTxId: "fin-1",
      newFeeMajor: 150.4,
      feeSource: "estimated",
    });

    expect(result).toEqual({ ok: true, applied: true, mode: "column_and_journal" });
    expect(rpc).toHaveBeenCalledWith("post_gateway_fee_delta", {
      p_finance_tx_id: "fin-1",
      p_new_fee: 150,
      p_fee_source: "estimated",
    });
  });
});
