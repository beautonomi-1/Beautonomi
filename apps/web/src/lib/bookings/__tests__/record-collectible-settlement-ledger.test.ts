import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/finance/resolve-tenant-id-for-ledger", () => ({
  resolveTenantIdForFinanceLedger: vi.fn(async () => "tenant-1"),
}));
vi.mock("@/lib/finance/resolve-commission-percentage-for-booking", () => ({
  resolveCommissionPercentageForBooking: vi.fn(async () => 10),
}));
vi.mock("@/lib/server/feature-flags", () => ({
  isFeatureEnabledServer: vi.fn(async () => false),
}));
vi.mock("../fetch-booking-commission-context", () => ({
  fetchBookingCommissionContext: vi.fn(async () => ({
    cumulativePaid: 150,
    postedLegsSum: 0,
    bookingLevelItemsAlreadyPosted: true,
    existingBookingLevelTypes: new Set<string>(),
  })),
}));

import { recordCollectibleSettlementLedger } from "../record-collectible-settlement-ledger";

type Row = Record<string, unknown>;

function makeAdmin() {
  const inserts = {
    payment_transactions: [] as Row[],
    finance_transactions: [] as Row[],
  };
  const supabase = {
    from: (table: string) => {
      const api = {
        select: () => api,
        eq: () => api,
        ilike: () => api,
        maybeSingle: async () => ({ data: null, error: null }),
        insert: async (row: Row | Row[]) => {
          const rows = Array.isArray(row) ? row : [row];
          if (table === "payment_transactions" || table === "finance_transactions") {
            inserts[table].push(...rows);
          }
          return { error: null };
        },
      };
      return api;
    },
  };
  return { supabase, inserts };
}

describe("recordCollectibleSettlementLedger", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("stores the booking currency and rounds the commission in that currency", async () => {
    const db = makeAdmin();
    await recordCollectibleSettlementLedger(db.supabase as never, {
      bookingId: "booking-1",
      providerId: "provider-1",
      tenantId: "tenant-1",
      bookingNumber: "B-1",
      bookingTotal: 150.4,
      collectibleAmount: 150.4,
      walletAmountApplied: 150.4,
      giftCardAmountApplied: 0,
      idempotencyReference: "ref-1",
      settlementLabel: "Remaining balance (wallet/gift)",
      currency: "xof",
    });

    expect(db.inserts.payment_transactions[0]).toMatchObject({
      currency: "XOF",
      amount: 150,
    });
    const payment = db.inserts.finance_transactions.find(
      (row) => row.transaction_type === "payment",
    );
    const earnings = db.inserts.finance_transactions.find(
      (row) => row.transaction_type === "provider_earnings",
    );
    const wallet = db.inserts.finance_transactions.find(
      (row) => row.transaction_type === "wallet_payment",
    );
    expect(payment).toMatchObject({ currency: "XOF", commission: 15, amount: 150 });
    expect(earnings).toMatchObject({ currency: "XOF", amount: 135 });
    expect(wallet).toMatchObject({ currency: "XOF", amount: 150 });
  });
});
