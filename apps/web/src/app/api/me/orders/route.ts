import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import {
  requireRoleInApi,
  successResponse,
  errorResponse,
  handleApiError,
  getPaginationParams,
} from "@/lib/supabase/api-helpers";
import { resolveTenantIdWithZaFallback } from "@/lib/tenant/resolve-tenant-from-db";
import { assertTransactionalMarketAllowedForTenantId } from "@/lib/tenant/market-availability";
import { z } from "zod";
import {
  notifyProductOrderPaidIfTransitioned,
  notifyProductOrderPlacedPendingPayment,
} from "@/lib/notifications/notify-product-order-paid";
import { getPaymentFeatureFlagsForTenant } from "@/lib/subscriptions/entitlements";
import { isOnlineCardEnabledForTenant } from "@/lib/payments/online-payment";
import { getPlatformPaymentTypesForTenant } from "@/lib/payments/platform-payment-types";
import { recordProductOrderPayment } from "@/lib/orders/record-product-order-payment";
import {
  cancelStalePendingPaystackProductOrders,
  rollbackFailedProductOrderCheckout,
} from "@/lib/orders/product-order-lifecycle";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import {
  extractIdempotencyKey,
  lookupIdempotentResponse,
  rememberIdempotentResponse,
} from "@/lib/http/idempotency";
import { validateCollectionLocationForProvider } from "@/lib/orders/product-order-delivery-quote";
import {
  collectProductOrderStockIssues,
  computeProductOrderTotals,
} from "@/lib/orders/compute-product-order-totals";
import { stripCustomerProductOrderList } from "@/lib/orders/customer-order-response";
import { withProductOrderAmountStillDue } from "@/lib/payments/resolve-paystack-initialize-amount";
import { getSupabaseAdmin as getAdminForOrdersList } from "@/lib/supabase/admin";
import {
  plannedProductOrderGiftAmount,
  reserveProductOrderGiftCard,
} from "@/lib/ecommerce/product-order-gift-card";
import { roundCurrency, subtractMoney } from "@beautonomi/utils";

const createOrderSchema = z.object({
  provider_id: z.string().uuid(),
  fulfillment_type: z.enum(["collection", "delivery"]),
  delivery_address_id: z.string().uuid().optional(),
  delivery_instructions: z.string().max(500).optional(),
  collection_location_id: z.string().uuid().optional(),
  payment_method: z.enum(["paystack", "cash", "yoco", "card_on_delivery", "wallet"]).optional(),
  use_wallet: z.boolean().optional(),
  /** Promo code validated with the same rules as bookings (`validatePromoCode`). */
  promotion_code: z.string().trim().min(1).max(64).optional(),
  /** Gift card tender; `amount` defaults to "as much of the total as possible". */
  gift_card: z
    .object({
      code: z.string().trim().min(1).max(64),
      amount: z.number().positive().optional(),
    })
    .optional(),
  idempotency_key: z.string().uuid().optional(),
});

const ME_ORDERS_POST_ENDPOINT = "POST /api/me/orders";

/**
 * GET /api/me/orders
 * List customer's product orders
 */
export async function GET(request: NextRequest) {
  try {
    const { user } = await requireRoleInApi(
      ["customer", "provider_owner", "provider_staff", "superadmin"],
      request,
    );
    const supabase = await getSupabaseServer(request);
    const tenantId = await resolveTenantIdWithZaFallback(request);

    const { searchParams } = new URL(request.url);
    const { page, limit, offset } = getPaginationParams(request);
    const status = searchParams.get("status");
    const { data: tenantProviders } = await supabase
      .from("providers")
      .select("id")
      .eq("tenant_id", tenantId);
    const tenantProviderIds = (tenantProviders ?? []).map((p) => p.id);
    if (tenantProviderIds.length === 0) {
      return successResponse({
        orders: [],
        pagination: {
          page,
          limit,
          total: 0,
          totalPages: 0,
        },
      });
    }

    let query = (getSupabaseAdmin().from("product_orders") as any)
      .select(
        `
        *,
        items:product_order_items (
          id, product_name, product_image_url, quantity, unit_price, total_price
        ),
        provider:providers (
          id, business_name, slug
        ),
        collection_location:provider_locations (
          id, name, city
        ),
        delivery_address:user_addresses (
          id, city
        ),
        returns:product_return_requests (
          id, status
        )
      `,
        { count: "exact" },
      )
      .eq("customer_id", user.id)
      .in("provider_id", tenantProviderIds)
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (status) {
      const statuses = status.split(",").map((s) => s.trim()).filter(Boolean);
      query = statuses.length === 1 ? query.eq("status", statuses[0]) : query.in("status", statuses);
    }

    const { data: orders, error, count } = await query;
    if (error) throw error;

    const ordersWithDue = await withProductOrderAmountStillDue(
      getAdminForOrdersList(),
      (orders ?? []) as Array<
        {
          id: string;
          payment_status?: string | null;
          total_amount?: number | string | null;
          wallet_amount?: number | string | null;
          gift_card_amount?: number | string | null;
        } & Record<string, unknown>
      >,
    );

    return successResponse({
      orders: stripCustomerProductOrderList(ordersWithDue as Record<string, unknown>[]),
      pagination: {
        page,
        limit,
        total: count ?? 0,
        totalPages: Math.ceil((count ?? 0) / limit),
      },
    });
  } catch (err) {
    return handleApiError(err, "Failed to fetch orders");
  }
}

/**
 * POST /api/me/orders
 * Create a new product order from cart items for a specific provider.
 * Validates stock, decrements inventory, calculates totals.
 */
export async function POST(request: NextRequest) {
  try {
    const { user } = await requireRoleInApi(
      ["customer", "provider_owner", "provider_staff", "superadmin"],
      request,
    );
    const body = await request.json();
    const parsed = createOrderSchema.parse(body);
    const idempotencyKey = extractIdempotencyKey(request, body);
    if (idempotencyKey) {
      const cached = await lookupIdempotentResponse(ME_ORDERS_POST_ENDPOINT, idempotencyKey, {
        userId: user.id,
      });
      if (cached) return cached.toResponse();
    }
    const supabase = await getSupabaseServer(request);
    const tenantId = await resolveTenantIdWithZaFallback(request);
    const marketGuard = await assertTransactionalMarketAllowedForTenantId(
      request,
      getSupabaseAdmin(),
      tenantId,
    );
    if (marketGuard) return marketGuard;

    if (parsed.fulfillment_type === "delivery" && !parsed.delivery_address_id) {
      return errorResponse("Delivery address is required for delivery orders", "VALIDATION", 400);
    }
    if (parsed.fulfillment_type === "collection" && !parsed.collection_location_id) {
      return errorResponse("Collection location is required", "VALIDATION", 400);
    }
    if (parsed.fulfillment_type === "collection" && parsed.collection_location_id) {
      const locOk = await validateCollectionLocationForProvider(
        supabase,
        parsed.provider_id,
        parsed.collection_location_id,
      );
      if (!locOk) {
        return errorResponse("Invalid collection location for this provider", "VALIDATION", 400);
      }
    }

    const { data: shippingConfigRow } = await (supabase.from("provider_shipping_config") as any)
      .select("offers_delivery, offers_collection")
      .eq("provider_id", parsed.provider_id)
      .maybeSingle();
    const offersDelivery = Boolean(
      (shippingConfigRow as { offers_delivery?: boolean } | null)?.offers_delivery,
    );
    const offersCollection =
      (shippingConfigRow as { offers_collection?: boolean } | null)?.offers_collection !== false;
    if (!offersDelivery && !offersCollection) {
      return errorResponse(
        "This provider is not accepting product orders right now.",
        "FULFILLMENT_UNAVAILABLE",
        400,
      );
    }
    if (parsed.fulfillment_type === "delivery" && !offersDelivery) {
      return errorResponse("This provider does not offer delivery.", "DELIVERY_UNAVAILABLE", 400);
    }
    if (parsed.fulfillment_type === "collection" && !offersCollection) {
      return errorResponse("This provider does not offer collection.", "COLLECTION_UNAVAILABLE", 400);
    }

    const { data: providerForTenant } = await supabase
      .from("providers")
      .select("tenant_id")
      .eq("id", parsed.provider_id)
      .maybeSingle();
    const providerRow = providerForTenant as { tenant_id?: string | null } | null;
    const orderTenantId = providerRow?.tenant_id ?? null;
    if (!orderTenantId || orderTenantId !== tenantId) {
      return errorResponse("Provider not available in this market", "TENANT_MISMATCH", 404);
    }

    const paymentMethod = parsed.payment_method ?? "paystack";
    const paymentFlags = await getPaymentFeatureFlagsForTenant(orderTenantId);
    const paymentTypes = await getPlatformPaymentTypesForTenant(supabase as any, orderTenantId);
    if (paymentMethod === "paystack") {
      const onlineCardEnabled = await isOnlineCardEnabledForTenant(orderTenantId);
      if (!onlineCardEnabled) {
        return errorResponse(
          "Online card payment is currently unavailable. Please choose pay on delivery or another method.",
          "FEATURE_DISABLED",
          400
        );
      }
    }
    if ((paymentMethod === "cash" || paymentMethod === "card_on_delivery") && !paymentTypes.cash) {
      return errorResponse(
        "Pay-on-delivery is currently unavailable. Please pay online.",
        "FEATURE_DISABLED",
        400,
      );
    }
    if (parsed.use_wallet === true) {
      if (!paymentFlags.payment_wallet) {
        return errorResponse(
          "Wallet payment is currently unavailable.",
          "FEATURE_DISABLED",
          400
        );
      }
    }
    const giftCardInput = parsed.gift_card ?? null;
    if (giftCardInput) {
      const { isGiftCardsEnabledForTenant } = await import("@/lib/subscriptions/entitlements");
      const giftEnabled = await isGiftCardsEnabledForTenant(orderTenantId);
      if (!giftEnabled) {
        return errorResponse("Gift cards are currently unavailable.", "FEATURE_DISABLED", 400);
      }
    }

    // Get cart items for this provider (include product_variant when present)
    const { data: cartItems, error: cartErr } = await (supabase.from("cart_items") as any)
      .select(
        `
        id, quantity, product_variant_id,
        product:products (
          id, name, retail_price, quantity, is_active, retail_sales_enabled, track_stock_quantity,
          image_urls, tax_rate, provider_id, has_variants, weight_grams
        ),
        product_variant:product_variants (
          id, retail_price, quantity
        )
      `,
      )
      .eq("user_id", user.id)
      .eq("provider_id", parsed.provider_id);

    if (cartErr) throw cartErr;
    if (!cartItems || cartItems.length === 0) {
      return errorResponse("No cart items found for this provider", "EMPTY_CART", 400);
    }

    // Cancel stale pending Paystack orders first so their held stock is restored
    // before we validate current inventory levels.
    const adminSupabase = getSupabaseAdmin();
    await cancelStalePendingPaystackProductOrders(adminSupabase, user.id, parsed.provider_id);

    // Validate stock for all items (use variant quantity when variant).
    // Re-fetch cart items after stale order cancellation to get updated stock counts.
    const { data: freshCartItems, error: freshCartErr } = await (supabase.from("cart_items") as any)
      .select(
        `
        id, quantity, product_variant_id,
        product:products!inner (
          id, name, retail_price, is_active, retail_sales_enabled, quantity, track_stock_quantity,
          image_urls, tax_rate, provider_id, has_variants, weight_grams
        ),
        product_variant:product_variants (
          id, retail_price, quantity
        )
      `,
      )
      .eq("user_id", user.id)
      .eq("provider_id", parsed.provider_id);

    if (freshCartErr) throw freshCartErr;
    const validatedCartItems = freshCartItems || cartItems;
    if (!validatedCartItems || validatedCartItems.length === 0) {
      return errorResponse("No cart items found for this provider", "EMPTY_CART", 400);
    }

    const stockErrors = collectProductOrderStockIssues(validatedCartItems);
    if (stockErrors.length > 0) {
      return errorResponse(stockErrors.join("; "), "INSUFFICIENT_STOCK", 400);
    }

    const { isOnlineProductOrderCheckout } = await import("@/lib/orders/product-order-online-checkout");
    const isOnline = isOnlineProductOrderCheckout(parsed.payment_method);
    const totalsResult = await computeProductOrderTotals(supabase as any, {
      cartItems: validatedCartItems,
      providerId: parsed.provider_id,
      tenantId,
      customerId: user.id,
      fulfillmentType: parsed.fulfillment_type,
      deliveryAddressId: parsed.delivery_address_id ?? null,
      collectionLocationId: parsed.collection_location_id ?? null,
      promotionCode: parsed.promotion_code ?? null,
      onlineCheckout: isOnline,
    });
    if (totalsResult.ok === false) {
      return errorResponse(totalsResult.message, totalsResult.code, 400);
    }
    const {
      subtotal,
      promotionDiscount,
      taxAmount,
      deliveryFee,
      deliveryFeeType,
      deliveryDistanceKm,
      promotionId,
      promotionCode,
      platformFee,
      totalAmount,
      items: orderItems,
      taxInclusive,
      providerVatNumber,
      currency: orderCurrency,
    } = totalsResult.totals;

    // Gift card is applied first (reserved after the order row exists), then wallet,
    // then card for whatever remains — same tender order as bookings.
    let giftCardAmountPlanned = 0;
    if (giftCardInput && totalAmount > 0) {
      const code = giftCardInput.code.trim().toUpperCase();
      const { data: giftCards, error: giftLookupError } = await (adminSupabase.from("gift_cards") as any)
        .select("code, balance, currency, is_active, expires_at")
        .ilike("code", code)
        .limit(5);
      if (giftLookupError) {
        return errorResponse("Gift card could not be checked.", "GIFT_CARD_INVALID", 400);
      }
      const giftCard = (giftCards ?? []).find(
        (row: { code?: string }) => String(row.code ?? "").trim().toUpperCase() === code,
      ) as
        | { balance?: number | string; currency?: string; is_active?: boolean; expires_at?: string | null }
        | undefined;
      if (!giftCard || giftCard.is_active === false) {
        return errorResponse("Invalid gift card code", "GIFT_CARD_INVALID", 400);
      }
      if (giftCard.expires_at && new Date(giftCard.expires_at).getTime() <= Date.now()) {
        return errorResponse("Gift card has expired", "GIFT_CARD_INVALID", 400);
      }
      const cardCurrency = String(giftCard.currency || orderCurrency).toUpperCase();
      if (cardCurrency !== orderCurrency.toUpperCase()) {
        return errorResponse("Gift card currency does not match this order.", "GIFT_CARD_INVALID", 400);
      }
      giftCardAmountPlanned = plannedProductOrderGiftAmount({
        requested: giftCardInput.amount != null ? Number(giftCardInput.amount) : null,
        orderTotal: totalAmount,
        cardBalance: Number(giftCard.balance ?? 0),
        currency: orderCurrency,
      });
      if (giftCardAmountPlanned <= 0) {
        return errorResponse("This gift card has no balance left.", "GIFT_CARD_INVALID", 400);
      }
    }
    const amountAfterGift = Math.max(0, subtractMoney(totalAmount, giftCardAmountPlanned, orderCurrency));

    // Determine wallet amount to apply (debit happens after order is created so we have order id)
    let walletAmountApplied = 0;
    const useWallet = parsed.use_wallet === true;
    if (useWallet && amountAfterGift > 0) {
      const { data: walletRow } = await (supabase.from("user_wallets") as any)
        .select("id, balance, currency")
        .eq("user_id", user.id)
        .maybeSingle();
      const balance = Number((walletRow as any)?.balance ?? 0);
      if (balance > 0) {
        walletAmountApplied = Math.min(roundCurrency(balance, orderCurrency), amountAfterGift);
      }
    }
    const amountAfterWallet = Math.max(
      0,
      subtractMoney(amountAfterGift, walletAmountApplied, orderCurrency),
    );
    /** Fully settled in-process by wallet and/or gift card (no gateway leg). */
    const paidWithWalletOnly =
      amountAfterWallet <= 0 && (walletAmountApplied > 0 || giftCardAmountPlanned > 0);
    const deferCartClearForPaystack =
      paymentMethod === "paystack" && !paidWithWalletOnly && amountAfterWallet > 0;

    // Generate order number
    const { data: seqData } = await supabase.rpc("nextval", {
      seq_name: "product_order_number_seq",
    }) as any;
    const orderNum = `BO-${seqData ?? Date.now()}`;

    const { data: buyerProfile } = await (supabase.from("users") as any)
      .select("full_name, email, phone")
      .eq("id", user.id)
      .maybeSingle();

    let deliveryAddressSnapshot: Record<string, unknown> | null = null;
    if (parsed.delivery_address_id) {
      const { data: addrRow } = await (supabase.from("user_addresses") as any)
        .select(
          "label, address_line1, address_line2, city, state, postal_code, country, latitude, longitude, apartment_unit, building_name, floor_number, parking_instructions, location_landmarks",
        )
        .eq("id", parsed.delivery_address_id)
        .eq("user_id", user.id)
        .maybeSingle();
      if (addrRow) {
        const { buildDeliveryAddressSnapshot } = await import(
          "@/lib/orders/product-order-customer-snapshot"
        );
        deliveryAddressSnapshot = buildDeliveryAddressSnapshot(addrRow as Record<string, unknown>);
      }
    }

    const buyer = buyerProfile as { full_name?: string | null; email?: string | null; phone?: string | null } | null;

    // Create order (wallet_amount and payment_status when paid by wallet)
    const { data: order, error: orderErr } = await (supabase.from("product_orders") as any)
      .insert({
        tenant_id: orderTenantId,
        order_number: orderNum,
        customer_id: user.id,
        provider_id: parsed.provider_id,
        customer_name: buyer?.full_name?.trim() || null,
        customer_email: buyer?.email?.trim() || null,
        customer_phone: buyer?.phone?.trim() || null,
        delivery_address_snapshot: deliveryAddressSnapshot,
        fulfillment_type: parsed.fulfillment_type,
        delivery_address_id: parsed.delivery_address_id ?? null,
        delivery_instructions: parsed.delivery_instructions ?? null,
        collection_location_id: parsed.collection_location_id ?? null,
        subtotal: roundCurrency(subtotal, orderCurrency),
        tax_amount: roundCurrency(taxAmount, orderCurrency),
        // F2-39: VAT treatment / number snapshot at time of sale (migration 10102).
        tax_inclusive: taxInclusive,
        provider_vat_number_snapshot: providerVatNumber,
        delivery_fee: roundCurrency(deliveryFee, orderCurrency),
        delivery_fee_type: deliveryFeeType,
        delivery_distance_km: deliveryDistanceKm,
        platform_fee: roundCurrency(platformFee, orderCurrency),
        discount_amount: roundCurrency(promotionDiscount, orderCurrency),
        promotion_id: promotionId,
        promotion_code: promotionCode,
        promotion_discount_amount: roundCurrency(promotionDiscount, orderCurrency),
        gift_card_amount: roundCurrency(giftCardAmountPlanned, orderCurrency),
        total_amount: roundCurrency(totalAmount, orderCurrency),
        wallet_amount: roundCurrency(walletAmountApplied, orderCurrency),
        payment_method: paidWithWalletOnly
          ? walletAmountApplied > 0
            ? "wallet"
            : "gift_card"
          : (parsed.payment_method ?? "paystack"),
        payment_status: "pending",
        order_source: "online",
      })
      .select("id, order_number, payment_status, status, total_amount, currency, provider_id, customer_id")
      .single();

    if (orderErr) throw orderErr;

    const { data: storedOrder } = await (adminSupabase.from("product_orders") as any)
      .select("*")
      .eq("id", order.id)
      .eq("customer_id", user.id)
      .maybeSingle();
    if (storedOrder) Object.assign(order, storedOrder);

    // Reserve the gift card against the order (balance is held; captured when paid,
    // voided on every failure path). Uses the caller's session — the RPC checks ownership.
    let giftCardIdApplied: string | null = null;
    if (giftCardAmountPlanned > 0 && giftCardInput) {
      const reserved = await reserveProductOrderGiftCard(supabase as any, {
        code: giftCardInput.code,
        amount: giftCardAmountPlanned,
        productOrderId: order.id,
        currency: orderCurrency,
      });
      if (reserved.ok === false) {
        await rollbackFailedProductOrderCheckout(
          adminSupabase,
          {
            id: order.id,
            customer_id: user.id,
            provider_id: parsed.provider_id,
            tenant_id: orderTenantId,
            wallet_amount: 0,
            gift_card_amount: 0,
            currency: orderCurrency,
          },
          "Gift card could not be reserved",
          { restock: false },
        );
        return errorResponse(reserved.message, "GIFT_CARD_INVALID", 400);
      }
      giftCardIdApplied = reserved.giftCardId;
      if (giftCardIdApplied) {
        await (adminSupabase.from("product_orders") as any)
          .update({ gift_card_id: giftCardIdApplied })
          .eq("id", order.id)
          .eq("customer_id", user.id);
      }
    }

    // Debit wallet after order exists (so we can attach order id to transaction).
    // §Wallet-debit (audit 2026-06): Supabase RPCs return `{ data, error }` and
    // do NOT throw, so a failed debit was previously ignored — the order would
    // be marked paid / have a wallet payment recorded while the balance never
    // dropped. Check the result and roll back the order on failure (no items,
    // payment, or stock changes have happened yet at this point).
    if (walletAmountApplied > 0) {
      const { data: debitResult, error: walletErr } = await (supabase.rpc as any)(
        "wallet_debit_self",
        {
          p_amount: walletAmountApplied,
          p_description: `Product order ${order.order_number}`,
          p_reference_id: order.id,
          p_reference_type: "product_order",
          p_tenant_id: orderTenantId,
        }
      );

      if (walletErr || !debitResult) {
        await rollbackFailedProductOrderCheckout(
          adminSupabase,
          {
            id: order.id,
            customer_id: user.id,
            provider_id: parsed.provider_id,
            tenant_id: orderTenantId,
            wallet_amount: walletAmountApplied,
            gift_card_amount: giftCardAmountPlanned,
            currency: orderCurrency,
          },
          "Wallet debit failed",
          { restock: false },
        );
        return errorResponse(
          walletErr?.message || "We could not debit your wallet. Please try again.",
          "WALLET_ERROR",
          400
        );
      }
    }

    const orderRowForRollback = {
      id: order.id as string,
      customer_id: user.id,
      provider_id: parsed.provider_id,
      tenant_id: orderTenantId,
      wallet_amount: walletAmountApplied,
      gift_card_amount: giftCardAmountPlanned,
      currency: (order as { currency?: string | null }).currency ?? "ZAR",
    };

    /** True only after every stock decrement succeeded (avoids over-restock on partial failure). */
    let stockFullyApplied = false;
    /** True after wallet-only payment was recorded (must not reverse wallet/ledger). */
    let paymentSettled = false;

    try {
      // Create order items
      const itemsToInsert = orderItems.map((oi) => ({
        ...oi,
        order_id: order.id,
        unit_price: roundCurrency(oi.unit_price, orderCurrency),
        total_price: roundCurrency(oi.total_price, orderCurrency),
      }));

      const { error: itemsErr } = await (supabase.from("product_order_items") as any).insert(
        itemsToInsert,
      );
      if (itemsErr) throw itemsErr;

      // Decrement stock for each product (variant or product-level).
      // If a later line fails, reverse only what we already decremented so the
      // outer rollback does not over-restock untouched lines.
      const appliedStock: Array<{
        product_variant_id: string | null;
        product_id: string;
        quantity: number;
      }> = [];
      for (const item of validatedCartItems) {
        let stockErr: { message?: string } | null = null;
        if (item.product_variant_id) {
          const { error } = await (supabase.rpc as any)("decrement_product_variant_stock", {
            p_variant_id: item.product_variant_id,
            p_quantity: item.quantity,
          });
          stockErr = error;
        } else {
          const { error } = await supabase.rpc("decrement_product_stock" as any, {
            p_product_id: item.product.id,
            p_quantity: item.quantity,
          });
          stockErr = error;
        }
        if (stockErr) {
          const { incrementStockQuantity } = await import("@/lib/orders/product-order-lifecycle");
          for (const applied of appliedStock) {
            const restored = await incrementStockQuantity(
              adminSupabase,
              {
                variantId: applied.product_variant_id,
                productId: applied.product_id,
              },
              applied.quantity,
            );
            if (!restored) {
              console.error("[me/orders] stock put-back failed after a later line failed", applied);
            }
          }
          throw new Error(stockErr.message || "Insufficient stock");
        }
        appliedStock.push({
          product_variant_id: item.product_variant_id ?? null,
          product_id: item.product.id,
          quantity: item.quantity,
        });
      }
      stockFullyApplied = true;

      try {
        const { logSaleStockMovements } = await import("@/lib/products/stock-movements");
        await logSaleStockMovements(adminSupabase as any, {
          providerId: parsed.provider_id,
          referenceId: order.id as string,
          actorUserId: user.id,
          lines: appliedStock.map((line) => ({
            productId: line.product_id,
            productVariantId: line.product_variant_id,
            quantity: line.quantity,
          })),
        });
      } catch (stockLogErr) {
        console.error("[me/orders] stock movement log failed:", stockLogErr);
      }

      let paymentRecordResult: Awaited<ReturnType<typeof recordProductOrderPayment>> | null = null;
      if (paidWithWalletOnly) {
        const settledByWallet = walletAmountApplied > 0;
        paymentRecordResult = await recordProductOrderPayment({
          supabase: adminSupabase as any,
          productOrderId: order.id,
          reference: settledByWallet
            ? `wallet_product_order_${order.id}`
            : `gift_card_product_order_${order.id}`,
          amountMajor: totalAmount,
          feesMajor: 0,
          source: "wallet_checkout",
          provider: settledByWallet ? "wallet" : "gift_card",
        });
        if (!paymentRecordResult.ok) {
          throw new Error("Gift card could not be captured.");
        }
        if (paymentRecordResult.ledgerIncomplete) {
          console.error("[me/orders] Wallet checkout paid but finance ledger incomplete", {
            productOrderId: order.id,
            orderNumber: orderNum,
          });
        }
        paymentSettled = true;
      }

      // Clear cart when checkout is complete or does not depend on Paystack success
      if (!deferCartClearForPaystack) {
        await (supabase.from("cart_items") as any)
          .delete()
          .eq("user_id", user.id)
          .eq("provider_id", parsed.provider_id);
      }

      const isPaystackCheckoutPending =
        paymentMethod === "paystack" && !paidWithWalletOnly && amountAfterWallet > 0;
      const isPayOnDelivery =
        paymentMethod === "cash" || paymentMethod === "card_on_delivery";

      // Notifications / idempotency cache are best-effort after money has moved.
      try {
        if (paidWithWalletOnly && paymentRecordResult) {
          await notifyProductOrderPaidIfTransitioned(supabase as any, order.id, {
            transitionedToPaid: paymentRecordResult.transitionedToPaid,
          });
        } else if (!isPaystackCheckoutPending && isPayOnDelivery) {
          await notifyProductOrderPlacedPendingPayment({
            supabase: supabase as any,
            customerId: user.id,
            providerId: parsed.provider_id,
            productOrderId: order.id,
            orderNumber: orderNum,
            totalAmount,
            tenantId: orderTenantId,
            itemCount: orderItems.length,
            paymentMethod,
          });
          try {
            const { ensureProviderClientForPlacedProductOrder } = await import(
              "@/lib/provider/ensure-provider-client-for-placed-product-order"
            );
            await ensureProviderClientForPlacedProductOrder(adminSupabase, {
              providerId: parsed.provider_id,
              customerId: user.id,
              productOrderId: order.id,
            });
          } catch (clientErr) {
            console.warn("[me/orders] provider client link failed (COD kept):", clientErr);
          }
        } else if (isPaystackCheckoutPending) {
          try {
            const { dispatchTemplateNotification } = await import(
              "@/lib/notifications/dispatch-template-notification"
            );
            const { getTenantMoneyFormatter } = await import("@/lib/money/tenant-intl-format");
            const { format: formatOrderTotal } = await getTenantMoneyFormatter(orderTenantId);
            await dispatchTemplateNotification(
              "product_order_payment_pending",
              [user.id],
              {
                order_number: orderNum,
                order_id: order.id,
                total_amount: formatOrderTotal(totalAmount),
              },
              ["push", "email"],
              { appType: "customer", tenantId: orderTenantId },
            );
          } catch (pendingNotifyErr) {
            console.warn("[me/orders] payment pending notify failed:", pendingNotifyErr);
          }
        }
      } catch (notifyErr) {
        console.error("[me/orders] post-create notify failed (order kept):", notifyErr);
      }

      const responsePayload = {
        order: {
          ...order,
          gift_card_id: giftCardIdApplied,
          items: orderItems,
          payment_status: paidWithWalletOnly ? "paid" : "pending",
        },
        paid_with_wallet: paidWithWalletOnly,
        wallet_amount: walletAmountApplied,
        gift_card_amount: giftCardAmountPlanned,
        promotion_discount: promotionDiscount,
        amount_due: amountAfterWallet,
      };

      if (idempotencyKey) {
        await rememberIdempotentResponse(ME_ORDERS_POST_ENDPOINT, idempotencyKey, {
          status: 201,
          body: { data: responsePayload, error: null },
          tenantId: orderTenantId,
          userId: user.id,
        });
      }

      return successResponse(responsePayload, 201);
    } catch (finalizeErr) {
      if (paymentSettled) {
        // Wallet debit + paid ledger already committed. Never reverse money or
        // tell the client the order failed — return success with the settled order.
        console.error(
          "[me/orders] Post-settlement step failed — returning success with paid order",
          finalizeErr,
        );
        const settledPayload = {
          order: {
            ...order,
            gift_card_id: giftCardIdApplied,
            items: orderItems,
            payment_status: "paid" as const,
          },
          paid_with_wallet: true,
          wallet_amount: walletAmountApplied,
          gift_card_amount: giftCardAmountPlanned,
          promotion_discount: promotionDiscount,
          amount_due: 0,
        };
        if (idempotencyKey) {
          await rememberIdempotentResponse(ME_ORDERS_POST_ENDPOINT, idempotencyKey, {
            status: 201,
            body: { data: settledPayload, error: null },
            tenantId: orderTenantId,
            userId: user.id,
          });
        }
        return successResponse(settledPayload, 201);
      }

      await rollbackFailedProductOrderCheckout(
        adminSupabase,
        orderRowForRollback,
        "Checkout could not be completed",
        // Partial stock was already reversed in-loop; only restock when all
        // decrements completed (e.g. failure during cart clear before settle).
        { restock: stockFullyApplied },
      );
      throw finalizeErr;
    }
  } catch (err) {
    return handleApiError(err, "Failed to create order");
  }
}
