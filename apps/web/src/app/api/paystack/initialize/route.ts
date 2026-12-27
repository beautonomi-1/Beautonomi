import { NextRequest } from "next/server";
import { successResponse, handleApiError, errorResponse, requireRoleInApi } from "@/lib/supabase/api-helpers";
import { isPaystackEnabledForTenant } from "@/lib/subscriptions/entitlements";
import { resolveTenantIdWithZaFallback } from "@/lib/tenant/resolve-tenant-from-db";
import { initializeOnlinePayment } from "@/lib/payments/online-payment";
import { generateTransactionReference } from "@/lib/payments/paystack";
import {
  paystackChannelsForInitialize,
  resolveHostedCheckoutCallbacks,
  resolveSaveCardForInitialize,
} from "@/lib/payments/resolve-paystack-hosted-callback";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { resourceTenantMatchesHostTenant } from "@/lib/bookings/resolve-payment-tenant";
import {
  resolveBookingPaystackAmount,
  resolveProductOrderPaystackAmount,
} from "@/lib/payments/resolve-paystack-initialize-amount";
import { revalidateBookingSlotBeforePayment } from "@/lib/bookings/revalidate-booking-slot-before-payment";
import { z } from "zod";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import { assertReportingCurrencyReady } from "@/lib/fx/assert-reporting-currency-ready";
import { assertTransactionalMarketAllowedForTenantId } from "@/lib/tenant/market-availability";
import { MAX_CLIENT_AMOUNT_MINOR } from "@/lib/payments/client-amount-bounds";

const initializeSchema = z
  .object({
    email: z.string().email("Invalid email address"),
    /**
     * Minor units. Ignored when paying for a product order or booking — server derives amount.
     * F-07: when used (free-form), it must be an integer within [100, MAX_CLIENT_AMOUNT_MINOR].
     */
    amount: z
      .number()
      .int("Amount must be a whole number of minor units")
      .min(100, "Minimum amount is 100")
      .max(MAX_CLIENT_AMOUNT_MINOR, `Maximum amount is ${MAX_CLIENT_AMOUNT_MINOR}`)
      .optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    /** Optional mobile/native return target. Must be a trusted app/web URL. */
    callback_url: z
      .string()
      .trim()
      .optional()
      .refine(
        (v) => {
          if (!v) return true;
          return (
            v.startsWith("https://") ||
            v.startsWith("http://") ||
            v.startsWith("customer://") ||
            v.startsWith("exp://")
          );
        },
        { message: "Invalid callback URL" },
      ),
  })
  .superRefine((val, ctx) => {
    const m = val.metadata || {};
    const hasProductOrder =
      typeof m.product_order_id === "string" && String(m.product_order_id).trim().length > 0;
    const hasBooking =
      (typeof m.bookingId === "string" && String(m.bookingId).trim().length > 0) ||
      (typeof m.booking_id === "string" && String(m.booking_id).trim().length > 0);
    if (!hasProductOrder && !hasBooking && (val.amount == null || val.amount < 100)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "amount is required (min 100) unless paying for a product order or booking",
        path: ["amount"],
      });
    }
  });

/**
 * POST /api/paystack/initialize
 * 
 * Initialize Paystack payment.
 * Accepts arbitrary metadata including save_card, booking IDs, etc.
 */
export async function POST(request: NextRequest) {
  try {
    let tenantId: string;
    try {
      tenantId = await resolveTenantIdWithZaFallback(request);
    } catch {
      return errorResponse(
        "This site is not configured for payments. Please use the correct market URL.",
        "TENANT_UNAVAILABLE",
        503,
      );
    }

    const supabaseAdmin = getSupabaseAdmin();
    const marketGuard = await assertTransactionalMarketAllowedForTenantId(
      request,
      supabaseAdmin,
      tenantId,
    );
    if (marketGuard) return marketGuard;

    const paystackEnabled = await isPaystackEnabledForTenant(tenantId);
    if (!paystackEnabled) {
      return errorResponse(
        "Online card payment is currently unavailable.",
        "FEATURE_DISABLED",
        403
      );
    }

    const { user } = await requireRoleInApi(["customer", "provider_owner", "provider_staff", "superadmin"], request);
    const body = initializeSchema.parse(await request.json());

    const rawMeta = body.metadata || {};
    const bookingIdForCallback =
      (typeof rawMeta.bookingId === "string" && rawMeta.bookingId.trim()
        ? rawMeta.bookingId.trim()
        : null) ||
      (typeof rawMeta.booking_id === "string" && rawMeta.booking_id.trim()
        ? rawMeta.booking_id.trim()
        : null);
    const appBaseUrl = (process.env.NEXT_PUBLIC_APP_URL || "https://beautonomi.com").replace(/\/$/, "");
    const customOfferIdRaw =
      typeof rawMeta.custom_offer_id === "string" && rawMeta.custom_offer_id.trim()
        ? rawMeta.custom_offer_id.trim()
        : null;
    const productOrderIdForCallback =
      typeof rawMeta.product_order_id === "string" && rawMeta.product_order_id.trim()
        ? rawMeta.product_order_id.trim()
        : null;
    const isProductOrder = rawMeta.type === "product_order" || Boolean(productOrderIdForCallback);

    const reference = generateTransactionReference("paystack_init", user.id);
    const successQuery: Record<string, string | undefined> = { reference };
    if (bookingIdForCallback) successQuery.booking_id = bookingIdForCallback;
    if (productOrderIdForCallback) successQuery.product_order_id = productOrderIdForCallback;
    const orderNumberRaw =
      typeof rawMeta.order_number === "string" && rawMeta.order_number.trim()
        ? rawMeta.order_number.trim()
        : undefined;
    if (orderNumberRaw) successQuery.order_number = orderNumberRaw;
    if (customOfferIdRaw) {
      successQuery.payment_type = "custom_offer";
      successQuery.offer_id = customOfferIdRaw;
    }

    let resumeHoldIdForCancel: string | null = null;
    if (bookingIdForCallback && !customOfferIdRaw && !isProductOrder) {
      const { findConsumedHoldIdForBooking } = await import(
        "@/app/api/public/bookings/_helpers/resolve-cached-booking-checkout"
      );
      resumeHoldIdForCancel = await findConsumedHoldIdForBooking(
        getSupabaseAdmin(),
        bookingIdForCallback,
      );
    }

    const hosted = resolveHostedCheckoutCallbacks({
      baseUrl: appBaseUrl,
      clientCallbackUrl: body.callback_url,
      defaultSuccessPath: isProductOrder ? "/shop/payment-callback" : "/checkout/success",
      defaultCancelPath: isProductOrder
        ? "/shop/cancelled"
        : customOfferIdRaw
          ? `/checkout/cancelled?payment_type=custom_offer&offer_id=${encodeURIComponent(customOfferIdRaw)}`
          : bookingIdForCallback
            ? `/checkout/cancelled?booking_id=${encodeURIComponent(bookingIdForCallback)}${
                resumeHoldIdForCancel
                  ? `&hold_id=${encodeURIComponent(resumeHoldIdForCancel)}`
                  : ""
              }`
            : "/checkout/cancelled",
      query: Object.keys(successQuery).length > 0 ? successQuery : undefined,
    });
    const callbackUrl = hosted.successUrl;

    const rawCancelAction =
      typeof rawMeta.cancel_action === "string" ? rawMeta.cancel_action.trim() : "";
    const cancelAction = rawCancelAction
      ? rawCancelAction.startsWith("/")
        ? `${appBaseUrl}${rawCancelAction}`
        : rawCancelAction.startsWith("customer://") || rawCancelAction.startsWith("exp://")
          ? hosted.cancelUrl
          : rawCancelAction
      : hosted.cancelUrl;
    const supabase = await getSupabaseServer(request);
    const tenantRegion = await getTenantRegionConfig(tenantId);
    const lastResortCurrency = (tenantRegion?.defaultCurrency ?? LAST_RESORT_CURRENCY).toUpperCase();

    const productOrderIdRaw =
      typeof rawMeta.product_order_id === "string" && rawMeta.product_order_id.trim()
        ? rawMeta.product_order_id.trim()
        : null;
    if (productOrderIdRaw) {
      const { data: po, error: poErr } = await supabase
        .from("product_orders")
        .select("id, tenant_id, customer_id")
        .eq("id", productOrderIdRaw)
        .maybeSingle();
      if (poErr || !po) {
        return errorResponse("Order not found", "NOT_FOUND", 404);
      }
      const poRow = po as { tenant_id?: string | null; customer_id?: string | null };
      if (!resourceTenantMatchesHostTenant(tenantId, poRow.tenant_id)) {
        return errorResponse(
          "This order belongs to a different market. Open checkout from the correct site or app for this order.",
          "TENANT_MISMATCH",
          403,
        );
      }
      if (poRow.customer_id !== user.id) {
        return errorResponse(
          "You do not have permission to pay for this order",
          "FORBIDDEN",
          403,
        );
      }
    }

    if (customOfferIdRaw && !productOrderIdRaw && !bookingIdForCallback) {
      const { data: offerRow, error: offerErr } = await supabase
        .from("custom_offers")
        .select("id, status, provider_id, request:custom_requests(customer_id, provider_id)")
        .eq("id", customOfferIdRaw)
        .maybeSingle();
      if (offerErr || !offerRow) {
        return errorResponse("Custom offer not found", "NOT_FOUND", 404);
      }
      const offer = offerRow as {
        provider_id?: string | null;
        request?: { customer_id?: string | null; provider_id?: string | null } | null;
      };
      const customerId =
        offer.request?.customer_id ?? null;
      if (customerId !== user.id) {
        return errorResponse(
          "You do not have permission to pay for this offer",
          "FORBIDDEN",
          403,
        );
      }
      const providerIdForTenant = offer.provider_id ?? offer.request?.provider_id ?? null;
      if (providerIdForTenant) {
        const { data: provRow } = await supabase
          .from("providers")
          .select("tenant_id")
          .eq("id", providerIdForTenant)
          .maybeSingle();
        if (
          !resourceTenantMatchesHostTenant(
            tenantId,
            (provRow as { tenant_id?: string | null } | null)?.tenant_id,
          )
        ) {
          return errorResponse(
            "This offer belongs to a different market. Open checkout from the correct site or app for this offer.",
            "TENANT_MISMATCH",
            403,
          );
        }
      }
    }

    const bookingIdFromMeta = bookingIdForCallback;
    if (bookingIdFromMeta && !productOrderIdRaw) {
      const { data: bookingRow, error: bookingErr } = await supabase
        .from("bookings")
        .select("id, tenant_id, customer_id")
        .eq("id", bookingIdFromMeta)
        .maybeSingle();
      if (bookingErr || !bookingRow) {
        return errorResponse("Booking not found", "NOT_FOUND", 404);
      }
      if (!resourceTenantMatchesHostTenant(tenantId, bookingRow.tenant_id)) {
        return errorResponse(
          "This booking belongs to a different market. Open checkout from the correct site or app for this booking.",
          "TENANT_MISMATCH",
          403,
        );
      }
      if (bookingRow.customer_id !== user.id) {
        return errorResponse(
          "You do not have permission to pay for this booking",
          "FORBIDDEN",
          403,
        );
      }
    }

    let paystackAmount = body.amount ?? 0;
    if (productOrderIdRaw) {
      const resolved = await resolveProductOrderPaystackAmount(supabase, productOrderIdRaw, user.id);
      if (resolved.ok === false) {
        return errorResponse(resolved.message, resolved.code, resolved.status);
      }
      paystackAmount = resolved.amountSmallestUnit;
    } else if (bookingIdFromMeta) {
      const adminForGuard = getSupabaseAdmin();
      const { data: bookingGuard } = await adminForGuard
        .from("bookings")
        .select("id, status, cancelled_at, cancellation_reason, customer_id")
        .eq("id", bookingIdFromMeta)
        .eq("customer_id", user.id)
        .maybeSingle();
      const guard = bookingGuard as {
        status?: string | null;
        cancelled_at?: string | null;
        cancellation_reason?: string | null;
      } | null;
      if (guard?.status === "cancelled" && guard.cancellation_reason === "Payment failed") {
        await adminForGuard
          .from("bookings")
          .update({
            status: "pending_payment",
            payment_status: "pending",
            cancelled_at: null,
            cancelled_by: null,
            cancellation_reason: null,
          })
          .eq("id", bookingIdFromMeta)
          .eq("status", "cancelled")
          .eq("cancellation_reason", "Payment failed");
      } else if (guard?.cancelled_at || guard?.status === "cancelled") {
        return errorResponse(
          "This booking was cancelled and cannot be paid.",
          "BOOKING_CANCELLED",
          409,
        );
      }
      const resolved = await resolveBookingPaystackAmount(supabase, bookingIdFromMeta, user.id);
      if (resolved.ok === false) {
        return errorResponse(resolved.message, resolved.code, resolved.status);
      }
      const slotOk = await revalidateBookingSlotBeforePayment(adminForGuard, bookingIdFromMeta);
      if (slotOk.ok === false) {
        return errorResponse(slotOk.message, slotOk.code, 409);
      }
      paystackAmount = resolved.amountSmallestUnit;
    }

    const admin = getSupabaseAdmin();

    let chargeCurrency = lastResortCurrency;
    if (bookingIdFromMeta) {
      const { data: bookingCurrencyRow } = await admin
        .from("bookings")
        .select("currency")
        .eq("id", bookingIdFromMeta)
        .maybeSingle();
      chargeCurrency = String(
        (bookingCurrencyRow as { currency?: string } | null)?.currency || lastResortCurrency,
      ).toUpperCase();
    } else if (productOrderIdRaw) {
      const { data: orderCurrencyRow } = await admin
        .from("product_orders")
        .select("currency")
        .eq("id", productOrderIdRaw)
        .maybeSingle();
      chargeCurrency = String(
        (orderCurrencyRow as { currency?: string } | null)?.currency || lastResortCurrency,
      ).toUpperCase();
    }

    const fxReady = await assertReportingCurrencyReady(admin, chargeCurrency);
    if (fxReady.ok === false) {
      return errorResponse(fxReady.message, fxReady.code, 503);
    }

    const saveCard = resolveSaveCardForInitialize(rawMeta);
    const setAsDefault = rawMeta.setAsDefault === "true" || rawMeta.setAsDefault === true;
    const channelExtras = paystackChannelsForInitialize({ saveCard });

    const lineItemName = bookingIdFromMeta
      ? "Booking payment"
      : productOrderIdRaw
        ? "Product order"
        : customOfferIdRaw
          ? "Custom offer"
          : "Payment";
    const data = await initializeOnlinePayment({
      tenantId,
      email: body.email,
      amountInSmallestUnit: paystackAmount,
      currency: chargeCurrency,
      reference,
      callbackUrl,
      lineItemName,
      saveCard,
      metadata: {
        ...rawMeta,
        ...(bookingIdFromMeta ? { booking_id: bookingIdFromMeta } : {}),
        save_card: saveCard,
        set_as_default: setAsDefault,
        customer_id: user.id,
        cancel_action: cancelAction,
        custom_fields: [
          ...(rawMeta.bookingId || rawMeta.booking_id
            ? [
                {
                  display_name: "Booking ID",
                  variable_name: "booking_id",
                  value: (typeof rawMeta.bookingId === "string" && rawMeta.bookingId
                    ? rawMeta.bookingId
                    : rawMeta.booking_id) as string,
                },
              ]
            : []),
        ],
      },
      ...(channelExtras.channels ? { channels: channelExtras.channels } : {}),
    });

    const paystackReference: string = data.reference;

    // M1 guard: persist Paystack reference back to source rows so reconciliation
    // and webhook processing can always find the row by reference.
    if (paystackReference) {
      if (bookingIdFromMeta) {
        await Promise.resolve(
          admin
            .from("bookings")
            .update({ payment_reference: paystackReference, payment_status: "pending" })
            .eq("id", bookingIdFromMeta)
        ).then(() => void 0).catch((err: unknown) =>
          console.error("[paystack/initialize] failed to persist booking payment_reference:", err),
        );
      } else if (productOrderIdRaw) {
        await Promise.resolve(
          admin
            .from("product_orders")
            .update({ payment_reference: paystackReference })
            .eq("id", productOrderIdRaw)
        ).then(() => void 0).catch((err: unknown) =>
          console.error("[paystack/initialize] failed to persist product_order payment_reference:", err),
        );
      }
    }

    return successResponse({
      authorization_url: data.authorizationUrl ?? "",
      reference: data.reference,
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return errorResponse(
        error.issues.map((e) => e.message).join(", "),
        "VALIDATION_ERROR",
        400
      );
    }
    return handleApiError(error, "Failed to initialize payment");
  }
}
