import { subtractMoney, addMoney } from "@beautonomi/utils";
import { NextRequest } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { requireAdminSection, successResponse, handleApiError, errorResponse  } from "@/lib/supabase/api-helpers";
import { ADMIN_SECTION_FINANCE } from "@/lib/admin-sections";
import { resolveAdminApiTenantId } from "@/lib/tenant/admin-request-tenant";
import { fetchBookingInAdminTenant } from "@/lib/tenant/admin-booking-tenant";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import { getTenantLocaleTagFromRegionConfig } from "@/lib/locale/tenant-locale";
import { issueAdminWalletRefund } from "@/lib/finance/issue-admin-wallet-refund";
import { refundableExcludingGiftStillDue } from "@/lib/bookings/settle-booking-cancellation";
import { visitClosedForGiftReturn } from "@/lib/bookings/gift-value-still-due";
import {
  lineUpBookingStockWithSavedStatus,
  restoreBookingRetailStock,
} from "@/lib/bookings/deduct-booking-retail-stock";
import { returnPackageSessionAfterCancel } from "@/lib/bookings/return-package-session-after-cancel";
import { clientMajorAmountSchema } from "@/lib/payments/client-amount-bounds";
import { allocateBookingRefundToAdditionalCharges } from "@/lib/bookings/allocate-booking-refund-to-additional-charges";

/**
 * POST /api/admin/bookings/[id]/refund
 *
 * Process a refund for a booking. Refunds always credit the customer's wallet
 * (use for next booking). Uses booking_refunds so
 * update_booking_payment_status trigger keeps totals in sync.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { user } = await requireAdminSection(ADMIN_SECTION_FINANCE, request);
    if (!user) throw new Error("Authentication required");
    const { id } = await params;
    const supabase = getSupabaseAdmin();
    if (!supabase) throw new Error("Admin client unavailable");
    const body = await request.json();

    const { amount, reason, substitute_reason: substituteReason } = body as {
      amount?: number;
      reason?: string;
      substitute_reason?: string | null;
    };

    const parsedAmount = clientMajorAmountSchema.safeParse(Number(amount));
    if (!parsedAmount.success) {
      return errorResponse("Invalid refund amount", "VALIDATION_ERROR", 400);
    }
    const refundAmount = parsedAmount.data;

    const tenantId = await resolveAdminApiTenantId(request);
    const loaded = await fetchBookingInAdminTenant(
      supabase,
      id,
      tenantId,
      "id, total_amount, total_paid, total_refunded, customer_id, booking_number, currency, payment_status, status, tenant_id, provider_id, wallet_amount, gift_card_amount, cancellation_settlement_error"
    );
    if ("error" in loaded) return loaded.error;

    const effectiveTenantId =
      (loaded.booking as { tenant_id?: string | null }).tenant_id ?? tenantId;
    const tenantRegion = effectiveTenantId ? await getTenantRegionConfig(effectiveTenantId) : null;
    const lastResortCurrency = tenantRegion?.defaultCurrency ?? LAST_RESORT_CURRENCY;
    const adminRefundLocale = getTenantLocaleTagFromRegionConfig(tenantRegion);

    const b = loaded.booking as {
      total_amount: number;
      total_paid?: number;
      total_refunded?: number;
      payment_status?: string;
      customer_id: string;
      booking_number: string;
      currency?: string;
      provider_id?: string | null;
      wallet_amount?: number;
      gift_card_amount?: number;
      status?: string | null;
      cancellation_settlement_error?: string | null;
    };

    const billAmount = Number(b.total_amount ?? 0);
    const alreadyRefunded = Number(b.total_refunded ?? 0);
    if (
      b.payment_status === "refunded" &&
      String(b.status ?? "") !== "cancelled" &&
      refundAmount + 0.01 >= billAmount &&
      alreadyRefunded + 0.01 >= billAmount
    ) {
      let stockReturned: Awaited<ReturnType<typeof restoreBookingRetailStock>> = [];
      try {
        stockReturned = await restoreBookingRetailStock(supabase, id);
      } catch (stockErr) {
        return errorResponse(
          stockErr instanceof Error
            ? `The refund was recorded, but the products could not be put back. ${stockErr.message}`
            : "The refund was recorded, but the products could not be put back. The visit was not cancelled.",
          "STOCK_ERROR",
          409,
        );
      }
      const { data: cancelledRows } = await supabase
        .from("bookings")
        .update({
          status: "cancelled",
          updated_at: new Date().toISOString(),
        })
        .eq("id", id)
        .neq("status", "cancelled")
        .select("id");
      if (!cancelledRows?.length) {
        try {
          await lineUpBookingStockWithSavedStatus(supabase, id, [], stockReturned);
        } catch (undoErr) {
          console.error("[admin refund] stock could not be lined up:", undoErr);
        }
      }
      if (cancelledRows?.length) {
        await returnPackageSessionAfterCancel(supabase, id);
        const { syncProviderCalendarAfterBookingChange } = await import(
          "@/lib/provider-portal/booking-calendar-change"
        );
        await syncProviderCalendarAfterBookingChange(supabase, id, "cancelled");
      }
      return successResponse({
        id: null,
        booking_id: id,
        amount: 0,
        already_refunded: true,
      });
    }

    if (b.payment_status !== "paid" && b.payment_status !== "partially_paid") {
      return errorResponse("Can only refund paid or partially paid bookings", "INVALID_STATUS", 400);
    }

    // Post-582 `total_paid` usually includes synthetic wallet/gift rows. Use the
    // larger coverage estimate so legacy rows still refund correctly without double-counting.
    const totalCollected = Math.max(
      Number(b.total_paid ?? 0),
      addMoney(Number(b.wallet_amount ?? 0), Number(b.gift_card_amount ?? 0)),
    );
    const availableForRefund = refundableExcludingGiftStillDue(
      subtractMoney(totalCollected, b.total_refunded ?? 0),
      b.cancellation_settlement_error,
      {
        giftCardAmount: Number(b.gift_card_amount ?? 0),
        visitClosed: visitClosedForGiftReturn(b.status),
      },
    );
    if (refundAmount > availableForRefund) {
      const displayCurrency = b.currency || lastResortCurrency;
      const fmtAvail = new Intl.NumberFormat(adminRefundLocale, {
        style: "currency",
        currency: displayCurrency,
      }).format(availableForRefund);
      return errorResponse(
        `Refund amount exceeds available refund amount (${fmtAvail})`,
        "VALIDATION_ERROR",
        400
      );
    }

    const { data: chargeRows } = await supabase
      .from("payment_transactions")
      .select("id, transaction_type, amount, refund_amount, created_at")
      .eq("booking_id", id)
      .in("status", ["success", "partially_refunded"])
      .in("transaction_type", ["charge", "additional_charge"])
      .order("created_at", { ascending: false });
    const charges = (chargeRows ?? []) as Array<{
      id: string;
      transaction_type?: string | null;
      amount?: unknown;
      refund_amount?: unknown;
    }>;
    const charge = charges.find((t) => t.transaction_type === "charge") ?? charges[0];

    const outcome = await issueAdminWalletRefund({
      supabase,
      tenantId: effectiveTenantId ?? tenantId,
      bookingId: id,
      amount: refundAmount,
      reason: reason || "Admin refund",
      actorUserId: user.id,
      actorRole: (user as { role?: string }).role || "superadmin",
      substituteReason: charge ? null : (substituteReason ?? null),
      ...(charge
        ? {
            transactionId: charge.id,
            originalChargeAmount: Math.max(0, Number(charge.amount ?? 0)),
            priorRefundAmount: Math.max(0, Number(charge.refund_amount ?? 0)),
          }
        : {
            bookingTenderMode: true,
            originalChargeAmount: totalCollected,
            priorRefundAmount: Number(b.total_refunded ?? 0),
          }),
    });

    if (outcome.success === false) {
      return errorResponse(outcome.error, outcome.code, outcome.httpStatus);
    }

    const refundId = outcome.refundId;
    await allocateBookingRefundToAdditionalCharges(supabase, { bookingId: id, refundId });

    if (refundAmount >= b.total_amount) {
      let stockReturned: Awaited<ReturnType<typeof restoreBookingRetailStock>> = [];
      try {
        stockReturned = await restoreBookingRetailStock(supabase, id);
      } catch (stockErr) {
        return errorResponse(
          stockErr instanceof Error
            ? `The refund was recorded, but the products could not be put back. ${stockErr.message}`
            : "The refund was recorded, but the products could not be put back. The visit was not cancelled.",
          "STOCK_ERROR",
          409,
        );
      }
      const { data: cancelledRows } = await supabase
        .from("bookings")
        .update({
          status: "cancelled",
          updated_at: new Date().toISOString(),
        })
        .eq("id", id)
        .neq("status", "cancelled")
        .select("id");
      if (!cancelledRows?.length) {
        try {
          await lineUpBookingStockWithSavedStatus(supabase, id, [], stockReturned);
        } catch (undoErr) {
          console.error("[admin refund] stock could not be lined up:", undoErr);
        }
      }
      if (cancelledRows?.length) {
        await returnPackageSessionAfterCancel(supabase, id);
        const { syncProviderCalendarAfterBookingChange } = await import(
          "@/lib/provider-portal/booking-calendar-change"
        );
        await syncProviderCalendarAfterBookingChange(supabase, id, "cancelled");
      }

      try {
        const { matchWaitlistOnCancellation } = await import("@/lib/waitlist/matching");
        await matchWaitlistOnCancellation(supabase, id);
      } catch (waitlistErr) {
        console.error("[admin refund cancel] waitlist matching failed:", waitlistErr);
      }
    }

    return successResponse({
      id: refundId,
      booking_id: id,
      amount: outcome.amount,
      ...(outcome.providerBalanceWarning
        ? { provider_balance_warning: outcome.providerBalanceWarning }
        : {}),
    });
  } catch (error) {
    return handleApiError(error, "Failed to process refund");
  }
}
