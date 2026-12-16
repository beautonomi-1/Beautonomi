import { describe, expect, it, vi } from "vitest";
import { resolvePaystackFeeMajor } from "../resolve-paystack-fee";

describe("resolvePaystackFeeMajor", () => {
  it("converts rand cents to rand", async () => {
    const supabase = { rpc: vi.fn() };
    const result = await resolvePaystackFeeMajor(supabase as never, {
      feesSmallestOrMajor: 250,
      amountMajor: 100,
      currency: "ZAR",
    });
    expect(result).toEqual({ feesMajor: 2.5, feeSource: "paystack" });
    expect(supabase.rpc).not.toHaveBeenCalled();
  });

  it("keeps a zero-decimal fee in whole units", async () => {
    const supabase = { rpc: vi.fn() };
    const result = await resolvePaystackFeeMajor(supabase as never, {
      feesSmallestOrMajor: 150,
      amountMajor: 5000,
      currency: "XOF",
    });
    expect(result).toEqual({ feesMajor: 150, feeSource: "paystack" });
    expect(supabase.rpc).not.toHaveBeenCalled();
  });
});
