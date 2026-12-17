import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordProductOrderPayment } from "../record-product-order-payment";
import { isFeatureEnabledServer } from "@/lib/server/feature-flags";

vi.mock("@/lib/finance/resolve-tenant-id-for-ledger", () => ({
  resolveTenantIdForFinanceLedger: vi.fn().mockResolvedValue("tenant-1"),
}));

vi.mock("@/lib/orders/product-order-lifecycle", () => ({
  clearCustomerCartForProvider: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/orders/ensure-package-entitlements-from-product-order", () => ({
  ensurePackageEntitlementsFromProductOrder: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/orders/shipping", () => ({
  bookShippingForOrder: vi.fn().mockResolvedValue({ ok: true, skipped: "no_shipping_preference" }),
}));

vi.mock("@/lib/utils/logger", () => ({
  logger: {
    error: vi.fn(),
  },
}));

vi.mock("@/lib/analytics/amplitude/track-product-order-paid-server", () => ({
  trackProductOrderPaidServer: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/integrations/slack/ops-triggers", () => ({
  slackNotifyProductOrderLedgerIncomplete: vi.fn(),
}));

vi.mock("@sentry/nextjs", () => ({
  startSpan: (_opts: unknown, fn: () => unknown) => fn(),
  captureMessage: vi.fn(),
}));

vi.mock("@/lib/server/feature-flags", () => ({
  isFeatureEnabledServer: vi.fn().mockResolvedValue(true),
}));

type Row = Record<string, unknown>;

function makeQuery(table: string, state: { rows: Record<string, Row[]>; inserts: Record<string, Row[][]>; updates: Record<string, Row[]> }) {
  const filters: Array<{ key: string; value: unknown; op: "eq" | "ilike" | "is" | "in" | "json" }> = [];
  const applyFilters = (rows: Row[]) =>
    rows.filter((row) =>
      filters.every((filter) => {
        if (filter.op === "ilike") {
          const needle = String(filter.value).replaceAll("%", "").toLowerCase();
          return String(row[filter.key] ?? "").toLowerCase().includes(needle);
        }
        if (filter.op === "is") {
          return filter.value === null ? row[filter.key] == null : row[filter.key] === filter.value;
        }
        if (filter.op === "in") {
          return (filter.value as unknown[]).includes(row[filter.key]);
        }
        if (filter.op === "json" && filter.key === "metadata->>product_order_id") {
          const metadata = row.metadata as { product_order_id?: string } | undefined;
          return metadata?.product_order_id === filter.value;
        }
        return row[filter.key] === filter.value;
      }),
    );

  const query = {
    select: vi.fn(() => query),
    eq(key: string, value: unknown) {
      filters.push({ key, value, op: "eq" });
      return query;
    },
    in(key: string, value: unknown[]) {
      filters.push({ key, value, op: "in" });
      return query;
    },
    is(key: string, value: unknown) {
      filters.push({ key, value, op: "is" });
      return query;
    },
    ilike(key: string, value: unknown) {
      filters.push({ key, value, op: "ilike" });
      return query;
    },
    filter(key: string, _op: string, value: unknown) {
      filters.push({ key, value, op: "json" });
      return query;
    },
    limit: vi.fn(() => query),
    maybeSingle: vi.fn(async () => ({
      data: applyFilters(state.rows[table] ?? [])[0] ?? null,
      error: null,
    })),
    update(payload: Row) {
      state.updates[table] = [...(state.updates[table] ?? []), payload];
      const updateFilters: Array<{ key: string; value: unknown; op: "eq" | "neq" }> = [];
      const updateChain = {
        eq: vi.fn((key: string, value: unknown) => {
          updateFilters.push({ key, value, op: "eq" });
          return updateChain;
        }),
        neq: vi.fn((key: string, value: unknown) => {
          updateFilters.push({ key, value, op: "neq" });
          return updateChain;
        }),
        select: vi.fn(async () => {
          const rows = state.rows[table] ?? [];
          const matched = rows.filter((row) =>
            updateFilters.every((filter) =>
              filter.op === "neq" ? row[filter.key] !== filter.value : row[filter.key] === filter.value,
            ),
          );
          return {
            data: matched.length > 0 ? [{ id: matched[0].id }] : [],
            error: null,
          };
        }),
      };
      return updateChain;
    },
    insert(payload: Row | Row[]) {
      state.inserts[table] = [...(state.inserts[table] ?? []), Array.isArray(payload) ? payload : [payload]];
      return Promise.resolve({ data: null, error: null });
    },
    then(resolve: (value: { data: Row[]; error: null }) => unknown, reject?: (reason: unknown) => unknown) {
      return Promise.resolve({ data: applyFilters(state.rows[table] ?? []), error: null }).then(resolve, reject);
    },
  };
  return query;
}

function mockSupabase(rows: Record<string, Row[]>) {
  const state = { rows, inserts: {} as Record<string, Row[][]>, updates: {} as Record<string, Row[]> };
  const supabase = {
    from: vi.fn((table: string) => makeQuery(table, state)),
  };
  return { supabase: supabase as never, state };
}

const orderRow = {
  id: "order-1",
  tenant_id: "tenant-1",
  provider_id: "provider-1",
  customer_id: "customer-1",
  order_number: "BO-1",
  total_amount: 100,
  platform_fee: 10,
  payment_status: "pending",
  payment_reference: null,
  status: "pending",
};

describe("recordProductOrderPayment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("records provider-collected product payments without finance_transactions payout rows", async () => {
    const { supabase, state } = mockSupabase({
      product_orders: [orderRow],
      payment_transactions: [],
      finance_transactions: [],
    });

    const result = await recordProductOrderPayment({
      supabase,
      productOrderId: "order-1",
      reference: "cash-order-1",
      amountMajor: 100,
      source: "provider_mark_collected",
      provider: "cash",
      platformHeld: false,
    });

    expect(result).toEqual({ ok: true, duplicate: false, transitionedToPaid: true });
    expect(state.inserts.payment_transactions).toHaveLength(1);
    expect(state.inserts.finance_transactions).toBeUndefined();
  });

  it("stores a zero-decimal product payment in whole units", async () => {
    const { supabase, state } = mockSupabase({
      product_orders: [{ ...orderRow, total_amount: 150.4, platform_fee: 0, currency: "XOF" }],
      payment_transactions: [],
      finance_transactions: [],
    });

    await recordProductOrderPayment({
      supabase,
      productOrderId: "order-1",
      reference: "paystack-xof",
      amountMajor: 150.4,
      feesMajor: 0.4,
      source: "paystack_verify",
      provider: "paystack",
    });

    expect(state.inserts.payment_transactions?.[0]?.[0]).toMatchObject({
      amount: 150,
      fees: 0,
      net_amount: 150,
      currency: "XOF",
    });
    const earnings = (state.inserts.finance_transactions?.[0] ?? []).find(
      (row) => row.transaction_type === "provider_earnings",
    );
    expect(earnings).toMatchObject({ amount: 150, net: 150, currency: "XOF" });
  });

  it("carves product-order tax into a tax ledger leg when tax_amount is set", async () => {
    const { supabase, state } = mockSupabase({
      product_orders: [{ ...orderRow, tax_amount: 13.04, total_amount: 100 }],
      payment_transactions: [],
      finance_transactions: [],
    });

    await recordProductOrderPayment({
      supabase,
      productOrderId: "order-1",
      reference: "paystack-tax",
      amountMajor: 100,
      source: "paystack_verify",
      provider: "paystack",
    });

    const legs = state.inserts.finance_transactions?.[0] ?? [];
    const taxLeg = legs.find((row) => row.transaction_type === "tax");
    const earningsLeg = legs.find((row) => row.transaction_type === "provider_earnings");
    expect(taxLeg).toMatchObject({
      amount: 13.04,
      net: 0,
      metadata: { vat_source: "product_order", vat_held_for_provider: true },
    });
    expect(earningsLeg?.amount).toBe(76.96);
  });

  it("records a tax ledger leg for VAT reports even when VAT payout feature is disabled (no earnings carve)", async () => {
    vi.mocked(isFeatureEnabledServer).mockResolvedValueOnce(false);
    const { supabase, state } = mockSupabase({
      product_orders: [{ ...orderRow, tax_amount: 13.04, total_amount: 100 }],
      payment_transactions: [],
      finance_transactions: [],
    });

    await recordProductOrderPayment({
      supabase,
      productOrderId: "order-1",
      reference: "paystack-tax-flag-off",
      amountMajor: 100,
      source: "paystack_verify",
      provider: "paystack",
    });

    const legs = state.inserts.finance_transactions?.[0] ?? [];
    const taxLeg = legs.find((row) => row.transaction_type === "tax");
    const earningsLeg = legs.find((row) => row.transaction_type === "provider_earnings");
    expect(taxLeg).toMatchObject({
      amount: 13.04,
      net: 0,
      metadata: { vat_source: "product_order" },
    });
    // No carve when feature flag is off → earnings remain gross-for-provider minus platform fee.
    expect(earningsLeg?.amount).toBe(90);
  });

  it("recovers missing platform-held product ledger rows when payment transaction already exists", async () => {
    const { supabase, state } = mockSupabase({
      product_orders: [{ ...orderRow, payment_status: "paid", payment_reference: "paystack-ref" }],
      payment_transactions: [{ id: "tx-1", provider: "paystack", reference: "paystack-ref" }],
      finance_transactions: [],
    });

    const result = await recordProductOrderPayment({
      supabase,
      productOrderId: "order-1",
      reference: "paystack-ref",
      amountMajor: 100,
      feesMajor: 2,
      source: "paystack_verify",
      provider: "paystack",
    });

    expect(result).toEqual({ ok: true, duplicate: false, transitionedToPaid: false });
    expect(state.inserts.payment_transactions).toBeUndefined();
    expect(state.inserts.finance_transactions?.[0].map((row) => row.transaction_type)).toEqual([
      "payment",
      "provider_earnings",
      "platform_fee",
    ]);
    expect(state.inserts.finance_transactions?.[0].every((row) => row.product_order_id === "order-1")).toBe(true);
  });

  it("treats platform-held product payments as duplicate when product-order ledger rows already exist", async () => {
    const { supabase, state } = mockSupabase({
      product_orders: [{ ...orderRow, payment_status: "paid", payment_reference: "paystack-ref" }],
      payment_transactions: [{ id: "tx-1", provider: "paystack", reference: "paystack-ref" }],
      finance_transactions: [
        {
          id: "ledger-1",
          provider_id: "provider-1",
          product_order_id: "order-1",
          transaction_type: "provider_earnings",
          description: "legacy description without order number",
        },
      ],
    });

    const result = await recordProductOrderPayment({
      supabase,
      productOrderId: "order-1",
      reference: "paystack-ref",
      amountMajor: 100,
      feesMajor: 2,
      source: "paystack_webhook",
      provider: "paystack",
    });

    expect(result).toEqual({ ok: true, duplicate: true, transitionedToPaid: false });
    expect(state.inserts.finance_transactions).toBeUndefined();
  });

  it("does not throw after paid flip when finance insert fails (ledgerIncomplete)", async () => {
    const state = {
      rows: {
        product_orders: [orderRow],
        payment_transactions: [],
        finance_transactions: [],
      } as Record<string, Row[]>,
      inserts: {} as Record<string, Row[][]>,
      updates: {} as Record<string, Row[]>,
    };

    const supabase = {
      from: vi.fn((table: string) => {
        const filters: Array<{ key: string; value: unknown; op?: string }> = [];
        const applyFilters = (rows: Row[]) =>
          rows.filter((row) =>
            filters.every((f) => {
              if (f.op === "is") return f.value === null ? row[f.key] == null : row[f.key] === f.value;
              if (f.op === "in") return (f.value as unknown[]).includes(row[f.key]);
              if (f.op === "ilike") {
                const needle = String(f.value).replaceAll("%", "").toLowerCase();
                return String(row[f.key] ?? "").toLowerCase().includes(needle);
              }
              return row[f.key] === f.value;
            }),
          );
        const query = {
          select: vi.fn(() => query),
          eq(key: string, value: unknown) {
            filters.push({ key, value, op: "eq" });
            return query;
          },
          in(key: string, value: unknown[]) {
            filters.push({ key, value, op: "in" });
            return query;
          },
          is(key: string, value: unknown) {
            filters.push({ key, value, op: "is" });
            return query;
          },
          ilike(key: string, value: unknown) {
            filters.push({ key, value, op: "ilike" });
            return query;
          },
          filter() {
            return query;
          },
          limit: vi.fn(() => query),
          maybeSingle: vi.fn(async () => ({
            data: applyFilters(state.rows[table] ?? [])[0] ?? null,
            error: null,
          })),
          update(payload: Row) {
            state.updates[table] = [...(state.updates[table] ?? []), payload];
            const updateFilters: Array<{ key: string; value: unknown; op: "eq" | "neq" }> = [];
            const updateChain = {
              eq: vi.fn((key: string, value: unknown) => {
                updateFilters.push({ key, value, op: "eq" });
                return updateChain;
              }),
              neq: vi.fn((key: string, value: unknown) => {
                updateFilters.push({ key, value, op: "neq" });
                return updateChain;
              }),
              select: vi.fn(async () => {
                const rows = state.rows[table] ?? [];
                const matched = rows.filter((row) =>
                  updateFilters.every((filter) =>
                    filter.op === "neq" ? row[filter.key] !== filter.value : row[filter.key] === filter.value,
                  ),
                );
                return {
                  data: matched.length > 0 ? [{ id: matched[0].id }] : [],
                  error: null,
                };
              }),
            };
            return updateChain;
          },
          insert(payload: Row | Row[]) {
            if (table === "finance_transactions") {
              return Promise.resolve({ data: null, error: { message: "finance down", code: "XX000" } });
            }
            state.inserts[table] = [
              ...(state.inserts[table] ?? []),
              Array.isArray(payload) ? payload : [payload],
            ];
            return Promise.resolve({ data: null, error: null });
          },
          then(resolve: (value: { data: Row[]; error: null }) => unknown, reject?: (reason: unknown) => unknown) {
            return Promise.resolve({ data: applyFilters(state.rows[table] ?? []), error: null }).then(
              resolve,
              reject,
            );
          },
        };
        return query;
      }),
    };

    const result = await recordProductOrderPayment({
      supabase: supabase as never,
      productOrderId: "order-1",
      reference: "wallet_product_order_order-1",
      amountMajor: 100,
      source: "wallet_checkout",
      provider: "wallet",
    });

    expect(result.ok).toBe(true);
    expect(result.transitionedToPaid).toBe(true);
    expect(result.ledgerIncomplete).toBe(true);
    expect(state.updates.product_orders?.[0]).toMatchObject({ payment_status: "paid" });
  });

  it("stamps paycloud provider-collected attribution on the product order", async () => {
    const { supabase, state } = mockSupabase({
      product_orders: [orderRow],
      payment_transactions: [],
      finance_transactions: [],
    });

    await recordProductOrderPayment({
      supabase,
      productOrderId: "order-1",
      reference: "pc-order-1",
      amountMajor: 100,
      source: "paycloud_terminal",
      provider: "paycloud",
      platformHeld: false,
    });

    expect(state.updates.product_orders?.[0]).toMatchObject({
      payment_method: "paycloud",
      payment_reference: "pc-order-1",
    });
    expect(state.updates.product_orders?.[0]).not.toHaveProperty("payment_provider");
    expect(state.inserts.finance_transactions).toBeUndefined();
  });

  it("inserts only missing platform-held legs on backfill", async () => {
    const { supabase, state } = mockSupabase({
      product_orders: [
        {
          ...orderRow,
          payment_status: "paid",
          payment_reference: "wallet_product_order_order-1",
          paid_at: "2026-07-22T12:00:00.000Z",
        },
      ],
      payment_transactions: [{ id: "tx-1", provider: "wallet", reference: "wallet_product_order_order-1" }],
      finance_transactions: [
        {
          id: "leg-pay",
          provider_id: "provider-1",
          product_order_id: "order-1",
          transaction_type: "payment",
        },
      ],
    });

    const result = await recordProductOrderPayment({
      supabase,
      productOrderId: "order-1",
      reference: "wallet_product_order_order-1",
      amountMajor: 100,
      source: "wallet_checkout",
      provider: "wallet",
      skipSideEffects: true,
    });

    expect(result.ok).toBe(true);
    const inserted = state.inserts.finance_transactions?.[0] ?? [];
    expect(inserted.map((r) => r.transaction_type)).toEqual(["provider_earnings", "platform_fee"]);
    expect(inserted.every((r) => r.created_at === "2026-07-22T12:00:00.000Z")).toBe(true);
  });

  it("does not revive cancelled product orders when payment_status is not pending", async () => {
    const { supabase, state } = mockSupabase({
      product_orders: [{ ...orderRow, payment_status: "failed", status: "cancelled" }],
      payment_transactions: [],
      finance_transactions: [],
    });

    const result = await recordProductOrderPayment({
      supabase,
      productOrderId: "order-1",
      reference: "paystack-late-success",
      amountMajor: 100,
      source: "paystack_webhook",
      provider: "paystack",
    });

    expect(result).toEqual({ ok: false, duplicate: false, transitionedToPaid: false });
    expect(state.inserts.payment_transactions).toBeUndefined();
  });

  it("rejects self-cancelled orders even when payment_status is still pending", async () => {
    const { supabase, state } = mockSupabase({
      product_orders: [{ ...orderRow, payment_status: "pending", status: "cancelled" }],
      payment_transactions: [],
      finance_transactions: [],
    });

    const result = await recordProductOrderPayment({
      supabase,
      productOrderId: "order-1",
      reference: "paystack-after-cancel",
      amountMajor: 100,
      source: "paystack_verify",
      provider: "paystack",
    });

    expect(result).toEqual({ ok: false, duplicate: false, transitionedToPaid: false });
    expect(state.inserts.payment_transactions).toBeUndefined();
  });

  it("ledgers Flutterwave product orders as platform-held payoutable earnings", async () => {
    const { supabase, state } = mockSupabase({
      product_orders: [orderRow],
      payment_transactions: [],
      finance_transactions: [],
    });

    const result = await recordProductOrderPayment({
      supabase,
      productOrderId: "order-1",
      reference: "flw-ref",
      amountMajor: 100,
      feesMajor: 2,
      source: "flutterwave_webhook",
      provider: "flutterwave",
    });

    expect(result.ok).toBe(true);
    const earnings = (state.inserts.finance_transactions?.[0] ?? []).find(
      (row) => row.transaction_type === "provider_earnings",
    );
    expect(earnings?.net).toBe(90);
  });

  it("ledgers only the wallet slice when the rest was collected in cash", async () => {
    const { supabase, state } = mockSupabase({
      product_orders: [{ ...orderRow, platform_fee: 0, wallet_amount: 40, total_amount: 100 }],
      payment_transactions: [],
      finance_transactions: [],
    });

    const result = await recordProductOrderPayment({
      supabase,
      productOrderId: "order-1",
      reference: "cash-split",
      amountMajor: 60,
      source: "provider_mark_collected",
      provider: "cash",
      platformHeld: false,
    });

    expect(result.ok).toBe(true);
    const rows = state.inserts.finance_transactions?.[0] ?? [];
    expect(rows.find((row) => row.transaction_type === "provider_earnings")?.net).toBe(40);
    expect(rows.some((row) => row.transaction_type === "platform_fee")).toBe(false);
  });

  it("does not mark a wallet and gift order paid when the gift is not captured", async () => {
    const { supabase, state } = mockSupabase({
      product_orders: [{ ...orderRow, wallet_amount: 60, gift_card_amount: 40, total_amount: 100 }],
      payment_transactions: [],
      finance_transactions: [],
    });
    (supabase as { rpc: ReturnType<typeof vi.fn> }).rpc = vi.fn().mockResolvedValue({
      data: false,
      error: null,
    });

    const result = await recordProductOrderPayment({
      supabase,
      productOrderId: "order-1",
      reference: "wallet_product_order_order-1",
      amountMajor: 100,
      source: "wallet_checkout",
      provider: "wallet",
    });

    expect(result).toEqual({ ok: false, duplicate: false, transitionedToPaid: false });
    expect(state.inserts.payment_transactions).toBeUndefined();
    expect(state.inserts.finance_transactions).toBeUndefined();
    expect(state.updates.product_orders).toEqual(
      expect.arrayContaining([expect.objectContaining({ gift_card_amount: 0, gift_card_id: null })]),
    );
  });

  it("does not pay the provider for a gift that was not captured when the card covers the order", async () => {
    const { supabase, state } = mockSupabase({
      product_orders: [
        {
          ...orderRow,
          platform_fee: 10,
          wallet_amount: 70,
          gift_card_amount: 40,
          total_amount: 100,
        },
      ],
      payment_transactions: [],
      finance_transactions: [],
    });
    const rpc = vi.fn().mockResolvedValue({ data: false, error: null });
    (supabase as { rpc: ReturnType<typeof vi.fn> }).rpc = rpc;

    const result = await recordProductOrderPayment({
      supabase,
      productOrderId: "order-1",
      reference: "yoco-ref",
      amountMajor: 30,
      source: "yoco_terminal",
      provider: "yoco",
      platformHeld: false,
    });

    expect(result.ok).toBe(true);
    expect(result.transitionedToPaid).toBe(true);
    const rows = state.inserts.finance_transactions?.[0] ?? [];
    expect(rows.find((row) => row.transaction_type === "provider_earnings")?.net).toBe(60);
    expect(rows.find((row) => row.transaction_type === "platform_fee")?.net).toBe(10);
    expect(rpc.mock.calls.map((call) => call[0])).toEqual([
      "capture_gift_card_redemption_for_order",
      "void_gift_card_redemption_for_order",
    ]);
  });

  it("leaves the order unpaid when a failed gift capture cannot be released", async () => {
    const { supabase, state } = mockSupabase({
      product_orders: [
        {
          ...orderRow,
          platform_fee: 10,
          wallet_amount: 70,
          gift_card_amount: 40,
          total_amount: 100,
        },
      ],
      payment_transactions: [],
      finance_transactions: [],
    });
    const rpc = vi.fn().mockResolvedValue({ data: null, error: { message: "unavailable" } });
    (supabase as { rpc: ReturnType<typeof vi.fn> }).rpc = rpc;

    const result = await recordProductOrderPayment({
      supabase,
      productOrderId: "order-1",
      reference: "yoco-ref",
      amountMajor: 30,
      source: "yoco_terminal",
      provider: "yoco",
      platformHeld: false,
    });

    expect(result).toEqual({ ok: true, duplicate: false, transitionedToPaid: false });
    expect(state.inserts.finance_transactions).toBeUndefined();
    expect(state.updates.product_orders?.some((row) => row.payment_status === "paid") ?? false).toBe(false);
    expect(state.updates.product_orders?.some((row) => row.gift_card_amount === 0) ?? false).toBe(false);
    expect(state.inserts.payment_transactions?.[0]?.[0]).toMatchObject({ amount: 30, provider: "yoco" });
    expect(rpc.mock.calls.map((call) => call[0])).toEqual([
      "capture_gift_card_redemption_for_order",
      "void_gift_card_redemption_for_order",
      "void_gift_card_redemption_for_order",
    ]);
  });

  it("keeps a card payment and leaves the order unpaid when the gift is not captured", async () => {
    const { supabase, state } = mockSupabase({
      product_orders: [{ ...orderRow, gift_card_amount: 40, total_amount: 100 }],
      payment_transactions: [],
      finance_transactions: [],
    });
    (supabase as { rpc: ReturnType<typeof vi.fn> }).rpc = vi.fn().mockResolvedValue({
      data: false,
      error: null,
    });

    const result = await recordProductOrderPayment({
      supabase,
      productOrderId: "order-1",
      reference: "paystack-ref",
      amountMajor: 60,
      source: "paystack_webhook",
      provider: "paystack",
    });

    expect(result).toEqual({ ok: true, duplicate: false, transitionedToPaid: false });
    expect(state.inserts.payment_transactions?.[0]?.[0]).toMatchObject({
      amount: 60,
      provider: "paystack",
      metadata: expect.objectContaining({ gift_card_uncaptured: true, product_order_id: "order-1" }),
    });
    expect(state.inserts.finance_transactions).toBeUndefined();
    expect(state.updates.product_orders?.some((row) => row.payment_status === "paid")).toBe(false);
  });

  it("does not mark the order paid when the same card payment is recorded again", async () => {
    const { supabase, state } = mockSupabase({
      product_orders: [{ ...orderRow, gift_card_amount: 0, total_amount: 100 }],
      payment_transactions: [
        {
          id: "tx-partial",
          provider: "paystack",
          reference: "paystack-ref",
          status: "success",
          amount: 60,
          metadata: { product_order_id: "order-1" },
        },
      ],
      finance_transactions: [],
    });

    const result = await recordProductOrderPayment({
      supabase,
      productOrderId: "order-1",
      reference: "paystack-ref",
      amountMajor: 60,
      source: "paystack_webhook",
      provider: "paystack",
    });

    expect(result).toEqual({ ok: true, duplicate: false, transitionedToPaid: false });
    expect(state.inserts.finance_transactions).toBeUndefined();
    expect(state.updates.product_orders ?? []).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ payment_status: "paid" })]),
    );
  });
});
