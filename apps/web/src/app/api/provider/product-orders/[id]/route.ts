import { NextRequest } from "next/server";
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
import { redactBookingCustomerContact } from "@/lib/provider/redact-booking-customer-contact";
import {
  mergeProductOrderContact,
  PRODUCT_ORDER_COLUMNS_WITHOUT_CONTACT,
} from "@/lib/orders/product-order-columns";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import {
  applyProductOrderCancelRefundSideEffects,
  releaseUnpaidProductOrderHolds,
  ABANDONED_ORDER_REFUND_STILL_DUE,
  restockProductOrderLineItems,
  productOrderHasStockStillOut,
} from "@/lib/orders/product-order-lifecycle";
import { splitProductOrderRefundTender } from "@/lib/ecommerce/product-order-refund-tender";
import { allowsInPersonProductOrderRefund } from "@/lib/orders/product-order-tender";
import {
  dispatchProductOrderStatusNotification,
  type ProductOrderNotifyStatus,
} from "@/lib/notifications/notify-product-order-status";
import { z } from "zod";
import { cancelCourierShipmentForOrder } from "@/lib/orders/shipping";
import {
  productOrderStatusFitsFulfillment,
  syncProductOrderLinesToOrderStatus,
} from "@/lib/ecommerce/product-order-line-fulfilment";
import { fulfillWalkInProductOrderDelivery } from "@/lib/provider-sales/fulfill-walk-in-product-order-delivery";
import { withProductOrderAmountStillDue } from "@/lib/payments/resolve-paystack-initialize-amount";
import { addMoney, subtractMoney } from "@beautonomi/utils";

const NOTIFY_STATUSES = new Set<ProductOrderNotifyStatus>([
  "confirmed",
  "shipped",
  "ready_for_collection",
  "delivered",
  "cancelled",
  "refunded",
]);

const updateSchema = z.object({
  status: z
    .enum([
      "pending",
      "confirmed",
      "processing",
      "ready_for_collection",
      "shipped",
      "delivered",
      "cancelled",
      "refunded",
    ])
    .optional(),
  tracking_number: z.string().max(100).optional(),
  carrier: z.string().max(100).optional(),
  // §Customer-audit 2026-04 (follow-up): accept an optional tracking URL so
  // customer surfaces can render it as a tappable link. Accept empty string
  // as "clear" to make wiping a previously-saved URL a no-special-case op.
  tracking_url: z.string().url().max(500).optional().or(z.literal("")),
  estimated_delivery_date: z.string().optional(),
  cancellation_reason: z.string().max(500).optional(),
  // §Refund-audit 2026-05: when marking an order refunded, capture how the money
  // was returned. "cash" = handed back in person (walk-in counter sale), no
  // wallet movement. "store_credit" = added to the customer's wallet (requires a
  // platform customer). Defaults to store_credit for parity with booking refunds.
  refund_method: z.enum(["cash", "store_credit"]).optional(),
  refund_amount: z.number().min(0).optional(),
  refund_reason: z.string().max(500).optional(),
  fulfillment_type: z.enum(["collection", "pickup", "delivery"]).optional(),
});

const TERMINAL_STATUSES = new Set(["cancelled", "refunded"]);

/** Paystack orders still awaiting payment cannot move into fulfilment (payment recording itself confirms them). */
const UNPAID_ONLINE_BLOCKED_STATUSES = new Set([
  "confirmed",
  "processing",
  "ready_for_collection",
  "shipped",
  "delivered",
]);

/**
 * GET /api/provider/product-orders/[id]
 * Get order detail for provider
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const permissionCheck = await requireAnyPermission([...TILL_PERMISSIONS], request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const canViewClients =
      user.role === "superadmin" ||
      (await hasPermission(user.id, "view_clients", undefined, request));
    const supabase = getSupabaseAdmin();
    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) return notFoundResponse("Provider not found");

    const { data: order, error } = await (supabase.from("product_orders") as any)
      .select(
        `
        ${PRODUCT_ORDER_COLUMNS_WITHOUT_CONTACT},
        items:product_order_items (
          id, product_id, product_variant_id, product_name, product_image_url, quantity, unit_price, total_price,
          fulfilment_status, fulfilled_qty, fulfilment_updated_at,
          product_variant:product_variants(id, option_values)
        ),
        customer:users!product_orders_customer_id_fkey (
          id, full_name, email, avatar_url, phone, identity_verified
        ),
        delivery_address:user_addresses (
          id, label, address_line1, address_line2, city, state, postal_code, country,
          apartment_unit, building_name, floor_number, parking_instructions, location_landmarks
        ),
        collection_location:provider_locations (
          id, name, address_line1, city
        )
      `,
      )
      .eq("id", id)
      .eq("provider_id", providerId)
      .single();

    if (error || !order) {
      return notFoundResponse("Order not found");
    }

    const [orderWithDue] = await withProductOrderAmountStillDue(getSupabaseAdmin(), [order]);
    const [orderWithContact] = await mergeProductOrderContact(
      [orderWithDue ?? order],
      canViewClients,
    );
    return successResponse({
      order: redactBookingCustomerContact(orderWithContact ?? order, canViewClients),
    });
  } catch (err) {
    return handleApiError(err, "Failed to fetch order");
  }
}

/**
 * PATCH /api/provider/product-orders/[id]
 * Update order status with transition validation
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const body = await request.json();
    const parsed = updateSchema.parse(body);
    const isMoneyAction =
      parsed.status === "refunded" ||
      parsed.refund_amount != null ||
      Boolean(parsed.refund_reason?.trim());
    const permissionCheck = isMoneyAction
      ? await requirePermission("process_payments", request)
      : await requireAnyPermission([...TILL_PERMISSIONS], request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const canViewClients =
      user.role === "superadmin" ||
      (await hasPermission(user.id, "view_clients", undefined, request));
    const supabase = getSupabaseAdmin();
    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) return notFoundResponse("Provider not found");

    const { data: order, error: fetchErr } = await (supabase.from("product_orders") as any)
      .select(
        "id, status, provider_id, payment_status, payment_method, payment_reference, total_amount, wallet_amount, gift_card_amount, customer_id, currency, tenant_id, order_number, order_source, delivered_at, fulfillment_type, tracking_number, courier_shipment_id, refunded_amount, refund_method, refunded_at, refund_reason",
      )
      .eq("id", id)
      .eq("provider_id", providerId)
      .single();

    if (fetchErr || !order) {
      return notFoundResponse("Order not found");
    }

    // Resolve refund method/amount up front so we can validate before mutating.
    const refundMethod: "cash" | "store_credit" =
      parsed.refund_method ?? "store_credit";
    const orderTotal = Number(order.total_amount ?? 0);
    const alreadyRefunded = Math.max(0, Number(order.refunded_amount ?? 0));
    const orderCurrency = (order as { currency?: string | null }).currency || LAST_RESORT_CURRENCY;
    const remainingRefundable = Math.max(0, subtractMoney(orderTotal, alreadyRefunded, orderCurrency));
    const refundAmount =
      parsed.refund_amount != null ? parsed.refund_amount : remainingRefundable;
    // A refund that leaves money on the order keeps it active: no terminal status, no restock.
    const isPartialRefund =
      parsed.status === "refunded" && addMoney(alreadyRefunded, refundAmount, orderCurrency) < orderTotal - 0.01;
    const cumulativeRefunded = addMoney(alreadyRefunded, refundAmount, orderCurrency);
    const refundKeySuffix =
      isPartialRefund || alreadyRefunded > 0
        ? `:${alreadyRefunded.toFixed(2)}:${refundAmount.toFixed(2)}`
        : "";

    // Restock, tender refunds and ledger reversal run only on the transition into a
    // terminal status; re-sending the current terminal status must not repeat them.
    const enteringTerminal =
      (parsed.status === "cancelled" || parsed.status === "refunded") &&
      parsed.status !== order.status &&
      !isPartialRefund;
    const movingRefundMoney = parsed.status === "refunded" && (enteringTerminal || isPartialRefund);

    // Flexible operational status management with guardrails for destructive states.
    if (parsed.status) {
      if (TERMINAL_STATUSES.has(order.status) && parsed.status !== order.status) {
        return errorResponse(
          `Cannot change a ${order.status} order.`,
          "INVALID_TRANSITION",
          400,
        );
      }
      if (
        (order.status === "refunded" || order.status === "cancelled") &&
        parsed.status === order.status
      ) {
        if (await productOrderHasStockStillOut(supabase, id)) {
          await restockProductOrderLineItems(supabase, id, {
            movementType: order.status === "refunded" ? "return" : "cancel",
            actorUserId: user.id,
            reason:
              order.status === "refunded"
                ? parsed.refund_reason ?? "Order refunded"
                : parsed.cancellation_reason ?? "Order cancelled by provider",
          });
        }
        if (order.status === "cancelled" && order.payment_status === "paid") {
          const sideEffects = await applyProductOrderCancelRefundSideEffects(
            supabase,
            getSupabaseAdmin(),
            order,
            {
              newStatus: "cancelled",
              cancellationReason:
                parsed.cancellation_reason ?? "Order cancelled by provider",
            },
          );
          if (sideEffects.giftRestoreFailed) {
            return errorResponse(
              "The order was cancelled, but the gift card was not returned yet. Cancel again to finish the return.",
              "GIFT_CARD_NOT_RETURNED",
              502,
            );
          }
          if (sideEffects.walletCreditFailed) {
            return errorResponse(
              "The order was cancelled, but the customer's wallet refund was not finished. Cancel again to finish the return.",
              "REFUND_PENDING",
              502,
            );
          }
        }
        return successResponse({
          order: redactBookingCustomerContact({ id, status: order.status }, canViewClients),
        });
      }
      if (
        parsed.status === "cancelled" &&
        order.payment_status === "partially_refunded"
      ) {
        return errorResponse(
          "This order was partially refunded. Use Refund remaining to close it — cancel is not available.",
          "PARTIALLY_REFUNDED_REFUND_REMAINING",
          400,
        );
      }
      if (parsed.status === "cancelled" && order.payment_status === "paid" && !parsed.cancellation_reason?.trim()) {
        return errorResponse(
          "Please include a cancellation reason for paid orders.",
          "CANCELLATION_REASON_REQUIRED",
          400,
        );
      }
      const { isUnpaidOnlinePaystackHold } = await import("@beautonomi/utils");
      if (
        UNPAID_ONLINE_BLOCKED_STATUSES.has(parsed.status) &&
        parsed.status !== order.status &&
        isUnpaidOnlinePaystackHold({
          order_source: order.order_source,
          payment_method: order.payment_method,
          payment_status: order.payment_status,
          status: order.status,
        })
      ) {
        return errorResponse(
          "This order has not been paid online yet. Wait for payment before fulfilling it, or cancel it.",
          "PAYMENT_REQUIRED",
          400,
        );
      }
      if (
        parsed.status !== order.status &&
        !productOrderStatusFitsFulfillment(parsed.status, order.fulfillment_type)
      ) {
        return errorResponse(
          parsed.status === "shipped"
            ? "Collection orders are marked ready for collection, then collected. They are not shipped."
            : "Delivery orders are marked shipped, then delivered. They are not ready for collection.",
          "FULFILLMENT_STATUS_MISMATCH",
          400,
        );
      }
      if (
        parsed.status === "refunded" &&
        order.payment_status !== "paid" &&
        order.payment_status !== "partially_refunded"
      ) {
        return errorResponse(
          "Only paid orders can be marked as refunded.",
          "INVALID_REFUND_STATUS",
          400,
        );
      }
      if (parsed.status === "refunded") {
        if (refundAmount <= 0 || refundAmount > remainingRefundable + 0.01) {
          return errorResponse(
            `Refund amount must be between 0 and ${remainingRefundable.toFixed(2)}.`,
            "INVALID_REFUND_AMOUNT",
            400,
          );
        }
        // Store credit needs a platform customer to credit. Walk-in sales
        // (customer_id NULL) must be refunded in person instead.
        if (refundMethod === "store_credit" && !order.customer_id) {
          return errorResponse(
            "This order has no customer account to credit. Refund in person (cash) instead.",
            "NO_WALLET_CUSTOMER",
            400,
          );
        }
        if (refundMethod === "cash" && !allowsInPersonProductOrderRefund(order)) {
          return errorResponse(
            "This order was paid online. Refund it to the original payment method so the card and wallet portions go back to the customer.",
            "REFUND_ORIGINAL_TENDER",
            400,
          );
        }
      }
    }

    if (
      parsed.status === "delivered" &&
      order.status !== "delivered" &&
      String(order.order_source ?? "") === "walk_in"
    ) {
      const delivery = await fulfillWalkInProductOrderDelivery({
        supabase: getSupabaseAdmin() as never,
        providerId,
        orderId: id,
        actorUserId: user.id,
      });
      if (delivery.ok === false) {
        return errorResponse(
          delivery.reason === "payment_not_settled"
            ? "The sale is not paid, so the products were not taken."
            : delivery.reason,
          "STOCK_ERROR",
          409,
        );
      }
    }

    // Build update payload
    const updatePayload: Record<string, any> = {};
    if (parsed.status) {
      updatePayload.status = parsed.status;
      if (parsed.status === "confirmed") updatePayload.confirmed_at = new Date().toISOString();
      if (parsed.status === "shipped") updatePayload.shipped_at = new Date().toISOString();
      if (parsed.status === "delivered") updatePayload.delivered_at = new Date().toISOString();
      if (parsed.status === "cancelled") {
        updatePayload.cancelled_at = new Date().toISOString();
        updatePayload.cancellation_reason = parsed.cancellation_reason ?? null;
      }
      if (parsed.status === "refunded") {
        if (isPartialRefund) delete updatePayload.status;
        updatePayload.payment_status = isPartialRefund ? "partially_refunded" : "refunded";
        updatePayload.refund_method = refundMethod;
        updatePayload.refunded_amount = cumulativeRefunded;
        updatePayload.refunded_at = new Date().toISOString();
        if (parsed.refund_reason) updatePayload.refund_reason = parsed.refund_reason;
        // §Product-refund-confirmation: in-person cash refunds to a real
        // customer account are flagged for confirmation/dispute (parity with
        // booking cash refunds). No wallet money moves — this is an audit trail.
        if (refundMethod === "cash" && order.customer_id) {
          updatePayload.refund_customer_confirmation_required = true;
          updatePayload.refund_confirmation_deadline_at = new Date(
            Date.now() + 48 * 60 * 60 * 1000,
          ).toISOString();
        }
      }
    }
    if (parsed.tracking_number) updatePayload.tracking_number = parsed.tracking_number;
    if (parsed.carrier) updatePayload.carrier = parsed.carrier;
    if (parsed.tracking_url !== undefined) {
      // Empty string = explicit clear; otherwise store the validated URL.
      updatePayload.tracking_url = parsed.tracking_url === "" ? null : parsed.tracking_url;
    }
    if (parsed.estimated_delivery_date)
      updatePayload.estimated_delivery_date = parsed.estimated_delivery_date;
    if (parsed.fulfillment_type) {
      const terminalOrder =
        TERMINAL_STATUSES.has(order.status) || String(order.status).toLowerCase() === "delivered";
      if (terminalOrder) {
        return errorResponse(
          "Cannot change fulfillment type on a completed order.",
          "INVALID_TRANSITION",
          400,
        );
      }
      updatePayload.fulfillment_type = parsed.fulfillment_type;
      if (
        !productOrderStatusFitsFulfillment(
          String(parsed.status ?? order.status),
          parsed.fulfillment_type,
        )
      ) {
        return errorResponse(
          "This order's current status does not match that fulfillment type.",
          "FULFILLMENT_STATUS_MISMATCH",
          400,
        );
      }
    }

    let updateQuery = (supabase.from("product_orders") as any).update(updatePayload).eq("id", id);
    if (movingRefundMoney) {
      // Claim the refund against the amount we validated, so a concurrent or double-submitted
      // refund cannot move money twice now that partial refunds leave the order active.
      updateQuery = updateQuery.eq("payment_status", order.payment_status);
      updateQuery =
        order.refunded_amount == null
          ? updateQuery.is("refunded_amount", null)
          : updateQuery.eq("refunded_amount", order.refunded_amount);
    }
    const { data: updated, error: updateErr } = await updateQuery
      .select(
        `${PRODUCT_ORDER_COLUMNS_WITHOUT_CONTACT}, customer:users!product_orders_customer_id_fkey(id, full_name)`,
      )
      .single();

    if (
      !updateErr &&
      updatePayload.status &&
      parsed.status &&
      parsed.status !== order.status
    ) {
      await syncProductOrderLinesToOrderStatus(supabase, id, parsed.status);
    }

    if (updateErr) {
      if (movingRefundMoney && (updateErr as { code?: string }).code === "PGRST116") {
        return errorResponse(
          "This order was updated by another refund. Reload it and try again.",
          "REFUND_CONFLICT",
          409,
        );
      }
      throw updateErr;
    }

    // Restock (+ `stock_movements` audit rows) and cancel the courier shipment only once
    // the cancel/refund is committed: restocking is not idempotent, so running it before
    // a wallet-failure rollback would restock again when the refund is retried.
    const applyTerminalStockAndShipping = async () => {
      if (!enteringTerminal) return;
      await restockProductOrderLineItems(supabase, id, {
        movementType: parsed.status === "refunded" ? "return" : "cancel",
        actorUserId: user.id,
        reason:
          parsed.status === "refunded"
            ? parsed.refund_reason ?? "Order refunded"
            : parsed.cancellation_reason ?? "Order cancelled by provider",
      });
      if (
        (order as { fulfillment_type?: string }).fulfillment_type === "delivery" &&
        ((order as { courier_shipment_id?: string | null }).courier_shipment_id ||
          (order as { tracking_number?: string | null }).tracking_number)
      ) {
        try {
          await cancelCourierShipmentForOrder(supabase, id);
        } catch (cancelErr) {
          console.warn("Courier shipment cancel failed:", cancelErr);
        }
      }
    };

    let onlineRefundedAmount = 0;
    let walletCreditIssued = 0;
    let walletFailedAfterTender = false;
    // Store-credit refunds return the card portion to the gateway when possible,
    // then credit wallet for the remainder (gift card → card; wallet + fallback → wallet).
    if (
      movingRefundMoney &&
      refundMethod === "store_credit" &&
      order.customer_id
    ) {
      const admin = getSupabaseAdmin();
      const tender = await splitProductOrderRefundTender(admin, order, {
        refundAmount,
        reason: parsed.refund_reason ?? "Order refunded",
        idempotencyKey: `product_order_refund_online:${id}${refundKeySuffix}`,
      });
      onlineRefundedAmount = tender.onlineRefundedAmount;
      if (tender.giftVoidFailed) {
        await (supabase.from("product_orders") as any)
          .update({
            payment_status: order.payment_status,
            status: order.status,
            refund_method: order.refund_method ?? null,
            refunded_amount: order.refunded_amount ?? null,
            refunded_at: order.refunded_at ?? null,
            refund_reason: order.refund_reason ?? null,
          })
          .eq("id", id);
        return errorResponse(
          "The gift card was not returned. The refund was not recorded.",
          "GIFT_CARD_NOT_RETURNED",
          502,
        );
      }
      const tenderMoved = tender.tenderMoved;
      if (tender.onlineRefundFailed) {
        console.warn(
          `[provider product-order refund] gateway refund failed for ${id}; wallet fallback`,
        );
      }
      const walletToCredit = tender.walletCreditAmount;
      const { error: walletError } =
        walletToCredit > 0
          ? await (admin.rpc as any)("wallet_credit_admin", {
              p_user_id: order.customer_id,
              p_amount: walletToCredit,
              p_currency: order.currency || LAST_RESORT_CURRENCY,
              p_description: `Refund for order ${order.order_number || id.slice(0, 8)}${parsed.refund_reason ? `: ${parsed.refund_reason}` : ""}`,
              p_reference_id: id,
              p_reference_type: "product_order_refund",
              p_tenant_id: order.tenant_id ?? null,
              p_idempotency_key: `product_order_refund:${id}${refundKeySuffix}`,
            })
          : { error: null };
      if (!walletError) {
        walletCreditIssued = walletToCredit;
      }
      if (walletError && tenderMoved) {
        // Card / gift money already went back — keep the order refunded (restock and
        // ledger reversal still apply) so it is not refunded twice on retry; the wallet
        // leg needs manual reconciliation.
        console.error(
          `[provider product-order refund] wallet credit failed after tender refund for ${id}:`,
          walletError,
        );
        walletFailedAfterTender = true;
      } else if (walletError) {
        // Roll back the refund flags so the operator can retry; the order stays
        // in its prior paid state rather than being marked refunded with no
        // wallet credit actually issued.
        await (supabase.from("product_orders") as any)
          .update({
            payment_status: order.payment_status,
            status: order.status,
            refund_method: order.refund_method ?? null,
            refunded_amount: order.refunded_amount ?? null,
            refunded_at: order.refunded_at ?? null,
            refund_reason: order.refund_reason ?? null,
          })
          .eq("id", id);
        return errorResponse(
          "Could not credit the customer's wallet. The refund was not recorded.",
          "WALLET_CREDIT_FAILED",
          500,
        );
      }
    }

    await applyTerminalStockAndShipping();

    // Reverse platform-held revenue on the ledger and credit wallet when cancelling
    // or refunding a paid order (shared with admin route).
    let cancelRefundWalletFailed = false;
    let cancelRefundGiftFailed = false;
    if (
      movingRefundMoney ||
      (enteringTerminal && parsed.status === "cancelled" && order.payment_status === "paid")
    ) {
      const sideEffects = await applyProductOrderCancelRefundSideEffects(
        supabase,
        getSupabaseAdmin(),
        order,
        {
          newStatus: parsed.status === "refunded" ? "refunded" : "cancelled",
          refundAmount,
          cancellationReason: parsed.cancellation_reason,
          refundReason: parsed.refund_reason,
          onlineRefundedAmount,
          walletCreditIssued,
        },
      );
      cancelRefundWalletFailed = sideEffects.walletCreditFailed;
      cancelRefundGiftFailed = sideEffects.giftRestoreFailed;
    } else if (enteringTerminal && parsed.status === "cancelled" && order.payment_status !== "paid") {
      const released = await releaseUnpaidProductOrderHolds(
        getSupabaseAdmin(),
        order,
        `Wallet refund (order cancelled before payment) ${order.order_number || id.slice(0, 8)}`,
      );
      cancelRefundWalletFailed = released.failed;
      if (released.failed || released.giftRestoreFailed) {
        cancelRefundGiftFailed = true;
        await (getSupabaseAdmin().from("product_orders") as any)
          .update({
            cancellation_reason: ABANDONED_ORDER_REFUND_STILL_DUE,
            updated_at: new Date().toISOString(),
          })
          .eq("id", id);
      }
    }

    if (cancelRefundGiftFailed) {
      return errorResponse(
        order.payment_status === "paid"
          ? "The order was cancelled, but the gift card was not returned yet. Cancel again to finish the return."
          : "The order was cancelled, but the gift card was not returned yet. The next check returns it.",
        "GIFT_CARD_NOT_RETURNED",
        502,
      );
    }
    if (cancelRefundWalletFailed) {
      return errorResponse(
        order.payment_status === "paid"
          ? "The order was cancelled, but the customer's wallet refund was not finished. Cancel again to finish the return."
          : "The order was cancelled, but the refund was not finished yet. The next check returns it.",
        "REFUND_PENDING",
        502,
      );
    }

    if (walletFailedAfterTender) {
      return errorResponse(
        "The card or gift card portion was refunded, but the wallet credit failed. Support will reconcile the remaining amount.",
        "WALLET_CREDIT_FAILED_PARTIAL",
        500,
      );
    }

    // Dispatch notification to customer based on status change
    if (parsed.status && parsed.status !== order.status && updated?.customer?.id) {
      const needsRefundConfirmation =
        parsed.status === "refunded" && refundMethod === "cash" && !!order.customer_id;

      if (
        NOTIFY_STATUSES.has(parsed.status as ProductOrderNotifyStatus) &&
        !needsRefundConfirmation
      ) {
        await dispatchProductOrderStatusNotification({
          supabase,
          customerId: updated.customer.id,
          status: parsed.status as ProductOrderNotifyStatus,
          orderId: id,
          orderNumber: String(updated.order_number ?? id.slice(0, 8)),
          tenantId: order.tenant_id ?? null,
          providerId,
          collectionLocationId: (updated as { collection_location_id?: string | null })
            .collection_location_id,
          cancellationReason: parsed.cancellation_reason,
          trackingNumber: parsed.tracking_number ?? (updated as { tracking_number?: string }).tracking_number,
          carrier: parsed.carrier ?? (updated as { carrier?: string }).carrier,
          trackingUrl:
            parsed.tracking_url ?? (updated as { tracking_url?: string | null }).tracking_url ?? null,
          estimatedDelivery:
            parsed.estimated_delivery_date ??
            (updated as { estimated_delivery_date?: string }).estimated_delivery_date,
          refundAmount: parsed.status === "refunded" ? refundAmount : null,
        });
      }

      // §Product-refund-confirmation: send the confirm/dispute request for
      // in-person cash refunds so the customer can flag a discrepancy.
      if (needsRefundConfirmation) {
        try {
          const { data: providerRow } = await (supabase.from("providers") as any)
            .select("business_name")
            .eq("id", providerId)
            .maybeSingle();
          const providerName =
            (providerRow as { business_name?: string } | null)?.business_name ?? "Your provider";
          const baseUrl =
            process.env.NEXT_PUBLIC_APP_URL?.replace(/\/$/, "") ?? "https://beautonomi.com";
          const { sendTemplateNotification } = await import(
            "@/lib/notifications/onesignal"
          );
          await sendTemplateNotification(
            "product_order_cash_refund_confirmation",
            [order.customer_id],
            {
              amount: `${order.currency || LAST_RESORT_CURRENCY} ${refundAmount.toFixed(2)}`,
              order_number: updated.order_number ?? id.slice(0, 8),
              order_id: id,
              provider_name: providerName,
              confirm_url: `${baseUrl}/account-settings/orders/${id}?refund_confirm=1`,
              dispute_url: `${baseUrl}/account-settings/orders/${id}?refund_dispute=1`,
            },
            ["push", "email", "sms"],
            { appType: "customer", tenantId: order.tenant_id ?? null },
          );
        } catch (confirmErr) {
          console.warn("Product order cash refund confirmation notify failed:", confirmErr);
        }
      }
    }

    const [updatedWithContact] = await mergeProductOrderContact(
      updated ? [updated] : [],
      canViewClients,
    );
    return successResponse({
      order: redactBookingCustomerContact(updatedWithContact ?? updated, canViewClients),
    });
  } catch (err) {
    return handleApiError(err, "Failed to update order");
  }
}
