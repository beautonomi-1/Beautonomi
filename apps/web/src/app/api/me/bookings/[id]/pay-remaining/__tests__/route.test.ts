import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const BOOKING_ID = "11111111-1111-4111-8111-111111111111";
const PROVIDER_ID = "22222222-2222-4222-8222-222222222222";
const TENANT_ID = "33333333-3333-4333-8333-333333333333";

const mockRequireRoleInApi = vi.fn();
const mockGetSupabaseServer = vi.fn();
const mockGetSupabaseAdmin = vi.fn();
const mockResolvePaymentTenantForBookingRequest = vi.fn();
const mockGetTenantRegionConfig = vi.fn();
const mockApplyCollectibleGiftAndWallet = vi.fn();
const mockRecordCollectibleSettlementLedger = vi.fn();
const mockCompleteWalletGiftSyntheticPayments = vi.fn();
const mockSyncBookingAfterPaystackSuccess = vi.fn();
const mockRollbackCollectibleSplitLeg = vi.fn();
const mockInitializeOnlinePayment = vi.fn();
const mockGenerateTransactionReference = vi.fn();

vi.mock("@/lib/supabase/api-helpers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/supabase/api-helpers")>();
  return {
    ...actual,
    requireRoleInApi: (...args: unknown[]) => mockRequireRoleInApi(...args),
  };
});

vi.mock("@/lib/supabase/server", () => ({
  getSupabaseServer: (...args: unknown[]) => mockGetSupabaseServer(...args),
}));

vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => mockGetSupabaseAdmin(),
}));

vi.mock("@/lib/bookings/resolve-payment-tenant", () => ({
  resolvePaymentTenantForBookingRequest: (...args: unknown[]) =>
    mockResolvePaymentTenantForBookingRequest(...args),
}));

vi.mock("@/lib/regions/config", () => ({
  getTenantRegionConfig: (...args: unknown[]) => mockGetTenantRegionConfig(...args),
}));

vi.mock("@/lib/bookings/apply-collectible-gift-wallet", () => ({
  applyCollectibleGiftAndWallet: (...args: unknown[]) => mockApplyCollectibleGiftAndWallet(...args),
}));

vi.mock("@/lib/bookings/record-collectible-settlement-ledger", () => ({
  recordCollectibleSettlementLedger: (...args: unknown[]) =>
    mockRecordCollectibleSettlementLedger(...args),
}));

vi.mock("@/lib/bookings/ensure-wallet-gift-booking-payments", () => ({
  completeWalletGiftSyntheticPayments: (...args: unknown[]) =>
    mockCompleteWalletGiftSyntheticPayments(...args),
  sumPendingWalletGiftBookingPayments: vi.fn(async () => 0),
}));

vi.mock("@/lib/bookings/sync-booking-after-paystack-success", () => ({
  syncBookingAfterPaystackSuccess: (...args: unknown[]) => mockSyncBookingAfterPaystackSuccess(...args),
}));

vi.mock("@/lib/bookings/rollback-collectible-split-leg", () => ({
  rollbackCollectibleSplitLeg: (...args: unknown[]) => mockRollbackCollectibleSplitLeg(...args),
}));

vi.mock("@/lib/payments/online-payment", () => ({
  initializeOnlinePayment: (...args: unknown[]) => mockInitializeOnlinePayment(...args),
  isOnlineCardEnabledForTenant: vi.fn(async () => true),
}));

vi.mock("@/lib/payments/paystack", () => ({
  convertToSmallestUnit: (amount: number) => Math.round(amount * 100),
  generateTransactionReference: (...args: unknown[]) => mockGenerateTransactionReference(...args),
}));

vi.mock("@/lib/payments/provider-checkout-methods", () => ({
  getEffectiveCheckoutMethods: vi.fn(async () => ({
    online: true,
    cash: true,
    giftCard: true,
    wallet: true,
  })),
}));

function bookingRow(overrides: Record<string, unknown> = {}) {
  return {
    id: BOOKING_ID,
    customer_id: "user-1",
    provider_id: PROVIDER_ID,
    total_amount: 1000,
    total_paid: 300,
    total_refunded: 0,
    wallet_amount: 0,
    gift_card_amount: 0,
    payment_status: "partially_paid",
    currency: "ZAR",
    booking_number: "BN-001",
    ref_number: null,
    status: "confirmed",
    tenant_id: TENANT_ID,
    additional_charges: [],
    ...overrides,
  };
}

let currentPayRemainingBooking: ReturnType<typeof bookingRow> | null = null;

function makeSupabaseMock(booking: ReturnType<typeof bookingRow> | null) {
  currentPayRemainingBooking = booking;
  return {
    from: vi.fn((table: string) => {
      if (table === "bookings") {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              eq: vi.fn(() => ({
                single: vi.fn(async () =>
                  booking
                    ? { data: booking, error: null }
                    : { data: null, error: { message: "not found" } },
                ),
              })),
            })),
          })),
        };
      }
      if (table === "users") {
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              single: vi.fn(async () => ({
                data: { email: "customer@example.com", full_name: "Test User" },
                error: null,
              })),
            })),
          })),
        };
      }
      throw new Error(`Unexpected table: ${table}`);
    }),
    rpc: vi.fn(async () => ({ data: true, error: null })),
  };
}

const adminInserts: Array<{ table: string; row: Record<string, unknown> }> = [];

const DEFAULT_PROVIDER_ROW = {
  tips_enabled: true,
  tip_presets: [10, 15, 20, 25],
};

function makeAdminMock(
  providerRow: Record<string, unknown> | null = DEFAULT_PROVIDER_ROW,
  bookingForFeeClear: Record<string, unknown> | null = null,
) {
  const clearRow =
    bookingForFeeClear ??
    ({
      id: BOOKING_ID,
      booking_source: "online",
      total_amount: 1000,
      total_paid: 300,
      payment_status: "partially_paid",
      platform_fee_amount: 0,
      service_fee_amount: 0,
    } as Record<string, unknown>);

  return {
    from: vi.fn((table: string) => {
      if (table === "booking_payments") {
        const result = { data: [], error: null };
        const chain: {
          eq: () => typeof chain;
          in: () => Promise<typeof result>;
          then: Promise<typeof result>["then"];
        } = {
          eq: () => chain,
          in: () => Promise.resolve(result),
          then: (resolve, reject) => Promise.resolve(result).then(resolve, reject),
        };
        return {
          select: vi.fn(() => chain),
        };
      }
      if (table === "bookings") {
        return {
          insert: vi.fn(async (row: Record<string, unknown>) => {
            adminInserts.push({ table, row });
            return { error: null };
          }),
          select: vi.fn(() => ({
            eq: vi.fn((col: string) => {
              if (col === "id") {
                return {
                  eq: vi.fn(() => ({
                    maybeSingle: vi.fn(async () => ({ data: clearRow, error: null })),
                    single: vi.fn(async () => ({
                      data: currentPayRemainingBooking,
                      error: currentPayRemainingBooking ? null : { message: "not found" },
                    })),
                  })),
                  maybeSingle: vi.fn(async () => ({
                    data: { payment_reference: null },
                    error: null,
                  })),
                };
              }
              return {
                maybeSingle: vi.fn(async () => ({ data: null, error: null })),
              };
            }),
          })),
          update: vi.fn(() => ({
            eq: vi.fn(() => ({
              select: vi.fn(() => ({
                maybeSingle: vi.fn(async () => ({ data: clearRow, error: null })),
              })),
            })),
          })),
        };
      }
      return {
        insert: vi.fn(async (row: Record<string, unknown>) => {
          adminInserts.push({ table, row });
          return { error: null };
        }),
        select: vi.fn(() => ({
          eq: vi.fn(() => ({
            maybeSingle: vi.fn(async () => ({
              data: table === "providers" ? providerRow : null,
              error: null,
            })),
          })),
        })),
        update: vi.fn(() => ({
          eq: vi.fn(async () => ({ error: null })),
        })),
      };
    }),
    rpc: vi.fn(async () => ({ data: true, error: null })),
  };
}

type PayRemainingPost = typeof import("../route").POST;
type PayRemainingGet = typeof import("../route").GET;

let POST: PayRemainingPost;
let GET: PayRemainingGet;

describe("GET /api/me/bookings/[id]/pay-remaining", () => {
  beforeAll(async () => {
    ({ GET } = await import("../route"));
  }, 90_000);

  beforeEach(() => {
    vi.clearAllMocks();
    mockRequireRoleInApi.mockResolvedValue({ user: { id: "user-1", role: "customer" } });
    mockGetSupabaseAdmin.mockReturnValue(makeAdminMock());
    mockGetSupabaseServer.mockResolvedValue(makeSupabaseMock(bookingRow()));
  });

  it("returns normalized tip_presets on preview", async () => {
    mockGetSupabaseAdmin.mockReturnValue(
      makeAdminMock({ tips_enabled: true, tip_presets: [25, 10, 15] }),
    );

    const req = new NextRequest(`http://localhost/api/me/bookings/${BOOKING_ID}/pay-remaining`);
    const res = await GET(req, { params: Promise.resolve({ id: BOOKING_ID }) });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body?.data?.tip_presets).toEqual([10, 15, 25]);
    expect(body?.data?.tips_enabled).toBe(true);
  });

  it("returns deposit_due and deposit_due_at for an unpaid deposit hold", async () => {
    mockGetSupabaseServer.mockResolvedValue(
      makeSupabaseMock(
        bookingRow({
          total_paid: 0,
          payment_status: "pending",
          status: "pending",
          payment_option: "deposit",
          deposit_required: true,
          deposit_amount: 200,
          deposit_due_at: "2026-12-25T10:00:00.000Z",
        }),
      ),
    );

    const req = new NextRequest(`http://localhost/api/me/bookings/${BOOKING_ID}/pay-remaining`);
    const res = await GET(req, { params: Promise.resolve({ id: BOOKING_ID }) });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body?.data?.deposit_due).toBe(200);
    expect(body?.data?.deposit_due_at).toBe("2026-12-25T10:00:00.000Z");
    expect(body?.data?.remaining_balance).toBe(1000);
    expect(body?.data?.balance_after_deposit).toBe(800);
  });
});

describe("POST /api/me/bookings/[id]/pay-remaining", () => {
  beforeAll(async () => {
    ({ POST } = await import("../route"));
  }, 90_000);

  beforeEach(() => {
    vi.clearAllMocks();
    adminInserts.length = 0;
    mockRequireRoleInApi.mockResolvedValue({ user: { id: "user-1", role: "customer" } });
    mockResolvePaymentTenantForBookingRequest.mockResolvedValue({
      ok: true,
      paymentTenantId: TENANT_ID,
    });
    mockGetTenantRegionConfig.mockResolvedValue({ defaultCurrency: "ZAR" });
    mockGenerateTransactionReference.mockReturnValue("remaining_test_ref");
    mockGetSupabaseAdmin.mockReturnValue(makeAdminMock());
    mockCompleteWalletGiftSyntheticPayments.mockResolvedValue(undefined);
    mockSyncBookingAfterPaystackSuccess.mockResolvedValue({ ok: true });
    mockRecordCollectibleSettlementLedger.mockResolvedValue(undefined);
    mockRollbackCollectibleSplitLeg.mockResolvedValue(undefined);
  });

  it("happy path: Paystack-only for full remaining balance (no split)", async () => {
    mockGetSupabaseServer.mockResolvedValue(makeSupabaseMock(bookingRow()));
    mockInitializeOnlinePayment.mockResolvedValue({
      authorizationUrl: "https://checkout.paystack.com/abc",
      accessCode: "access_abc",
      provider: "paystack",
    });

    const req = new NextRequest(`http://localhost/api/me/bookings/${BOOKING_ID}/pay-remaining`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    const res = await POST(req, { params: Promise.resolve({ id: BOOKING_ID }) });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body?.data?.fully_settled).toBe(false);
    expect(body?.data?.authorization_url).toBe("https://checkout.paystack.com/abc");
    expect(body?.data?.paystack_amount).toBe(700);
    expect(body?.data?.wallet_amount_applied).toBe(0);
    expect(mockApplyCollectibleGiftAndWallet).not.toHaveBeenCalled();
    expect(mockInitializeOnlinePayment).toHaveBeenCalledWith(
      expect.objectContaining({
        amountInSmallestUnit: 70_000,
        metadata: expect.objectContaining({
          payment_type: "booking_remaining",
          booking_id: BOOKING_ID,
          wallet_amount_applied: 0,
          gift_card_amount_applied: 0,
        }),
      }),
    );
  });

  it("happy path: wallet partial + Paystack remainder", async () => {
    mockGetSupabaseServer.mockResolvedValue(makeSupabaseMock(bookingRow()));
    mockApplyCollectibleGiftAndWallet.mockResolvedValue({
      ok: true,
      walletAmountApplied: 200,
      giftCardAmountApplied: 0,
      giftCardId: null,
      paystackAmount: 500,
      warnings: [],
      fullySettled: false,
    });
    mockInitializeOnlinePayment.mockResolvedValue({
      authorizationUrl: "https://checkout.paystack.com/split",
      accessCode: "access_split",
      provider: "paystack",
    });

    const req = new NextRequest(`http://localhost/api/me/bookings/${BOOKING_ID}/pay-remaining`, {
      method: "POST",
      body: JSON.stringify({ use_wallet: true }),
    });
    const res = await POST(req, { params: Promise.resolve({ id: BOOKING_ID }) });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body?.data?.fully_settled).toBe(false);
    expect(body?.data?.wallet_amount_applied).toBe(200);
    expect(body?.data?.paystack_amount).toBe(500);
    expect(mockApplyCollectibleGiftAndWallet).toHaveBeenCalledWith(
      expect.objectContaining({
        collectibleAmount: 700,
        useWallet: true,
        paymentLegSuffix: ":remaining:remaining_test_ref",
      }),
    );
    expect(mockInitializeOnlinePayment).toHaveBeenCalledWith(
      expect.objectContaining({
        amountInSmallestUnit: 50_000,
        metadata: expect.objectContaining({
          wallet_amount_applied: 200,
          gift_card_amount_applied: 0,
        }),
      }),
    );
    expect(mockRecordCollectibleSettlementLedger).not.toHaveBeenCalled();
  });

  it("happy path: gift + wallet fully settle remaining (no Paystack)", async () => {
    mockGetSupabaseServer.mockResolvedValue(makeSupabaseMock(bookingRow()));
    mockApplyCollectibleGiftAndWallet.mockResolvedValue({
      ok: true,
      walletAmountApplied: 150,
      giftCardAmountApplied: 550,
      giftCardId: "gc-1",
      paystackAmount: 0,
      warnings: [],
      fullySettled: true,
    });

    const req = new NextRequest(`http://localhost/api/me/bookings/${BOOKING_ID}/pay-remaining`, {
      method: "POST",
      body: JSON.stringify({ use_wallet: true, gift_card_code: "GIFT550" }),
    });
    const res = await POST(req, { params: Promise.resolve({ id: BOOKING_ID }) });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body?.data?.fully_settled).toBe(true);
    expect(body?.data?.authorization_url).toBe("");
    expect(body?.data?.paystack_amount).toBe(0);
    expect(body?.data?.wallet_amount_applied).toBe(150);
    expect(body?.data?.gift_card_amount_applied).toBe(550);
    expect(mockInitializeOnlinePayment).not.toHaveBeenCalled();
    expect(mockRecordCollectibleSettlementLedger).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        bookingId: BOOKING_ID,
        collectibleAmount: 700,
        walletAmountApplied: 150,
        giftCardAmountApplied: 550,
        idempotencyReference: "remaining_test_ref",
      }),
    );
    expect(mockCompleteWalletGiftSyntheticPayments).toHaveBeenCalled();
    expect(mockSyncBookingAfterPaystackSuccess).toHaveBeenCalled();
  });

  function payRemainingRequest(body: Record<string, unknown>) {
    return new NextRequest(`http://localhost/api/me/bookings/${BOOKING_ID}/pay-remaining`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  it("adds the tip to the gateway amount and records it in metadata", async () => {
    mockGetSupabaseServer.mockResolvedValue(makeSupabaseMock(bookingRow()));
    mockInitializeOnlinePayment.mockResolvedValue({
      authorizationUrl: "https://checkout.paystack.com/tip",
      accessCode: "access_tip",
      provider: "paystack",
    });

    const res = await POST(payRemainingRequest({ tip_amount: 50 }), {
      params: Promise.resolve({ id: BOOKING_ID }),
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body?.data?.paystack_amount).toBe(750);
    expect(mockInitializeOnlinePayment).toHaveBeenCalledWith(
      expect.objectContaining({
        amountInSmallestUnit: 75_000,
        metadata: expect.objectContaining({ tip_amount: 50, balance_amount: 700 }),
      }),
    );
    const pendingRows = adminInserts.filter((i) => i.table === "payments");
    expect(pendingRows).toHaveLength(1);
    expect(pendingRows[0].row).toMatchObject({
      booking_id: BOOKING_ID,
      amount: 750,
      status: "pending",
      payment_provider: "paystack",
      payment_provider_transaction_id: "remaining_test_ref",
      metadata: expect.objectContaining({ type: "booking_remaining", tip_amount: 50 }),
    });
  });

  it("rejects a tip with TIPS_DISABLED when the provider has tips off", async () => {
    mockGetSupabaseServer.mockResolvedValue(makeSupabaseMock(bookingRow()));
    mockGetSupabaseAdmin.mockReturnValue(makeAdminMock({ tips_enabled: false }));

    const res = await POST(payRemainingRequest({ tip_amount: 20 }), {
      params: Promise.resolve({ id: BOOKING_ID }),
    });
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body?.error?.code).toBe("TIPS_DISABLED");
    expect(mockInitializeOnlinePayment).not.toHaveBeenCalled();
  });

  it("rejects a tip larger than the service base", async () => {
    mockGetSupabaseServer.mockResolvedValue(makeSupabaseMock(bookingRow()));

    const res = await POST(payRemainingRequest({ tip_amount: 5000 }), {
      params: Promise.resolve({ id: BOOKING_ID }),
    });
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body?.error?.code).toBe("VALIDATION_ERROR");
  });

  it("charges only the tip online when wallet and gift cover the balance", async () => {
    mockGetSupabaseServer.mockResolvedValue(makeSupabaseMock(bookingRow()));
    mockApplyCollectibleGiftAndWallet.mockResolvedValue({
      ok: true,
      walletAmountApplied: 700,
      giftCardAmountApplied: 0,
      giftCardId: null,
      paystackAmount: 0,
      warnings: [],
      fullySettled: true,
    });
    mockInitializeOnlinePayment.mockResolvedValue({
      authorizationUrl: "https://checkout.paystack.com/tip-only",
      accessCode: "access_tip_only",
      provider: "paystack",
    });

    const res = await POST(payRemainingRequest({ use_wallet: true, tip_amount: 30 }), {
      params: Promise.resolve({ id: BOOKING_ID }),
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body?.data?.fully_settled).toBe(false);
    expect(body?.data?.paystack_amount).toBe(30);
    expect(mockRecordCollectibleSettlementLedger).not.toHaveBeenCalled();
    expect(mockInitializeOnlinePayment).toHaveBeenCalledWith(
      expect.objectContaining({
        amountInSmallestUnit: 3_000,
        metadata: expect.objectContaining({
          wallet_amount_applied: 700,
          tip_amount: 30,
        }),
      }),
    );
  });

  it("charges only the deposit when amount_type is deposit", async () => {
    mockGetSupabaseServer.mockResolvedValue(
      makeSupabaseMock(
        bookingRow({
          total_paid: 0,
          payment_status: "pending",
          status: "pending",
          payment_option: "deposit",
          deposit_required: true,
          deposit_amount: 200,
          deposit_due_at: "2026-12-25T10:00:00.000Z",
        }),
      ),
    );
    mockInitializeOnlinePayment.mockResolvedValue({
      authorizationUrl: "https://checkout.paystack.com/deposit",
      accessCode: "access_deposit",
      provider: "paystack",
    });

    const req = new NextRequest(`http://localhost/api/me/bookings/${BOOKING_ID}/pay-remaining`, {
      method: "POST",
      body: JSON.stringify({ amount_type: "deposit" }),
    });
    const res = await POST(req, { params: Promise.resolve({ id: BOOKING_ID }) });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body?.data?.paystack_amount).toBe(200);
    expect(mockInitializeOnlinePayment).toHaveBeenCalledWith(
      expect.objectContaining({
        amountInSmallestUnit: 20_000,
        metadata: expect.objectContaining({
          amount_type: "deposit",
        }),
      }),
    );
  });

  it("ignores a tip on a deposit payment so the charge stays deposit-only", async () => {
    mockGetSupabaseServer.mockResolvedValue(
      makeSupabaseMock(
        bookingRow({
          total_paid: 0,
          payment_status: "pending",
          status: "pending",
          payment_option: "deposit",
          deposit_required: true,
          deposit_amount: 200,
          deposit_due_at: "2026-12-25T10:00:00.000Z",
        }),
      ),
    );
    mockInitializeOnlinePayment.mockResolvedValue({
      authorizationUrl: "https://checkout.paystack.com/deposit-tip",
      accessCode: "access_deposit_tip",
      provider: "paystack",
    });

    const res = await POST(
      payRemainingRequest({ amount_type: "deposit", tip_amount: 50 }),
      { params: Promise.resolve({ id: BOOKING_ID }) },
    );
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body?.data?.paystack_amount).toBe(200);
    expect(mockInitializeOnlinePayment).toHaveBeenCalledWith(
      expect.objectContaining({
        amountInSmallestUnit: 20_000,
        metadata: expect.objectContaining({
          amount_type: "deposit",
          tip_amount: 0,
        }),
      }),
    );
  });

  it("defaults an unpaid hold with no amount_type to the deposit", async () => {
    mockGetSupabaseServer.mockResolvedValue(
      makeSupabaseMock(
        bookingRow({
          total_paid: 0,
          payment_status: "pending",
          status: "pending",
          payment_option: "deposit",
          deposit_required: true,
          deposit_amount: 200,
          deposit_due_at: "2026-12-25T10:00:00.000Z",
        }),
      ),
    );
    mockInitializeOnlinePayment.mockResolvedValue({
      authorizationUrl: "https://checkout.paystack.com/deposit-default",
      accessCode: "access_deposit_default",
      provider: "paystack",
    });

    const res = await POST(payRemainingRequest({}), {
      params: Promise.resolve({ id: BOOKING_ID }),
    });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body?.data?.paystack_amount).toBe(200);
  });

  it("returns NO_REMAINING_BALANCE when outstanding is zero", async () => {
    mockGetSupabaseServer.mockResolvedValue(
      makeSupabaseMock(
        bookingRow({
          total_paid: 1000,
          payment_status: "paid",
        }),
      ),
    );

    const req = new NextRequest(`http://localhost/api/me/bookings/${BOOKING_ID}/pay-remaining`, {
      method: "POST",
      body: JSON.stringify({ use_wallet: true }),
    });
    const res = await POST(req, { params: Promise.resolve({ id: BOOKING_ID }) });
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body?.error?.code).toBe("NO_REMAINING_BALANCE");
  });
});
