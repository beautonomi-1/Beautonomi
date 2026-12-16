import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import {
  getProviderIdForUser,
  successResponse,
  notFoundResponse,
  errorResponse,
  handleApiError,
} from "@/lib/supabase/api-helpers";
import { requireAnyPermission, requirePermission } from "@/lib/auth/requirePermission";
import { TILL_PERMISSIONS } from "@/lib/auth/role-operations";
import { hasPermission } from "@/lib/auth/permissions";
import { redactBookingCustomerContact, redactBookingCustomerContacts } from "@/lib/provider/redact-booking-customer-contact";
import { z } from "zod";
import { addMoney, computeVat, multiplyMoney, roundCurrency } from "@beautonomi/utils";
import { providerVatSnapshotColumns, resolveProviderVat } from "@/lib/tax/resolve-provider-vat";
import {
  applyPosProductStockDecrements,
  validatePosProductStock,
} from "@/lib/provider-sales/pos-product-stock";
import { resolveTenantIdWithZaFallback } from "@/lib/tenant/resolve-tenant-from-db";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import { providerMoneyLocaleFromParts } from "@/lib/invoices/provider-money-locale";
import { recordProductOrderPayment } from "@/lib/orders/record-product-order-payment";
import { fulfillWalkInProductOrderDelivery } from "@/lib/provider-sales/fulfill-walk-in-product-order-delivery";
import { ensureWalkInCustomerLinkedForProductSale } from "@/lib/provider/ensure-walk-in-customer-for-product-sale";
import { hasProviderCustomerActivityRelationship } from "@/lib/provider/client-access";
import { requireYocoPlatformEnabledForProvider } from "@/lib/payments/yoco-feature-gate";
import { assertYocoMarkPaidReference } from "@/lib/payments/assert-yoco-mark-paid-reference";
import { requirePaycloudPlatformEnabledForProvider } from "@/lib/payments/paycloud-feature-gate";
import { resolveWalkInStaffId } from "@/lib/provider-sales/resolve-walk-in-staff-id";
import {
  mergeProductOrderContact,
  PRODUCT_ORDER_COLUMNS_WITHOUT_CONTACT,
} from "@/lib/orders/product-order-columns";

/**
 * GET /api/provider/product-sales — list walk-in sales history
 */
export async function GET(request: NextRequest) {
  try {
    const permissionCheck = await requireAnyPermission([...TILL_PERMISSIONS], request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const canViewClients =
      user.role === "superadmin" ||
      (await hasPermission(user.id, "view_clients", undefined, request));
    const supabase = await getSupabaseServer(request);
    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) return notFoundResponse("Provider not found");

    const limit = Number(request.nextUrl.searchParams.get("limit")) || 50;
    const offset = Number(request.nextUrl.searchParams.get("offset")) || 0;

    // Use service role for the listing query: `product_orders` SELECT for authenticated
    // users is primarily gated by `user_tenant_roles` (migration 386). Provider staff
    // linked via `provider_staff` often have no tenant role row, so the user-scoped
    // client returned empty lists even when walk-in orders exist. Ownership is enforced
    // by `.eq("provider_id", providerId)` after `getProviderIdForUser` (same pattern as
    // GET /api/provider/sales).
    const db = getSupabaseAdmin();
    const { data: sales, error, count } = await db
      .from("product_orders")
      .select(
        "id, order_number, customer_id, subtotal, tax_amount, total_amount, refunded_amount, payment_method, payment_reference, customer_name, customer_phone, created_at, product_order_items(product_name, quantity, unit_price)",
        { count: "exact" },
      )
      .eq("provider_id", providerId)
      .eq("order_source", "walk_in")
      .order("created_at", { ascending: false })
      .range(offset, offset + limit - 1);

    if (error) throw error;

    type SaleRow = { product_order_items?: unknown[]; [k: string]: unknown };
    const mapped = (sales ?? []).map((s: SaleRow) => ({
      ...s,
      items: s.product_order_items ?? [],
      product_order_items: undefined,
    }));

    return successResponse({
      sales: redactBookingCustomerContacts(mapped, canViewClients),
      total: count ?? 0,
    });
  } catch (err) {
    return handleApiError(err, "Failed to fetch walk-in sales");
  }
}

const walkInLineSchema = z.object({
  product_id: z.string().uuid(),
  quantity: z.number().int().min(1),
  product_variant_id: z.string().uuid().optional().nullable(),
});

const walkInSaleSchema = z
  .object({
    items: z.array(walkInLineSchema).optional(),
    /** `card_machine` = pending order awaiting a Yoco or PayCloud charge (settled server-side, then finalized). */
    payment_method: z.enum([
      "cash",
      "yoco",
      "card",
      "card_machine",
      "eft",
      "other",
      "paycloud",
      "paystack_terminal",
    ]),
    payment_reference: z.string().max(200).optional(),
    finalize_paycloud_order_id: z.string().uuid().optional(),
    finalize_walk_in_order_id: z.string().uuid().optional(),
    customer_name: z.string().max(100).optional(),
    customer_phone: z.string().max(32).optional(),
    /** Optional dial digits / ISO hint for national-format phones (matches clients/create). */
    customer_phone_country_code: z.string().max(8).optional().nullable(),
    customer_id: z.string().uuid().optional(),
    /** Salon branch for walk-in attribution (matches provider dashboard location filter). */
    location_id: z.string().uuid().optional(),
    /** Attributing team member (provider_staff.id). */
    staff_id: z.string().uuid().optional().nullable(),
  })
  .superRefine((data, ctx) => {
    if (data.finalize_paycloud_order_id || data.finalize_walk_in_order_id) return;
    if (!data.items?.length) {
      ctx.addIssue({ code: "custom", message: "At least one item is required", path: ["items"] });
    }
  });

type WalkInLine = z.infer<typeof walkInLineSchema>;

function mergeWalkInLines(items: WalkInLine[]): WalkInLine[] {
  const map = new Map<string, WalkInLine>();
  for (const row of items) {
    const vid = row.product_variant_id ?? "";
    const key = `${row.product_id}:${vid}`;
    const prev = map.get(key);
    if (prev) {
      map.set(key, { ...prev, quantity: prev.quantity + row.quantity });
    } else {
      map.set(key, { ...row });
    }
  }
  return [...map.values()];
}

function variantLabel(optionValues: Record<string, unknown> | null | undefined, sku: string | null | undefined): string {
  const vals = optionValues && typeof optionValues === "object"
    ? Object.values(optionValues).filter((v) => v != null && String(v).trim() !== "")
    : [];
  if (vals.length) return vals.map(String).join(" / ");
  if (sku?.trim()) return sku.trim();
  return "Option";
}

async function finalizePaidWalkInOrder(params: {
  supabase: Awaited<ReturnType<typeof getSupabaseServer>>;
  providerId: string;
  userId: string;
  orderId: string;
  canViewClients: boolean;
}) {
  const { supabase, providerId, userId, orderId, canViewClients } = params;

  const { data: order, error: orderErr } = await supabase
    .from("product_orders")
    .select(
      "id, order_number, provider_id, payment_status, payment_reference, payment_method, status, total_amount, order_source",
    )
    .eq("id", orderId)
    .eq("provider_id", providerId)
    .maybeSingle();

  if (orderErr) throw orderErr;
  if (!order) return notFoundResponse("Order not found");
  if (String(order.order_source ?? "") !== "walk_in") {
    return errorResponse("Only walk-in product orders can be finalized this way.", "INVALID_ORDER", 400);
  }
  if (order.payment_status !== "paid") {
    return errorResponse(
      "Terminal payment has not settled yet. Wait a moment and try again.",
      "PAYMENT_NOT_SETTLED",
      400,
    );
  }
  if (order.status === "delivered") {
    const { data: items } = await supabase
      .from("product_order_items")
      .select("product_name, quantity, unit_price")
      .eq("order_id", orderId);
    return successResponse({
      order: redactBookingCustomerContact({ ...order, items: items ?? [] }, canViewClients),
    });
  }

  const paymentMethod = String(order.payment_method ?? "");
  const isPlatformPaystack = paymentMethod === "paystack";

  if (!isPlatformPaystack) {
    const totalAmount = Number(order.total_amount ?? 0);
    try {
      const payResult = await recordProductOrderPayment({
        supabase: getSupabaseAdmin() as never,
        productOrderId: orderId,
        reference: order.payment_reference?.trim() || `walk_in_pos_${orderId}`,
        amountMajor: totalAmount,
        feesMajor: 0,
        source: "walk_in_pos",
        provider:
          paymentMethod === "paycloud" || paymentMethod === "yoco" ? paymentMethod : "card_on_delivery",
        platformHeld: false,
      });
      if (payResult.ledgerIncomplete) {
        return errorResponse(
          "Payment ledger could not be recorded. Try again in a moment.",
          "LEDGER_INCOMPLETE",
          500,
        );
      }
    } catch (ledgerErr) {
      console.error("[product-sales] finalize walk-in recordProductOrderPayment failed", {
        orderId,
        error: ledgerErr,
      });
      return errorResponse(
        "Payment ledger could not be recorded. Try again in a moment.",
        "LEDGER_ERROR",
        500,
      );
    }
  }

  const delivery = await fulfillWalkInProductOrderDelivery({
    supabase,
    providerId,
    orderId,
    actorUserId: userId,
  });
  if (delivery.ok === false) {
    return errorResponse(delivery.reason, "FULFILLMENT_ERROR", 400);
  }

  try {
    const { notifyProductOrderPaidIfTransitioned } = await import(
      "@/lib/notifications/notify-product-order-paid"
    );
    await notifyProductOrderPaidIfTransitioned(getSupabaseAdmin() as never, orderId, {
      transitionedToPaid: false,
    });
  } catch (notifyErr) {
    console.error("[product-sales] finalize walk-in notify failed:", notifyErr);
  }

  const { data: updated } = await supabase
    .from("product_orders")
    .select(PRODUCT_ORDER_COLUMNS_WITHOUT_CONTACT)
    .eq("id", orderId)
    .eq("provider_id", providerId)
    .maybeSingle();

  const { data: displayItems } = await supabase
    .from("product_order_items")
    .select("product_name, quantity, unit_price")
    .eq("order_id", orderId);

  const updatedRow = (updated ?? null) as unknown as { id: string } | null;
  const [updatedWithContact] = await mergeProductOrderContact(
    updatedRow ? [updatedRow] : [],
    canViewClients,
  );

  return successResponse(
    {
      order: redactBookingCustomerContact(
        { ...(updatedWithContact ?? updatedRow ?? order), items: displayItems ?? [] },
        canViewClients,
      ),
    },
    200,
  );
}

/**
 * POST /api/provider/product-sales — create a walk-in product sale
 * No platform fee, no online payment.
 */
export async function POST(request: NextRequest) {
  try {
    const permissionCheck = await requirePermission("create_sales", request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const canViewClients =
      user.role === "superadmin" ||
      (await hasPermission(user.id, "view_clients", undefined, request));
    const body = await request.json();
    const parsed = walkInSaleSchema.parse(body);
    const mergedItems = mergeWalkInLines(parsed.items ?? []);
    const supabase = await getSupabaseServer(request);
    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) return notFoundResponse("Provider not found");

    const finalizeOrderId =
      parsed.finalize_walk_in_order_id ?? parsed.finalize_paycloud_order_id;
    if (finalizeOrderId) {
      return finalizePaidWalkInOrder({
        supabase,
        providerId,
        canViewClients,
        userId: user.id,
        orderId: finalizeOrderId,
      });
    }

    if (parsed.payment_method === "yoco") {
      const yocoGate = await requireYocoPlatformEnabledForProvider(supabase, providerId);
      if (yocoGate) return yocoGate;
    }

    if (parsed.payment_method === "paycloud") {
      const paycloudGate = await requirePaycloudPlatformEnabledForProvider(supabase, providerId);
      if (paycloudGate) return paycloudGate;
    }

    if (parsed.payment_method === "card_machine") {
      const yocoGate = await requireYocoPlatformEnabledForProvider(supabase, providerId);
      const paycloudGate = await requirePaycloudPlatformEnabledForProvider(supabase, providerId);
      if (yocoGate && paycloudGate) return paycloudGate;
    }

    const admin = getSupabaseAdmin();
    const { data: providerRow, error: provTenantErr } = await admin
      .from("providers")
      .select("tenant_id, currency, tax_rate_percent, tax_inclusive, is_vat_registered, vat_number")
      .eq("id", providerId)
      .maybeSingle();
    if (provTenantErr) throw provTenantErr;
    let orderTenantId = (providerRow as { tenant_id?: string | null } | null)?.tenant_id ?? null;
    if (!orderTenantId) {
      orderTenantId = await resolveTenantIdWithZaFallback(request);
    }
    if (!orderTenantId) {
      return errorResponse(
        "Tenant could not be resolved for this sale. Check provider tenant settings.",
        "TENANT_ERROR",
        500,
      );
    }

    const walletTenantRegion = await getTenantRegionConfig(orderTenantId);
    const walletCurrency = walletTenantRegion?.defaultCurrency ?? LAST_RESORT_CURRENCY;

    let resolvedCustomerId: string | null = parsed.customer_id ?? null;

    /**
     * Walk-in retail: `bookings` INSERT drives `provider_clients` via DB trigger
     * (`update_provider_client_stats`); `product_orders` does not. When the sale
     * includes a walk-in name/phone, resolve/create `users` + `provider_clients`
     * before insert so CRM and RLS (526) stay aligned with appointment flows.
     */
    if (!resolvedCustomerId) {
      const nameT = parsed.customer_name?.trim() ?? "";
      const phoneT = parsed.customer_phone?.trim() ?? "";
      if (nameT || phoneT) {
        const ensured = await ensureWalkInCustomerLinkedForProductSale({
          supabaseAdmin: getSupabaseAdmin(),
          providerId,
          staffUserId: user.id,
          walletCurrency,
          customerName: nameT || null,
          customerPhone: phoneT || null,
          customerPhoneCountryCode: parsed.customer_phone_country_code ?? null,
        });
        if (ensured.ok === false) {
          return errorResponse(ensured.message, ensured.code ?? "CLIENT_CREATE_ERROR", 400);
        }
        resolvedCustomerId = ensured.customerId;
      }
    } else {
      const { data: clientRow, error: clientLookupErr } = await supabase
        .from("provider_clients")
        .select("id")
        .eq("provider_id", providerId)
        .eq("customer_id", resolvedCustomerId)
        .maybeSingle();
      if (clientLookupErr) throw clientLookupErr;
      if (!clientRow) {
        const admin = getSupabaseAdmin();
        const activity = await hasProviderCustomerActivityRelationship(admin, providerId, resolvedCustomerId);
        if (!activity) {
          return errorResponse(
            "Selected client is not in your saved client list.",
            "VALIDATION_ERROR",
            400,
          );
        }
        const { error: linkErr } = await admin.from("provider_clients").insert({
          provider_id: providerId,
          customer_id: resolvedCustomerId,
          notes: null,
          relationship_source: "product_order",
          privacy_level: "standard",
          source_metadata: {
            linked_via: "walk_in_product_sale_customer_id",
          },
          linked_existing_platform_user: true,
          created_by_user_id: user.id,
        });
        if (linkErr && linkErr.code !== "23505") {
          throw linkErr;
        }
      }
    }

    const providerVatRow = providerRow as {
      currency?: string | null;
      tax_rate_percent?: number | string | null;
      tax_inclusive?: boolean | null;
      is_vat_registered?: boolean | null;
      vat_number?: string | null;
    } | null;
    const resolvedVat = await resolveProviderVat(getSupabaseAdmin(), {
      tax_rate_percent:
        providerVatRow?.tax_rate_percent != null ? Number(providerVatRow.tax_rate_percent) : null,
      tax_inclusive: providerVatRow?.tax_inclusive ?? null,
      is_vat_registered: providerVatRow?.is_vat_registered ?? null,
      vat_number: providerVatRow?.vat_number ?? null,
      tenant_id: orderTenantId,
      tax_rate_override_percent: null,
    });
    if (resolvedVat.registered && resolvedVat.source === "none") {
      return errorResponse(
        "This provider is VAT registered but no country VAT rate is configured.",
        "VAT_RATE_UNAVAILABLE",
        503,
      );
    }
    const saleCurrency = providerMoneyLocaleFromParts(
      { currency: providerVatRow?.currency },
      { default_currency: walletTenantRegion?.defaultCurrency },
    ).currency;
    const vatSnapshot = providerVatSnapshotColumns(resolvedVat);

    const posItems = mergedItems.map((i) => ({
      type: "product" as const,
      item_id: i.product_id,
      product_variant_id: i.product_variant_id ?? null,
      quantity: i.quantity,
    }));

    const stockValidation = await validatePosProductStock(supabase, providerId, posItems);
    if (stockValidation) {
      return errorResponse(stockValidation, "STOCK_ERROR", 400);
    }

    const productIds = [...new Set(mergedItems.map((i) => i.product_id))];
    const { data: products, error: prodErr } = await supabase
      .from("products")
      .select("id, name, retail_price, quantity, image_urls, tax_rate, provider_id, is_active, retail_sales_enabled, has_variants")
      .in("id", productIds)
      .eq("provider_id", providerId);

    if (prodErr) throw prodErr;

    type ProductRow = {
      id: string;
      name: string;
      quantity: number;
      retail_price: string;
      tax_rate?: string | null;
      image_urls?: string[] | null;
      is_active?: boolean | null;
      retail_sales_enabled?: boolean | null;
      has_variants?: boolean | null;
    };
    const productMap = new Map<string, ProductRow>((products ?? []).map((p: ProductRow) => [p.id, p]));

    const variantIds = mergedItems.map((i) => i.product_variant_id).filter((v): v is string => Boolean(v));
    let variantMap = new Map<
      string,
      { id: string; product_id: string; quantity: number; retail_price: string; option_values?: Record<string, unknown> | null; sku?: string | null }
    >();
    if (variantIds.length > 0) {
      const { data: vars, error: vErr } = await supabase
        .from("product_variants")
        .select("id, product_id, quantity, retail_price, option_values, sku")
        .in("id", variantIds);
      if (vErr) throw vErr;
      variantMap = new Map(
        (vars ?? []).map((v: { id: string; product_id: string; quantity: number; retail_price: string; option_values?: unknown; sku?: string | null }) => [
          v.id,
          {
            ...v,
            option_values: (v.option_values && typeof v.option_values === "object" ? v.option_values as Record<string, unknown> : null) ?? null,
          },
        ]),
      );
    }

    const stockErrors: string[] = [];
    let subtotal = 0;

    const orderItems: Array<{
      product_id: string;
      product_variant_id: string | null;
      product_name: string;
      product_image_url: string | null;
      quantity: number;
      unit_price: number;
      total_price: number;
    }> = [];

    for (const item of mergedItems) {
      const prod = productMap.get(item.product_id);
      if (!prod || prod.is_active === false) {
        stockErrors.push(`Product not found or inactive: ${item.product_id}`);
        continue;
      }
      if (prod.retail_sales_enabled === false) {
        stockErrors.push(`${prod.name} is internal-only and cannot be sold on a walk-in retail sale.`);
        continue;
      }

      const vid = item.product_variant_id ?? null;
      let unitPrice: number;
      let displayName: string;
      const imageUrl: string | null = prod.image_urls?.[0] ?? null;

      if (vid) {
        const pv = variantMap.get(vid);
        if (!pv || pv.product_id !== prod.id) {
          stockErrors.push(`Invalid variant for ${prod.name}.`);
          continue;
        }
        unitPrice = roundCurrency(parseFloat(pv.retail_price), saleCurrency);
        displayName = `${prod.name} — ${variantLabel(pv.option_values, pv.sku ?? null)}`;
      } else {
        unitPrice = roundCurrency(parseFloat(prod.retail_price), saleCurrency);
        displayName = prod.name;
      }

      const lineTotal = multiplyMoney(unitPrice, item.quantity, saleCurrency);
      subtotal = addMoney(subtotal, lineTotal, saleCurrency);
      orderItems.push({
        product_id: prod.id,
        product_variant_id: vid,
        product_name: displayName,
        product_image_url: imageUrl,
        quantity: item.quantity,
        unit_price: unitPrice,
        total_price: lineTotal,
      });
    }

    if (stockErrors.length > 0) {
      return errorResponse(stockErrors.join("; "), "STOCK_ERROR", 400);
    }

    const paymentMethodForOrder = parsed.payment_method === "eft" ? "other" : parsed.payment_method;
    const paymentProviderForLedger =
      parsed.payment_method === "yoco"
        ? "yoco"
        : parsed.payment_method === "cash"
          ? "cash"
          : "card_on_delivery";

    if (parsed.payment_method === "yoco" && !parsed.payment_reference?.trim()) {
      return errorResponse(
        "Yoco walk-in product sales require the terminal payment reference.",
        "YOCO_REFERENCE_REQUIRED",
        400,
      );
    }

    const isPendingPaycloud =
      parsed.payment_method === "paycloud" && !parsed.payment_reference?.trim();
    const isPendingPaystackTerminal =
      parsed.payment_method === "paystack_terminal" && !parsed.payment_reference?.trim();
    const isPendingCardMachine = parsed.payment_method === "card_machine";
    const isPendingTerminal = isPendingPaycloud || isPendingPaystackTerminal || isPendingCardMachine;

    const vatSplit =
      resolvedVat.registered && resolvedVat.ratePercent > 0
        ? computeVat({
            baseAmount: subtotal,
            ratePercent: resolvedVat.ratePercent,
            inclusive: resolvedVat.inclusive,
            currency: saleCurrency,
          })
        : null;
    const taxAmount = vatSplit?.taxAmount ?? 0;
    const totalAmount = resolvedVat.inclusive ? subtotal : (vatSplit?.grossAmount ?? subtotal);

    if (parsed.payment_method === "yoco") {
      const yocoCheck = await assertYocoMarkPaidReference(getSupabaseAdmin(), {
        providerId,
        reference: parsed.payment_reference!.trim(),
        expectedAmountMajor: Number(totalAmount),
        currency: saleCurrency,
      });
      if (yocoCheck.ok === false) {
        return errorResponse(yocoCheck.message, yocoCheck.code, 400);
      }
    }

    const { data: seqData } = await supabase.rpc("nextval", {
      seq_name: "product_order_number_seq",
    });
    const orderNum = `BO-W${seqData ?? Date.now()}`;

    const walkInStaffId = await resolveWalkInStaffId(
      admin,
      providerId,
      user.id,
      parsed.staff_id ?? null,
    );

    const { data: order, error: orderErr } = await supabase
      .from("product_orders")
      .insert({
        tenant_id: orderTenantId,
        order_number: orderNum,
        customer_id: resolvedCustomerId ?? null,
        provider_id: providerId,
        fulfillment_type: "collection",
        subtotal: roundCurrency(subtotal, saleCurrency),
        tax_amount: roundCurrency(taxAmount, saleCurrency),
        delivery_fee: 0,
        platform_fee: 0,
        total_amount: roundCurrency(totalAmount, saleCurrency),
        currency: saleCurrency,
        ...vatSnapshot,
        payment_method: isPendingTerminal ? "card" : paymentMethodForOrder,
        payment_reference: parsed.payment_reference ?? null,
        payment_status: isPendingTerminal ? "pending" : "paid",
        status: isPendingTerminal ? "confirmed" : "delivered",
        order_source: "walk_in",
        collection_location_id: parsed.location_id ?? null,
        staff_id: walkInStaffId,
        customer_name: parsed.customer_name ?? null,
        customer_phone: parsed.customer_phone ?? null,
        confirmed_at: isPendingTerminal ? new Date().toISOString() : undefined,
        delivered_at: isPendingTerminal ? null : new Date().toISOString(),
        paid_at: isPendingTerminal ? null : new Date().toISOString(),
      })
      .select()
      .single();

    if (orderErr) throw orderErr;

    const itemsToInsert = orderItems.map((oi) => ({
      order_id: order.id,
      product_id: oi.product_id,
      product_variant_id: oi.product_variant_id,
      product_name: oi.product_name,
      product_image_url: oi.product_image_url,
      quantity: oi.quantity,
      unit_price: roundCurrency(oi.unit_price, saleCurrency),
      total_price: roundCurrency(oi.total_price, saleCurrency),
    }));

    const { error: insertErr } = await supabase.from("product_order_items").insert(itemsToInsert);
    if (insertErr) {
      await admin
        .from("product_orders")
        .delete()
        .eq("id", order.id)
        .eq("provider_id", providerId);
      throw insertErr;
    }

    if (isPendingTerminal) {
      return successResponse(
        { order: redactBookingCustomerContact({ ...order, items: orderItems }, canViewClients) },
        201,
      );
    }

    try {
      await applyPosProductStockDecrements(supabase, posItems);
    } catch (stockErr) {
      const { error: deleteError } = await admin
        .from("product_orders")
        .delete()
        .eq("id", order.id)
        .eq("provider_id", providerId);
      if (deleteError) {
        console.error("[product-sales] could not remove the sale after a stock failure:", deleteError);
      }
      throw stockErr;
    }

    try {
      const { logSaleStockMovements } = await import("@/lib/products/stock-movements");
      await logSaleStockMovements(supabase, {
        providerId,
        referenceId: order.id,
        actorUserId: user.id,
        lines: mergedItems.map((i) => ({
          productId: i.product_id,
          productVariantId: i.product_variant_id ?? null,
          quantity: i.quantity,
        })),
      });
    } catch (logErr) {
      console.error("[product-sales] stock movement log failed:", logErr);
    }

    // payment_transactions has no provider INSERT RLS (only service_role).
    // Use the admin client so the ledger write is not blocked by RLS — the
    // provider's identity and ownership were already validated above before the
    // product_orders insert, so this is safe.
    //
    // The order is already fully created (payment_status=paid, status=delivered)
    // at this point, so a ledger failure must NOT abort the response or the
    // client will retry and create a duplicate order. Log and continue.
    let payResult = { transitionedToPaid: true };
    try {
      payResult = await recordProductOrderPayment({
        supabase: getSupabaseAdmin() as never,
        productOrderId: order.id,
        reference: parsed.payment_reference?.trim() || `walk_in_pos_${order.id}`,
        amountMajor: totalAmount,
        feesMajor: 0,
        source: "walk_in_pos",
        provider: paymentProviderForLedger,
        platformHeld: false,
      });
    } catch (ledgerErr) {
      console.error("[product-sales] recordProductOrderPayment failed (order already created)", {
        orderId: order.id,
        error: ledgerErr,
      });
    }

    try {
      const { notifyProductOrderPaidIfTransitioned } = await import(
        "@/lib/notifications/notify-product-order-paid"
      );
      await notifyProductOrderPaidIfTransitioned(getSupabaseAdmin() as never, order.id, {
        transitionedToPaid: payResult.transitionedToPaid,
      });
    } catch (notifyErr) {
      console.error("[product-sales] notifyProductOrderPaid failed:", notifyErr);
    }

    return successResponse(
      { order: redactBookingCustomerContact({ ...order, items: orderItems }, canViewClients) },
      201,
    );
  } catch (err) {
    return handleApiError(err, "Failed to create walk-in sale");
  }
}
