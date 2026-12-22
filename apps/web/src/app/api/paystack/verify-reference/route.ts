import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import { addMoney } from "@beautonomi/utils";

import { NextRequest } from "next/server";
import {
  optionalAuthInApi,
  successResponse,
  notFoundResponse,
  handleApiError,
  errorResponse,
} from "@/lib/supabase/api-helpers";
import { getPaystackSecretKey } from "@/lib/payments/paystack-server";
import { convertFromSmallestUnit } from "@/lib/payments/paystack";
import { resolveTenantIdWithZaFallback } from "@/lib/tenant/resolve-tenant-from-db";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { resourceTenantMatchesHostTenant } from "@/lib/bookings/resolve-payment-tenant";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { processFailedPayment, processSuccessfulPayment } from "@/app/api/payments/webhook/_handlers/charge-success";
import {
  bookingPaymentAfterCharge,
  clientStatusForBookingPayment,
  isGuestSharePayment,
  bookingIdForClientStatus,
  recordedChargeClientStatus,
  resolveSettledChargeClientStatus,
} from "@/lib/payments/booking-payment-client-status";
import {
  mergeStoredCheckoutMetadata,
  normalizePaystackMetadata,
} from "@/lib/payments/normalize-paystack-metadata";
import { additionalChargeAmountStillDue, computeBookingOutstandingDisplay } from "@/lib/bookings/display-invariants";
import {
  sumAdditionalChargeTenderLegs,
  sumPendingWalletGiftBookingPayments,
} from "@/lib/bookings/ensure-wallet-gift-booking-payments";
import { resolveTenantIdForFinanceLedger } from "@/lib/finance/resolve-tenant-id-for-ledger";
import { recordProductOrderPayment } from "@/lib/orders/record-product-order-payment";
import { recordTerminalOrderPayment } from "@/lib/terminal/record-terminal-order-payment";

/**
 * GET /api/paystack/verify-reference?reference=...&booking_id=...
 *
 * Server-side verification against Paystack (see https://paystack.com/docs/payments/accept-payments/).
 * Replays idempotent fulfillment so redirects can reconcile before webhooks arrive.
 * When booking_id is provided, checks ownership and amount vs expected outstanding/charge.
 */
type PaystackVerifyApiResponse = {
  status: boolean;
  message?: string;
  data?: {
    status?: string;
    amount?: number;
    currency?: string;
    reference?: string;
    metadata?: Record<string, unknown>;
    fees?: number;
    customer?: {
      email?: string;
      customer_code?: string;
    };
  };
};

type ProductOrderPaymentRow = {
  tenant_id?: string | null;
  provider_id?: string | null;
  customer_id?: string | null;
  total_amount?: number | string | null;
  wallet_amount?: number | string | null;
  gift_card_amount?: number | string | null;
  payment_status?: string | null;
  payment_reference?: string | null;
};

type MaybeSingleProductOrderQuery<T> = {
  select(columns: string): {
    eq(column: string, value: string): {
      maybeSingle(): Promise<{ data: T | null; error: unknown }>;
    };
  };
};

type ProductOrdersReader<T> = {
  from(table: "product_orders"): MaybeSingleProductOrderQuery<T>;
};

export async function GET(request: NextRequest) {
  try {
    const { user } = await optionalAuthInApi(
      ["customer", "provider_owner", "provider_staff", "superadmin"],
      request
    );
    const tenantId = await resolveTenantIdWithZaFallback(request);
    const tenantRegion = await getTenantRegionConfig(tenantId);
    const lastResortCurrency = tenantRegion?.defaultCurrency ?? LAST_RESORT_CURRENCY;
    const { searchParams } = new URL(request.url);
    const reference =
      searchParams.get("reference")?.trim() ||
      searchParams.get("trxref")?.trim() ||
      searchParams.get("tx_ref")?.trim();
    const bookingIdParam = searchParams.get("booking_id")?.trim();
    const transactionId = searchParams.get("transaction_id");
    if (!reference) {
      return errorResponse("reference is required", "VALIDATION_ERROR", 400);
    }

    const adminEarly = getSupabaseAdmin();
    const { getOnlinePaymentCheckoutByReference } = await import(
      "@/lib/payments/online-payment-checkouts"
    );
    const checkoutRow = await getOnlinePaymentCheckoutByReference(reference);

    const sessionId = searchParams.get("session_id");
    const { shouldUseStripeOnlineVerify, verifyAndSettleOnlinePayment } = await import(
      "@/lib/payments/resolve-online-verify"
    );

    if (checkoutRow?.provider === "flutterwave") {
      const flwResult = await verifyAndSettleOnlinePayment(
        { reference, tenantId, sessionId, transactionId },
        adminEarly,
      );
      const capture = await bookingPaymentAfterCharge(adminEarly, reference, checkoutRow.metadata);
      const status = await resolveSettledChargeClientStatus({
        admin: adminEarly,
        reference,
        gatewayPaid: flwResult.paid,
        bookingId: capture.bookingId,
        paymentStatus: capture.payment_status,
        metadata: checkoutRow.metadata,
      });
      return successResponse({
        verified: status === "success",
        status,
        provider: "flutterwave",
        bookingId: bookingIdForClientStatus(
          checkoutRow.metadata as Record<string, unknown> | null,
          status,
          capture.bookingId,
        ),
        payment_status: capture.payment_status,
        paystackStatus: status === "success" ? "success" : "pending",
        message: status === "success" ? "Payment verified" : "Payment not complete yet",
      });
    }

    if (shouldUseStripeOnlineVerify(checkoutRow?.provider, sessionId)) {
      const stripeResult = await verifyAndSettleOnlinePayment(
        { reference, tenantId, sessionId },
        adminEarly,
      );
      const capture = await bookingPaymentAfterCharge(adminEarly, reference, checkoutRow?.metadata);
      const status = await resolveSettledChargeClientStatus({
        admin: adminEarly,
        reference,
        gatewayPaid: stripeResult.paid,
        bookingId: capture.bookingId,
        paymentStatus: capture.payment_status,
        metadata: checkoutRow?.metadata,
        unpaidStatus: stripeResult.provider === "stripe" ? "pending" : "error",
      });
      return successResponse({
        verified: status === "success",
        status,
        provider: stripeResult.provider ?? "stripe",
        bookingId: bookingIdForClientStatus(
          (checkoutRow?.metadata ?? null) as Record<string, unknown> | null,
          status,
          capture.bookingId,
        ),
        payment_status: capture.payment_status,
        paystackStatus: status === "success" ? "success" : "pending",
        message: status === "success" ? "Payment verified" : "Payment not complete yet",
      });
    }

    const secretKey = await getPaystackSecretKey({ tenantId });
    const paystackRes = await fetch(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
      {
        headers: { Authorization: `Bearer ${secretKey}` },
      }
    );

    const json = (await paystackRes.json()) as PaystackVerifyApiResponse;

    if (!paystackRes.ok || !json.status || !json.data) {
      return successResponse({
        verified: false,
        paystackStatus: json.data?.status ?? "unknown",
        message: json.message || "Could not verify transaction with Paystack",
      });
    }

    const d = json.data;
    const txStatus = d.status || "";
    const amountKobo = Number(d.amount ?? 0);
    const paystackCurrency = d.currency || lastResortCurrency;
    const amountInCurrency = convertFromSmallestUnit(amountKobo, paystackCurrency);
    const metadata = mergeStoredCheckoutMetadata(
      normalizePaystackMetadata(d.metadata),
      checkoutRow?.metadata,
    );
    const admin = getSupabaseAdmin();

    if (txStatus !== "success") {
      const gatewayStatus = txStatus.toLowerCase();
      if (
        gatewayStatus === "failed" ||
        gatewayStatus === "abandoned" ||
        gatewayStatus === "reversed"
      ) {
        const failMeta = mergeStoredCheckoutMetadata(
          normalizePaystackMetadata(d.metadata),
          checkoutRow?.metadata,
        );
        await processFailedPayment(
          { ...d, reference, metadata: failMeta, gateway_response: gatewayStatus },
          adminEarly,
        );
        const capture = await bookingPaymentAfterCharge(adminEarly, reference, failMeta);
        return successResponse({
          verified: false,
          status: "failed",
          paystackStatus: txStatus,
          bookingId: capture.bookingId,
          payment_status: capture.payment_status,
          message: "Payment was not completed",
        });
      }
      return successResponse({
        verified: false,
        status: "pending",
        paystackStatus: txStatus,
        message: "Payment is not complete yet",
      });
    }

    const productOrderId =
      typeof metadata.product_order_id === "string" && metadata.product_order_id.trim()
        ? metadata.product_order_id.trim()
        : null;
    if (productOrderId && !bookingIdParam) {
      const productOrders = admin as unknown as ProductOrdersReader<ProductOrderPaymentRow>;
      const { data: poBefore, error: poError } = await productOrders
        .from("product_orders")
        .select(
          "id, tenant_id, provider_id, customer_id, total_amount, wallet_amount, gift_card_amount, payment_status, payment_reference, currency, status",
        )
        .eq("id", productOrderId)
        .maybeSingle();

      if (poError || !poBefore) {
        return notFoundResponse("Product order not found");
      }

      const order = poBefore;

      if (!resourceTenantMatchesHostTenant(tenantId, order.tenant_id)) {
        return errorResponse(
          "This order belongs to a different market. Open checkout from the correct site or app for this order.",
          "TENANT_MISMATCH",
          403,
        );
      }

      if (user?.id && order.customer_id !== user.id) {
        return errorResponse(
          "You can only confirm payment for your own order.",
          "FORBIDDEN",
          403,
        );
      }

      const existingReference = order.payment_reference ?? null;
      const paymentStatus = String(order.payment_status ?? "").toLowerCase();
      if (paymentStatus !== "pending" && existingReference !== (d.reference ?? reference)) {
        return errorResponse(
          "This order does not require online payment.",
          "ORDER_NOT_PAYABLE",
          400,
        );
      }

      const fulfillmentStatus = String((order as { status?: string | null }).status ?? "").toLowerCase();
      if (
        fulfillmentStatus === "cancelled" ||
        fulfillmentStatus === "refunded" ||
        paymentStatus === "failed"
      ) {
        try {
          const { refundProductOrderUnpayableCharge } = await import(
            "@/lib/payments/refund-product-order-unpayable-charge"
          );
          await refundProductOrderUnpayableCharge(admin, {
            productOrderId,
            reference: String(d.reference ?? reference),
            amountMajor: amountInCurrency,
            currency: String((order as { currency?: string | null }).currency ?? paystackCurrency).toUpperCase(),
            tenantId: order.tenant_id ?? null,
            reason: "Paystack verify on closed product order",
          });
        } catch (refundErr) {
          console.error("[paystack/verify-reference] unpayable product order refund failed", refundErr);
        }
        return errorResponse(
          "This order does not require online payment.",
          "ORDER_NOT_PAYABLE",
          400,
        );
      }
      if (fulfillmentStatus !== "pending" && paymentStatus !== "paid") {
        return errorResponse(
          "This order does not require online payment.",
          "ORDER_NOT_PAYABLE",
          400,
        );
      }

      const { loadSuccessfulProductOrderCardCharges, priorProductOrderCardPayments, productOrderPaystackChargeIsAllowed } =
        await import("@/lib/payments/resolve-paystack-initialize-amount");
      const chargeReference = String(d.reference ?? reference);
      const recordedCharges = await loadSuccessfulProductOrderCardCharges(admin, productOrderId);
      if (recordedCharges.ok === false) {
        return errorResponse(
          "Could not confirm what has already been paid on this order.",
          "PAYMENT_LOOKUP_FAILED",
          500,
        );
      }
      const orderCurrency = (order as { currency?: string | null }).currency || paystackCurrency;
      const priorCharges = priorProductOrderCardPayments(recordedCharges.rows, chargeReference, orderCurrency);
      if (
        !productOrderPaystackChargeIsAllowed({
          total: Number(order.total_amount ?? 0),
          wallet: Number(order.wallet_amount ?? 0),
          gift: Number(order.gift_card_amount ?? 0),
          priorCardPayments: priorCharges.priorCardPayments,
          amountMajor: amountInCurrency,
          referenceAlreadyRecorded: priorCharges.referenceAlreadyRecorded,
          currency: orderCurrency,
        }) &&
        existingReference !== chargeReference
      ) {
        return successResponse({
          verified: false,
          paystackStatus: txStatus,
          message: "Paid amount does not match this order",
          code: "AMOUNT_MISMATCH",
        });
      }

      const payRecord = await recordProductOrderPayment({
        supabase: admin,
        productOrderId,
        reference: d.reference ?? reference,
        amountMajor: amountInCurrency,
        feesMajor: convertFromSmallestUnit(Number(d.fees ?? 0), paystackCurrency),
        source: "paystack_verify",
        provider: "paystack",
      });

      if (!payRecord.ok || payRecord.ledgerIncomplete) {
        return successResponse({
          verified: false,
          paystackStatus: txStatus,
          message: payRecord.ledgerIncomplete
            ? "Payment received but order ledger is incomplete. Please retry or contact support."
            : "Payment could not be applied to this order. Please retry or contact support.",
          code: payRecord.ledgerIncomplete ? "LEDGER_INCOMPLETE" : "PAYMENT_NOT_RECORDED",
          productOrderId,
          type: "product_order",
        });
      }

      const { notifyProductOrderPaidIfTransitioned } = await import(
        "@/lib/notifications/notify-product-order-paid"
      );
      await notifyProductOrderPaidIfTransitioned(admin, productOrderId, {
        transitionedToPaid: payRecord.transitionedToPaid,
      });

      return successResponse({
        verified: true,
        paystackStatus: txStatus,
        amount: amountInCurrency,
        currency: d.currency ?? lastResortCurrency,
        reference: d.reference ?? reference,
        metadata,
        productOrderId,
        type: "product_order",
      });
    }

    const terminalOrderId =
      typeof metadata.terminal_order_id === "string" && metadata.terminal_order_id.trim()
        ? metadata.terminal_order_id.trim()
        : null;
    if (terminalOrderId && !bookingIdParam) {
      const { data: termOrder, error: termErr } = await (admin.from("terminal_orders") as any)
        .select("id, tenant_id, provider_id, total_amount, invoice_status, paystack_reference, commercial_model")
        .eq("id", terminalOrderId)
        .maybeSingle();

      if (termErr || !termOrder) {
        return notFoundResponse("Terminal order not found");
      }

      const order = termOrder as {
        tenant_id?: string | null;
        provider_id?: string;
        total_amount?: number;
        invoice_status?: string;
        paystack_reference?: string | null;
        commercial_model?: string;
      };

      if (!resourceTenantMatchesHostTenant(tenantId, order.tenant_id)) {
        return errorResponse(
          "This order belongs to a different market.",
          "TENANT_MISMATCH",
          403,
        );
      }

      if (user?.id) {
        const { data: provAccess } = await admin
          .from("providers")
          .select("user_id")
          .eq("id", order.provider_id)
          .maybeSingle();
        if ((provAccess as { user_id?: string } | null)?.user_id !== user.id) {
          return errorResponse("You can only confirm payment for your own order.", "FORBIDDEN", 403);
        }
      }

      const existingReference = order.paystack_reference ?? null;
      if (
        String(order.invoice_status ?? "") === "paid" &&
        existingReference !== (d.reference ?? reference)
      ) {
        return errorResponse("This order does not require online payment.", "ORDER_NOT_PAYABLE", 400);
      }

      const expectedMajor = Number(order.total_amount ?? 0);
      if (
        Math.abs(amountInCurrency - expectedMajor) > 0.01 &&
        existingReference !== (d.reference ?? reference)
      ) {
        return successResponse({
          verified: false,
          paystackStatus: txStatus,
          message: "Paid amount does not match this order",
          code: "AMOUNT_MISMATCH",
        });
      }

      const payRecord = await recordTerminalOrderPayment({
        supabase: admin,
        terminalOrderId,
        reference: d.reference ?? reference,
        amountMajor: amountInCurrency,
        feesMajor: convertFromSmallestUnit(Number(d.fees ?? 0), paystackCurrency),
        commercialModel: (order.commercial_model ?? "once_off_purchase") as
          | "once_off_purchase"
          | "rental"
          | "subscription_bundle"
          | "lease_to_own"
          | "financed"
          | "promotional",
        source: "paystack_verify",
        provider: "paystack",
      });

      const { notifyTerminalOrderPaidIfTransitioned } = await import(
        "@/lib/terminal/notify-terminal-order-paid"
      );
      await notifyTerminalOrderPaidIfTransitioned(admin, terminalOrderId, {
        transitionedToPaid: payRecord.transitionedToPaid,
      });

      const { data: afterTerminal } = await (admin.from("terminal_orders") as any)
        .select("invoice_status")
        .eq("id", terminalOrderId)
        .maybeSingle();
      const terminalPaid =
        String((afterTerminal as { invoice_status?: string } | null)?.invoice_status ?? "").toLowerCase() ===
        "paid";

      return successResponse({
        verified: terminalPaid,
        status: terminalPaid ? "success" : "pending",
        paystackStatus: txStatus,
        amount: amountInCurrency,
        currency: d.currency ?? lastResortCurrency,
        reference: d.reference ?? reference,
        metadata,
        terminalOrderId,
        type: "terminal_order",
      });
    }

    if (!bookingIdParam) {
      await processSuccessfulPayment(
        {
          reference: d.reference ?? reference,
          metadata,
          amount: d.amount,
          fees: d.fees,
          customer: d.customer,
        },
        admin,
      );
      const recorded = await recordedChargeClientStatus(admin, metadata, String(d.reference ?? reference));
      const confirmed = recorded !== "pending";
      return successResponse({
        verified: confirmed,
        status: confirmed ? "success" : "pending",
        paystackStatus: txStatus,
        amount: amountInCurrency,
        currency: d.currency ?? lastResortCurrency,
        reference: d.reference ?? reference,
        metadata,
      });
    }

    const metaBookingId = (metadata.booking_id || metadata.bookingId) as string | undefined;
    if (metaBookingId && metaBookingId !== bookingIdParam) {
      return errorResponse(
        "This payment does not belong to this booking",
        "BOOKING_MISMATCH",
        403
      );
    }

    // §Customer-launch (audit 2026-04): honour Bearer tokens from
    // mobile clients (otherwise the RLS-scoped SELECT below silently
    // fails and every mobile payment verification gets "Booking not
    // found"). The `user` id used in the ownership check below is
    // already resolved via `requireRoleInApi(request)` above.
    const { data: booking, error: bookingError } = await admin
      .from("bookings")
      .select("id, tenant_id, customer_id, total_amount, total_paid, total_refunded, wallet_amount, gift_card_amount, payment_status, additional_charges(amount,status)")
      .eq("id", bookingIdParam)
      .single();

    if (bookingError || !booking) {
      return notFoundResponse("Booking not found");
    }

    if (!resourceTenantMatchesHostTenant(tenantId, booking.tenant_id)) {
      return errorResponse(
        "This booking belongs to a different market. Open checkout from the correct site or app for this booking.",
        "TENANT_MISMATCH",
        403,
      );
    }

    if (user?.id && booking.customer_id !== user.id) {
      return errorResponse("Forbidden", "FORBIDDEN", 403);
    }

    const paymentType = metadata.payment_type as string | undefined;
    const chargeId = (metadata.additional_charge_id || metadata.charge_id) as string | undefined;

    if (paymentType === "booking_remaining") {
      const pendingWalletGift = await sumPendingWalletGiftBookingPayments(admin, bookingIdParam, paystackCurrency);
      const remaining = computeBookingOutstandingDisplay({
        totalAmount: Number(booking.total_amount ?? 0),
        totalPaid: Number(booking.total_paid ?? 0),
        totalRefunded: Number((booking as any).total_refunded ?? 0),
        walletAmount: Number((booking as any).wallet_amount ?? 0),
        giftCardAmount: Number((booking as any).gift_card_amount ?? 0),
        unpaidAdditionalCharges: 0,
        paymentStatus: (booking as any).payment_status ?? null,
        pendingWalletGiftAmount: pendingWalletGift,
        currency: paystackCurrency,
      });

      const remainingTip = Math.max(0, Number(metadata.tip_amount ?? 0) || 0);
      if (remaining > 0.02) {
        if (Math.abs(amountInCurrency - addMoney(remaining, remainingTip, paystackCurrency)) > 0.02) {
          return successResponse({
            verified: false,
            paystackStatus: txStatus,
            message: "Paid amount does not match the outstanding balance",
            code: "AMOUNT_MISMATCH",
          });
        }
      }
    } else if (chargeId) {
      const { data: charge, error: chargeErr } = await admin
        .from("additional_charges")
        .select("id, amount, booking_id, status")
        .eq("id", chargeId)
        .eq("booking_id", bookingIdParam)
        .maybeSingle();

      if (chargeErr || !charge) {
        return notFoundResponse("Additional charge not found");
      }

      const ch = charge as { amount?: number; status?: string };
      const chargeStatus = String(ch.status ?? "").toLowerCase();
      if (chargeStatus === "refunded" || chargeStatus === "partially_refunded") {
        return successResponse({
          verified: false,
          paystackStatus: txStatus,
          message: "This additional charge has been refunded",
          code: "CHARGE_REFUNDED",
        });
      }
      if (chargeStatus !== "paid") {
        const chargeAmount = Number(ch.amount ?? 0);
        const held = await sumAdditionalChargeTenderLegs(admin, bookingIdParam, chargeId, paystackCurrency);
        const stillDue = additionalChargeAmountStillDue(
          chargeAmount,
          addMoney(held.wallet, held.gift, paystackCurrency),
          paystackCurrency,
        );
        const expectedFull = chargeAmount;
        const amountOk =
          Math.abs(amountInCurrency - expectedFull) <= 0.02 ||
          (stillDue > 0.02 && Math.abs(amountInCurrency - stillDue) <= 0.02);
        if (!amountOk) {
          return successResponse({
            verified: false,
            paystackStatus: txStatus,
            message: "Paid amount does not match this charge",
            code: "AMOUNT_MISMATCH",
          });
        }
      }
    }

    await processSuccessfulPayment(
      {
        reference: d.reference ?? reference,
        metadata,
        amount: d.amount,
        fees: d.fees,
        customer: d.customer,
      },
      admin,
    );

    const { data: afterPay } = await admin
      .from("bookings")
      .select("payment_status")
      .eq("id", bookingIdParam)
      .maybeSingle();
    const paymentStatus = String(
      (afterPay as { payment_status?: string | null } | null)?.payment_status ?? "pending",
    );
    const recorded = clientStatusForBookingPayment(paymentStatus) === "success";
    const guestShare = isGuestSharePayment({ payment_type: paymentType });
    const guestRecorded = guestShare
      ? await recordedChargeClientStatus(admin, metadata, String(d.reference ?? reference))
      : null;
    const confirmed = guestShare ? guestRecorded === "success" : recorded;

    return successResponse({
      verified: confirmed,
      status: confirmed ? "success" : "pending",
      paystackStatus: txStatus,
      payment_status: paymentStatus,
      bookingId: bookingIdParam,
      amount: amountInCurrency,
      currency: d.currency ?? lastResortCurrency,
      reference: d.reference ?? reference,
      metadata,
    });
  } catch (error) {
    return handleApiError(error, "Failed to verify payment");
  }
}
