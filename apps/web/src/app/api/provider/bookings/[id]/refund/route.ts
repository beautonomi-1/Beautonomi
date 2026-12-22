import { bookingGiftVoidOutcome, visitClosedForGiftReturn } from "@/lib/bookings/gift-value-still-due";
import { subtractMoney, addMoney, roundCurrency } from "@beautonomi/utils";
import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { getProviderIdForUser, successResponse, notFoundResponse, handleApiError, errorResponse } from "@/lib/supabase/api-helpers";
import { requirePermission } from "@/lib/auth/requirePermission";
import { assertProviderUserCanAccessBookingBranch } from "@/lib/provider-booking/booking-branch-access";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import { resolveTenantIdForFinanceLedger } from "@/lib/finance/resolve-tenant-id-for-ledger";
import { mapMoneySqlError } from "@/lib/finance/map-money-sql-error";
import { resolveTenantIdWithZaFallback } from "@/lib/tenant/resolve-tenant-from-db";
import { bookingTenantMismatchResponse } from "@/lib/tenant/provider-matches-host";
import {
  computeInPersonRefundableCap,
  fetchBookingPaymentsForRefundCap,
  fetchCompletedInPersonRefundsTotal,
  computeRefundCaps,
  deriveRefundMethodFromCaps,
} from "@/lib/bookings/booking-refund-limits";
import {
  customerStoreCreditRefundNotice,
  refundableExcludingGiftStillDue,
  staffRefundIssuedNotice,
  walletStoreCreditAmountWhenVoidingGiftOnFullRefund,
} from "@/lib/bookings/settle-booking-cancellation";
import {
  cashRefundConfirmationDeadline,
  finalizeCashRefund,
  notifyCustomerCashRefundConfirmation,
} from "@/lib/bookings/cash-refund-confirmation";
import { getTenantLocaleTagFromRegionConfig } from "@/lib/locale/tenant-locale";
import { loadBookingRefundCoverage } from "@/lib/admin/booking-refund-coverage";
import { syncPaymentTransactionRefundState } from "@/lib/finance/sync-payment-transaction-refund";
import {
  completeAwaitingMachineRefund,
  createAwaitingYocoRefund,
  fetchAwaitingMachineRefunds,
  pickYocoRefundPaymentId,
  releaseAwaitingMachineRefunds,
  sumAwaitingMachineRefunds,
} from "@/lib/bookings/awaiting-machine-refunds";
import { assertCalendarScopeAllowsBooking } from "@/lib/auth/calendar-scope";
import { allocateBookingRefundToAdditionalCharges } from "@/lib/bookings/allocate-booking-refund-to-additional-charges";

/**
 * POST /api/provider/bookings/[id]/refund
 * 
 * Issue a refund for a booking
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    // Check permission to process payments (refunds)
    const permissionCheck = await requirePermission('issue_refunds', request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;

    const supabase = await getSupabaseServer(request);
    const supabaseAdmin = getSupabaseAdmin();
    const hostTenantId = await resolveTenantIdWithZaFallback(request);
    const { id: bookingId } = await params;
    const body = await request.json();

    // Group payments/refunds are settled through participant bookings so wallet,
    // gift-card, and audit ledgers stay tied to the charged customer.
    if (bookingId.startsWith("group:")) {
      return errorResponse(
        "Group booking refunds must be issued from the individual participant bookings so wallet credits and audit trails stay accurate.",
        "GROUP_REFUND_UNSUPPORTED",
        400,
      );
    }

    // Get provider ID
    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    const scopeGate = await assertCalendarScopeAllowsBooking(supabase, user.id, providerId, bookingId, request);
    if (scopeGate.allowed === false) return scopeGate.response;

    // Validate input
    const {
      reason,
      notes
    } = body;
    const requestedAmount = Number(body?.amount);

    // §Refund-method 2026-05: provider-initiated bookings (walk-ins, cash/Yoco
    // takings) need an in-person refund — hand the money back at the desk —
    // instead of force-crediting a platform wallet the customer may not even
    // have an account for. `store_credit` keeps the original wallet behaviour;
    // `cash` records the refund for audit/ledger WITHOUT a wallet credit.
    const rawMethod =
      typeof body?.refund_method === "string" ? body.refund_method.trim().toLowerCase() : "";
    let refundMethod: "store_credit" | "cash" | "original" | null = null;
    if (rawMethod === "cash" || rawMethod === "in_person" || rawMethod === "in-person") {
      refundMethod = "cash";
    } else if (
      rawMethod === "original" ||
      rawMethod === "terminal" ||
      rawMethod === "card" ||
      rawMethod === "paycloud"
    ) {
      refundMethod = "original";
    } else if (rawMethod === "store_credit" || rawMethod === "wallet") {
      refundMethod = "store_credit";
    } else if (rawMethod !== "") {
      return errorResponse(
        "refund_method must be 'store_credit', 'cash', or 'original' (card machine reversal)",
        "VALIDATION_ERROR",
        400,
      );
    }

    if (!requestedAmount || requestedAmount <= 0) {
      return errorResponse(
        "Refund amount must be greater than 0",
        "VALIDATION_ERROR",
        400
      );
    }

    if (!reason) {
      return errorResponse(
        "Refund reason is required",
        "VALIDATION_ERROR",
        400
      );
    }

    // Verify booking exists and belongs to provider
    const { data: booking, error: bookingError } = await supabase
      .from("bookings")
      .select(`
        id, 
        booking_number,
        ref_number,
        total_amount, 
        payment_status,
        provider_id, 
        customer_id,
        currency,
        tenant_id,
        location_id,
        loyalty_points_used,
        loyalty_points_redeemed,
        gift_card_amount,
        status
      `)
      .eq("id", bookingId)
      .eq("provider_id", providerId)
      .single();

    if (bookingError || !booking) {
      return notFoundResponse("Booking not found");
    }

    const bookingMarketMismatch = bookingTenantMismatchResponse(
      hostTenantId,
      (booking as { tenant_id?: string | null }).tenant_id,
    );
    if (bookingMarketMismatch) return bookingMarketMismatch;

    const branchAccess = await assertProviderUserCanAccessBookingBranch(
      supabaseAdmin,
      user.id,
      user.role,
      providerId,
      (booking as { location_id?: string | null }).location_id ?? null
    );
    if (branchAccess.allowed === false) {
      return errorResponse(branchAccess.message, "FORBIDDEN", 403);
    }

    const bookingTenantId = (booking as { tenant_id?: string | null }).tenant_id;
    const tenantRegion = bookingTenantId ? await getTenantRegionConfig(bookingTenantId) : null;
    const lastResortCurrency = tenantRegion?.defaultCurrency ?? LAST_RESORT_CURRENCY;
    const refundCurrencyCode = String(booking.currency || lastResortCurrency).trim().toUpperCase();
    const refundCurrency = /^[A-Z]{3}$/.test(refundCurrencyCode)
      ? refundCurrencyCode
      : lastResortCurrency;
    const amount = roundCurrency(requestedAmount, refundCurrency);
    const refundIntlLocale = getTenantLocaleTagFromRegionConfig(tenantRegion);
    const formatMoney = (value: number) =>
      new Intl.NumberFormat(refundIntlLocale, {
        style: "currency",
        currency: refundCurrency,
      }).format(value);

    // Check if booking is paid or partially paid (can refund both)
    if (
      booking.payment_status !== "paid" &&
      booking.payment_status !== "partially_paid" &&
      booking.payment_status !== "partially_refunded"
    ) {
      return errorResponse(
        "Can only refund paid or partially paid bookings",
        "INVALID_STATUS",
        400
      );
    }

    // Include wallet/gift coverage without double-counting newer synthetic
    // booking_payments rows that already feed total_paid.
    const { data: bookingData } = await supabase
      .from("bookings")
      .select("total_paid, total_refunded, wallet_amount, gift_card_amount, cancellation_settlement_error")
      .eq("id", bookingId)
      .single();

    const totalPaid = bookingData?.total_paid || 0;
    const walletPaid = (bookingData as { wallet_amount?: number } | null)?.wallet_amount || 0;
    const giftPaid = (bookingData as { gift_card_amount?: number } | null)?.gift_card_amount || 0;
    const totalRefunded = bookingData?.total_refunded || 0;
    const totalCollectedAllSources = Math.max(totalPaid, addMoney(walletPaid, giftPaid, refundCurrency));
    const availableForRefund = refundableExcludingGiftStillDue(
      subtractMoney(totalCollectedAllSources, totalRefunded, refundCurrency),
      (bookingData as { cancellation_settlement_error?: string | null } | null)
        ?.cancellation_settlement_error,
      {
        giftCardAmount: giftPaid,
        visitClosed: visitClosedForGiftReturn((booking as { status?: string | null }).status),
      },
    );

    // Validate refund amount
    if (amount > availableForRefund) {
      return errorResponse(
        `Refund amount (${formatMoney(amount)}) exceeds available refund amount (${formatMoney(availableForRefund)})`,
        "INVALID_AMOUNT",
        400
      );
    }

    const bookingPayments = await fetchBookingPaymentsForRefundCap(
      supabaseAdmin,
      bookingId,
      (booking as { tenant_id?: string | null }).tenant_id,
    );

    const refundCaps = await computeRefundCaps(supabaseAdmin, bookingId, {
      customer_id: booking.customer_id,
      total_paid: totalPaid,
      total_refunded: totalRefunded,
      wallet_amount: walletPaid,
      gift_card_amount: giftPaid,
      tenant_id: (booking as { tenant_id?: string | null }).tenant_id,
    });
    if (refundMethod == null) {
      const derived = deriveRefundMethodFromCaps(amount, refundCaps);
      if (!derived) {
        return errorResponse(
          "Select a refund method (wallet credit, cash, or card machine).",
          "REFUND_METHOD_REQUIRED",
          400,
        );
      }
      refundMethod = derived;
    }
    if (refundMethod === "store_credit" && amount > refundCaps.onlineCap + 0.01) {
      return errorResponse(
        `Wallet refunds are limited to ${formatMoney(refundCaps.onlineCap)} paid online on this booking. Refund in-person amounts as cash or on the card machine.`,
        "WALLET_REFUND_CAP_EXCEEDED",
        400,
      );
    }

    const recordOnly =
      body?.record_only === true ||
      body?.record_only === "true" ||
      body?.record_only === 1;

    // An open Yoco obligation (booking cancelled back to card) already holds this
    // money in the in-person cap; recording completes that row instead of adding one.
    const awaitingMachineRefunds = await fetchAwaitingMachineRefunds(supabaseAdmin, bookingId);
    const awaitingMachineTotal = sumAwaitingMachineRefunds(awaitingMachineRefunds);
    const awaitingMachineRefund =
      refundMethod === "original" && recordOnly ? (awaitingMachineRefunds[0] ?? null) : null;
    if (awaitingMachineRefund && amount > awaitingMachineRefund.amount + 0.01) {
      return errorResponse(
        `Record the outstanding Yoco machine refund of ${formatMoney(awaitingMachineRefund.amount)} first.`,
        "AWAITING_MACHINE_REFUND_AMOUNT",
        400,
      );
    }

    const completedInPersonRefunds = await fetchCompletedInPersonRefundsTotal(supabaseAdmin, bookingId);
    const inPersonCap = computeInPersonRefundableCap(bookingPayments, completedInPersonRefunds);
    // Cash handed back instead of the machine refund releases the obligation below.
    const cashCap = computeInPersonRefundableCap(
      bookingPayments,
      Math.max(0, subtractMoney(completedInPersonRefunds, awaitingMachineTotal)),
    );

    if (refundMethod === "cash" && amount > cashCap) {
      return errorResponse(
        `Cash refunds are limited to ${formatMoney(cashCap)} collected in person on this booking. Amounts paid online must be refunded as wallet credit.`,
        "CASH_REFUND_CAP_EXCEEDED",
        400,
      );
    }

    const coveredByAwaiting =
      awaitingMachineRefunds.length > 0 && amount <= awaitingMachineTotal + 0.01;
    if (refundMethod === "original" && !coveredByAwaiting && amount > inPersonCap) {
      return errorResponse(
        `Card machine refunds are limited to ${formatMoney(inPersonCap)} collected on a terminal for this booking. Online portions should be refunded as wallet credit.`,
        "TERMINAL_REFUND_CAP_EXCEEDED",
        400,
      );
    }

    const linkedPaymentId =
      typeof body?.payment_id === "string" && body.payment_id.trim()
        ? body.payment_id.trim()
        : typeof body?.booking_payment_id === "string" && body.booking_payment_id.trim()
          ? body.booking_payment_id.trim()
          : null;

    if (refundMethod === "original" && linkedPaymentId) {
      const linked = bookingPayments.find((p) => String((p as { id?: string }).id ?? "") === linkedPaymentId);
      const provider = String(linked?.payment_provider ?? "").toLowerCase();
      if (!linked || (provider !== "paycloud" && provider !== "yoco")) {
        return errorResponse(
          "Select a card machine payment to reverse to the customer's card.",
          "INVALID_PAYMENT_FOR_TERMINAL_REFUND",
          400,
        );
      }
    }

    const requiresCustomerConfirmation = refundMethod === "cash" && !!booking.customer_id;

    // Terminal reverse: send REFUND to PayCloud. Settlement writes booking_refunds
    // via webhook/reconcile — do not insert a completed booking_refund here or the
    // customer is told the money is returning while nothing hits the machine.
    if (refundMethod === "original" && !recordOnly) {
      const linkedForTerminal =
        linkedPaymentId != null
          ? bookingPayments.find((p) => String((p as { id?: string }).id ?? "") === linkedPaymentId)
          : null;
      const linkedProvider = String(
        (linkedForTerminal as { payment_provider?: string } | undefined)?.payment_provider ?? "",
      ).toLowerCase();

      if (linkedProvider === "yoco") {
        await createAwaitingYocoRefund(supabaseAdmin, {
          bookingId,
          amount,
          paymentId: linkedPaymentId ?? pickYocoRefundPaymentId(bookingPayments),
          reason,
          createdBy: user.id,
          currency: refundCurrency,
        });
        return errorResponse(
          "Complete this refund in the Yoco app or on your Yoco machine, then record it here with record only.",
          "YOCO_REFUND_ON_MACHINE",
          400,
        );
      }

      const { data: pcPayments } = await supabaseAdmin
        .from("provider_paycloud_payments")
        .select(
          "id, amount, tip_amount, cashback_amount, terminal_id, status, trans_type, metadata, merchant_order_no",
        )
        .eq("provider_id", providerId)
        .eq("booking_id", bookingId)
        .eq("status", "successful")
        .order("created_at", { ascending: false })
        .limit(10);

      const linkedRef = String(
        (linkedForTerminal as { payment_provider_id?: string } | undefined)?.payment_provider_id ?? "",
      ).split(":")[0];

      let salePayment = (pcPayments ?? []).find((p) => {
        const tt = Number(p.trans_type ?? 1);
        return tt === 1 || tt === 11;
      });

      if (linkedProvider === "paycloud" && linkedRef) {
        salePayment =
          (pcPayments ?? []).find((p) => {
            const row = p as { id?: string; merchant_order_no?: string };
            const tt = Number(p.trans_type ?? 1);
            if (tt !== 1 && tt !== 11) return false;
            return row.id === linkedRef || row.merchant_order_no === linkedRef;
          }) ?? salePayment;
      }

      if (!salePayment) {
        const paidByYoco = bookingPayments.some(
          (p) =>
            String(p.payment_provider ?? "").toLowerCase() === "yoco" &&
            (p.status === "completed" || p.status === "partially_refunded"),
        );
        if (paidByYoco) {
          await createAwaitingYocoRefund(supabaseAdmin, {
            bookingId,
            amount,
            paymentId: pickYocoRefundPaymentId(bookingPayments),
            reason,
            createdBy: user.id,
            currency: refundCurrency,
          });
          return errorResponse(
            "Complete this refund in the Yoco app or on your Yoco machine, then record it here with record only.",
            "YOCO_REFUND_ON_MACHINE",
            400,
          );
        }
        return errorResponse(
          "No card machine payment found to reverse on this booking. Use wallet credit, or complete the refund on the machine and record it as a card refund.",
          "NO_TERMINAL_PAYMENT",
          400,
        );
      }

      const { initiatePaycloudRefund } = await import("@/lib/payments/initiate-paycloud-refund");
      const { getPaycloudNotifyUrl } = await import("@/lib/payments/paycloud-credentials");
      const initiate = await initiatePaycloudRefund({
        supabase: supabaseAdmin,
        providerId,
        paymentId: salePayment.id,
        amount,
        processedBy: user.id,
        notifyUrl: getPaycloudNotifyUrl(request),
        terminalId: salePayment.terminal_id,
      });

      if (initiate.ok === false) {
        return errorResponse(
          initiate.message ||
            "Could not start the card machine refund. Complete it on the machine, then record it as a card refund.",
          initiate.code || "TERMINAL_REFUND_FAILED",
          initiate.status >= 400 ? initiate.status : 400,
        );
      }

      return successResponse({
        refund: null,
        refund_method: "original",
        paycloud_refund: initiate.refundPayment,
        pending_terminal: true,
        message: `Refund of ${formatMoney(amount)} sent to the card machine — follow the prompts. The booking updates when the machine confirms.`,
        fully_refunded: false,
      });
    }

    const walletTenantId = await resolveTenantIdForFinanceLedger(supabaseAdmin, {
      tenant_id: (booking as { tenant_id?: string | null }).tenant_id,
      provider_id: (booking as { provider_id?: string | null }).provider_id ?? null,
    });

    // Wave 1.2 (audit 2026-04 final 100/100): money-safe ordering.
    //
    // Insert as `pending` first. The ledger trigger
    // `create_finance_ledger_from_booking_refund` (migration 490) only
    // posts to finance_transactions when status='completed', so the
    // ledger row will not exist if wallet credit fails. The booking
    // payment status trigger `update_booking_payment_status` only counts
    // `completed` refunds, so the booking is also untouched until success.
    const defaultNotes =
      refundMethod === "cash"
        ? "Provider refund – returned to customer in person"
        : refundMethod === "original"
          ? "Provider refund – recorded after card machine reversal"
          : "Provider refund – credited to customer wallet";
    const linkedProviderForRecord = String(
      (linkedPaymentId
        ? bookingPayments.find((p) => String((p as { id?: string }).id ?? "") === linkedPaymentId)
        : undefined
      )?.payment_provider ?? "",
    ).toLowerCase();
    const isYocoMachineRecord =
      refundMethod === "original" &&
      recordOnly &&
      (linkedProviderForRecord === "yoco" ||
        (!linkedPaymentId &&
          bookingPayments.some(
            (p) =>
              String(p.payment_provider ?? "").toLowerCase() === "yoco" &&
              (p.status === "completed" || p.status === "partially_refunded"),
          )));

    let refund: Record<string, unknown> | null = null;
    let refundError: { message?: string } | null = null;
    if (awaitingMachineRefund) {
      const completed = await completeAwaitingMachineRefund(supabaseAdmin, awaitingMachineRefund, {
        amount,
        reason,
        notes: notes || null,
        recordedBy: user.id,
        currency: refundCurrency,
      });
      if (completed.ok === false) {
        return errorResponse(completed.message, "REFUND_ERROR", 400);
      }
      const { data: completedRow } = await supabaseAdmin
        .from("booking_refunds")
        .select()
        .eq("id", completed.refundId)
        .single();
      refund = (completedRow as Record<string, unknown> | null) ?? { id: completed.refundId };
    } else {
      const inserted = await supabaseAdmin
        .from("booking_refunds")
        .insert({
          booking_id: bookingId,
          payment_id: linkedPaymentId,
          amount,
          reason,
          refund_method: refundMethod,
          status: "pending",
          notes: notes || defaultNotes,
          created_by: user.id,
          customer_confirmation_required: requiresCustomerConfirmation,
          confirmation_deadline_at: requiresCustomerConfirmation
            ? cashRefundConfirmationDeadline()
            : null,
          ...(isYocoMachineRecord ? { machine_refund_provider: "yoco" } : {}),
        })
        .select()
        .single();
      refund = (inserted.data as Record<string, unknown> | null) ?? null;
      refundError = inserted.error;
    }

    if (refundError || !refund) {
      console.error("Error creating refund record:", refundError);
      const mapped = mapMoneySqlError(refundError);
      if (mapped) {
        return errorResponse(mapped.message, mapped.code, mapped.status);
      }
      return errorResponse("Failed to create refund record", "REFUND_ERROR", 500);
    }

    const refundId = (refund as { id: string }).id;

    // Move the money. For `store_credit` we credit the customer's wallet (the
    // only side-effect that can fail); if it fails we mark the refund `failed`
    // and return 5xx without ever flipping it to `completed`, so the ledger
    // trigger never fires. For `cash` (in-person) there is no wallet movement —
    // the provider hands the money back; we only record it for audit + ledger.
    let giftCardRestored: boolean | "unknown" | undefined;
    if (
      refundMethod === "store_credit" &&
      giftPaid > 0 &&
      addMoney(totalRefunded, amount) + 0.01 >= totalCollectedAllSources
    ) {
      try {
        const { data, error } = await (supabaseAdmin.rpc as any)("void_gift_card_redemption", {
          p_booking_id: bookingId,
        });
        if (error) giftCardRestored = "unknown";
        else {
          const outcome = bookingGiftVoidOutcome(data);
          giftCardRestored = outcome === "restored" ? true : outcome === "spent" ? false : "unknown";
        }
      } catch (voidErr) {
        console.warn("Gift card void before store-credit refund failed:", voidErr);
        giftCardRestored = "unknown";
      }
    }
    const walletCreditAmount =
      refundMethod === "store_credit"
        ? walletStoreCreditAmountWhenVoidingGiftOnFullRefund({
            refundAmount: amount,
            giftCardCollected: giftPaid,
            totalRefundedBefore: totalRefunded,
            totalCollectedAllSources,
            giftCardRestored,
            currency: refundCurrency,
          })
        : amount;
    let walletPaidToCustomer = walletCreditAmount;
    let giftCardReturnedToCustomer = false;

    if (refundMethod === "store_credit") {
      if (!booking.customer_id) {
        await supabaseAdmin
          .from("booking_refunds")
          .update({
            status: "failed",
            notes: "No customer account on this booking; use an in-person (cash) refund instead.",
          })
          .eq("id", refundId);
        return errorResponse(
          "This booking has no customer account to credit. Refund in person (cash) instead.",
          "NO_WALLET_CUSTOMER",
          400,
        );
      }
      const { error: walletError } = await (supabaseAdmin.rpc as any)("wallet_credit_admin", {
        p_user_id: booking.customer_id,
        p_amount: walletCreditAmount,
        p_currency: booking.currency || lastResortCurrency,
        p_description: `Refund for booking ${booking.booking_number || booking.ref_number || bookingId.slice(0, 8)}: ${reason}`,
        p_reference_id: bookingId,
        p_reference_type: "booking_refund",
        p_tenant_id: walletTenantId,
        p_idempotency_key: `provider_booking_refund:${refundId}`,
      });

      if (walletError) {
        console.error("Wallet credit failed; marking refund failed:", walletError);
        await supabaseAdmin
          .from("booking_refunds")
          .update({
            status: "failed",
            notes: `Wallet credit failed: ${walletError.message}`,
          })
          .eq("id", refundId);
        return errorResponse(
          "Failed to credit customer wallet. Refund recorded as failed; please retry.",
          "WALLET_ERROR",
          500,
        );
      }
    }

    if (refundMethod !== "original" && awaitingMachineTotal > 0.01) {
      await releaseAwaitingMachineRefunds(
        supabaseAdmin,
        bookingId,
        amount,
        refundMethod === "cash"
          ? "Closed — refunded in cash instead of on the Yoco machine"
          : "Closed — refunded to wallet instead of on the Yoco machine",
        refundCurrency,
      );
    }

    if (requiresCustomerConfirmation) {
      const { data: providerRow } = await supabaseAdmin
        .from("providers")
        .select("business_name")
        .eq("id", providerId)
        .maybeSingle();
      const providerName =
        (providerRow as { business_name?: string } | null)?.business_name ?? "Your provider";
      const bookingRef =
        booking.ref_number || booking.booking_number || bookingId.slice(0, 8).toUpperCase();

      try {
        await notifyCustomerCashRefundConfirmation({
          customerId: booking.customer_id!,
          bookingId,
          bookingNumber: String(bookingRef),
          refundId,
          amountFormatted: formatMoney(amount),
          providerName,
          tenantId: (booking as { tenant_id?: string | null }).tenant_id,
        });
      } catch (notifErr) {
        console.warn("Failed to send cash refund confirmation request:", notifErr);
      }

      try {
        await supabaseAdmin.from("booking_events").insert({
          booking_id: bookingId,
          event_type: "refund_pending_confirmation",
          event_data: { refund_id: refundId, amount, reason, refund_method: refundMethod },
          created_by: user.id,
        });
      } catch (eventErr) {
        console.warn("Failed to create pending refund booking event:", eventErr);
      }

      return successResponse({
        refund,
        refund_method: refundMethod,
        pending_customer_confirmation: true,
        message: `Cash refund of ${formatMoney(amount)} recorded — awaiting customer confirmation`,
        fully_refunded: false,
      });
    }

    if (refundMethod === "cash") {
      const finalizeResult = await finalizeCashRefund(supabaseAdmin, refundId, bookingId, user.id);
      if (finalizeResult.error) {
        return errorResponse(finalizeResult.error, "FINALIZE_ERROR", 500);
      }
    } else if (refundMethod === "original") {
      if (!awaitingMachineRefund) {
        const { error: finalizeErr } = await supabaseAdmin
          .from("booking_refunds")
          .update({ status: "completed" })
          .eq("id", refundId);
        if (finalizeErr) {
          return errorResponse("Failed to finalise card refund record.", "FINALIZE_ERROR", 500);
        }
      }
      try {
        const { syncBookingRefundTransactions } = await import(
          "@/lib/finance/sync-booking-refund-transactions"
        );
        await syncBookingRefundTransactions(supabaseAdmin, bookingId, reason, user.id);
      } catch (syncErr) {
        console.warn("Failed to sync payment transaction after terminal refund:", syncErr);
      }
    }

    // Keep full-refund detection aligned with the same all-source coverage cap.
    const newTotalRefunded = addMoney(totalRefunded, amount);
    const isFullyRefunded = newTotalRefunded >= totalCollectedAllSources;

    if (isFullyRefunded) {
      try {
        if (booking.customer_id) {
          const { finishCancellationLoyalty, markLoyaltyStillDue } = await import(
            "@/lib/bookings/settle-booking-cancellation"
          );
          const loyalty = await finishCancellationLoyalty(
            supabaseAdmin,
            {
              id: bookingId,
              customer_id: booking.customer_id,
              booking_number: (booking as { booking_number?: string | null }).booking_number,
            },
            "provider",
          );
          await markLoyaltyStillDue(supabaseAdmin, bookingId, loyalty.stillDue);
        }
      } catch (loyaltyErr) {
        console.warn("Failed to restore loyalty points on full refund:", loyaltyErr);
      }

      const giftCardAmount = Number((booking as { gift_card_amount?: number | null }).gift_card_amount ?? 0);
      if (giftCardRestored === true) giftCardReturnedToCustomer = true;
      if (giftCardAmount > 0) {
        let giftReturned = false;
        let giftFailed = false;
        try {
          const { data, error } = await (supabaseAdmin.rpc as any)("void_gift_card_redemption", {
            p_booking_id: bookingId,
          });
          if (error) {
            giftFailed = true;
            console.warn("Gift card void on full provider refund failed:", error);
          } else if (bookingGiftVoidOutcome(data) === "restored") {
            giftReturned = true;
          } else if (bookingGiftVoidOutcome(data) === "unknown") {
            giftFailed = true;
          }
        } catch (gcErr) {
          giftFailed = true;
          console.warn("Gift card void on full provider refund failed:", gcErr);
        }
        if (giftReturned) {
          giftCardReturnedToCustomer = true;
          await supabaseAdmin
            .from("bookings")
            .update({ gift_card_amount: 0, gift_card_id: null })
            .eq("id", bookingId);
        } else if (
          refundMethod === "store_credit" &&
          giftCardRestored === "unknown" &&
          !giftFailed
        ) {
          const heldBack = Math.max(0, subtractMoney(amount, walletCreditAmount));
          if (heldBack > 0.009 && booking.customer_id) {
            const { error: giftCreditErr } = await (supabaseAdmin.rpc as any)("wallet_credit_admin", {
              p_user_id: booking.customer_id,
              p_amount: heldBack,
              p_currency: booking.currency || lastResortCurrency,
              p_description: `Gift card value for booking ${booking.booking_number || booking.ref_number || bookingId.slice(0, 8)}: ${reason}`,
              p_reference_id: bookingId,
              p_reference_type: "booking_refund",
              p_tenant_id: walletTenantId,
              p_idempotency_key: `provider_booking_refund_gift:${refundId}`,
            });
            if (giftCreditErr) {
              const { markGiftCardValueStillDue } = await import(
                "@/lib/bookings/settle-booking-cancellation"
              );
              await markGiftCardValueStillDue(supabaseAdmin, bookingId, heldBack);
            } else {
              walletPaidToCustomer = addMoney(walletPaidToCustomer, heldBack);
            }
          }
        } else if (giftFailed && refundMethod === "store_credit" && giftCardRestored === "unknown") {
          const heldBack = Math.max(0, subtractMoney(amount, walletCreditAmount));
          const { markGiftCardValueStillDue, markGiftCardStillHeld } = await import(
            "@/lib/bookings/settle-booking-cancellation"
          );
          if (heldBack > 0.009) await markGiftCardValueStillDue(supabaseAdmin, bookingId, heldBack);
          else await markGiftCardStillHeld(supabaseAdmin, bookingId, true);
        } else if (giftFailed) {
          const { markGiftCardStillHeld } = await import("@/lib/bookings/settle-booking-cancellation");
          await markGiftCardStillHeld(supabaseAdmin, bookingId, true);
        }
      }
    }

    const giftHeldOut = Math.max(0, subtractMoney(amount, walletCreditAmount));
    const refundRecordedAmount =
      refundMethod === "store_credit" && giftHeldOut > 0.009 && !giftCardReturnedToCustomer
        ? walletPaidToCustomer
        : amount;

    if (refundMethod === "store_credit") {
      // The ledger row is written when status becomes completed, so the amount
      // has to be the value that has actually moved. A restored gift is included.
      // A gift that is still held is not.
      const { error: finalizeErr } = await supabaseAdmin
        .from("booking_refunds")
        .update({ status: "completed", amount: refundRecordedAmount })
        .eq("id", refundId);

      if (finalizeErr) {
        console.error("Refund finalize failed after wallet credit:", finalizeErr);
        if (walletPaidToCustomer > 0.009 && booking.customer_id) {
          const { revertWalletRefundCreditAfterFinalizeFailure } = await import(
            "@/lib/bookings/revert-wallet-refund-credit"
          );
          const revert = await revertWalletRefundCreditAfterFinalizeFailure(supabaseAdmin, {
            refundId,
            bookingId,
            customerId: booking.customer_id,
            amount: walletPaidToCustomer,
            currency: booking.currency || lastResortCurrency,
            tenantId: walletTenantId ?? null,
            finalizeErrorMessage: finalizeErr.message,
          });
          if (revert.reverted) {
            return errorResponse(
              "Refund could not be finalised; the wallet credit was reverted. Please retry.",
              "FINALIZE_ERROR",
              500,
            );
          }
          return errorResponse(
            "Refund credited to wallet but failed to finalise and could not be reverted. Do not retry — finance has been notified.",
            "FINALIZE_ERROR_UNREVERTED",
            500,
          );
        }
        await supabaseAdmin
          .from("booking_refunds")
          .update({
            status: "failed",
            notes: `Finalize failed (${finalizeErr.message})`,
          })
          .eq("id", refundId);
        return errorResponse("Failed to finalise the refund.", "FINALIZE_ERROR", 500);
      }

      try {
        const coverage = await loadBookingRefundCoverage(supabaseAdmin, bookingId);
        await syncPaymentTransactionRefundState({
          supabase: supabaseAdmin,
          bookingId,
          cumulativeRefundAmount: coverage.walletCreditedTotal,
          reason,
          actorUserId: user.id,
        });
      } catch (syncErr) {
        console.warn("Failed to sync payment transaction after provider wallet refund:", syncErr);
      }
    }

    try {
      await supabaseAdmin.from("booking_events").insert({
        booking_id: bookingId,
        event_type: "refunded",
        event_data: {
          refund_id: refundId,
          amount: refundRecordedAmount,
          reason,
          refund_method: refundMethod,
        },
        created_by: user.id,
      });
      await supabaseAdmin.from("booking_events").insert({
        booking_id: bookingId,
        event_type: "refund_issued_by_staff",
        event_data: {
          refund_id: refundId,
          amount: refundRecordedAmount,
          reason,
          refund_method: refundMethod,
          caps: refundCaps,
          actor_user_id: user.id,
        },
        created_by: user.id,
      });
    } catch (eventErr) {
      console.warn("Failed to create refund booking event:", eventErr);
    }

    const bookingRef = booking.ref_number || booking.booking_number || bookingId.slice(0, 8).toUpperCase();
    const storeCreditNotice =
      refundMethod === "store_credit"
        ? customerStoreCreditRefundNotice({
            walletAmount: walletPaidToCustomer,
            giftReturned: giftCardReturnedToCustomer,
            bookingRef,
            formatAmount: formatMoney,
          })
        : null;
    const staffNotice = staffRefundIssuedNotice({
      method: refundMethod,
      amount,
      walletAmount: walletPaidToCustomer,
      giftReturned: giftCardReturnedToCustomer,
      bookingRef,
      formatAmount: formatMoney,
    });
    const notifyTitle =
      refundMethod === "cash"
        ? "Refund processed"
        : refundMethod === "original"
          ? "Refund to your card"
          : storeCreditNotice?.title ?? "Refund added to wallet";
    const notifyMessage =
      refundMethod === "cash"
        ? `A refund of ${formatMoney(amount)} for booking ${bookingRef} has been returned to you in person.`
        : refundMethod === "original"
          ? `A refund of ${formatMoney(amount)} for booking ${bookingRef} is on its way back to your card. It may take a few days to appear on your statement.`
          : storeCreditNotice?.message ?? "";
    const notifyUrl =
      storeCreditNotice?.title === "Gift card returned"
        ? `/account-settings/bookings/${bookingId}?focus=refund`
        : refundMethod === "cash" || refundMethod === "original"
          ? `/account-settings/bookings/${bookingId}?focus=refund`
          : "/account-settings/wallet";
    try {
      const { notifyProviderTeamUsers } = await import("@/lib/notifications/notify-provider-team");
      await notifyProviderTeamUsers(providerId, {
        type: "staff_refund_issued",
        title: "Refund issued",
        message: staffNotice.message,
        data: {
          booking_id: bookingId,
          refund_id: refundId,
          amount: staffNotice.amount,
          refund_method: refundMethod,
        },
      }, { managersOnly: true, push: true });
    } catch (staffNotifyErr) {
      console.warn("Failed to notify staff about the refund:", staffNotifyErr);
    }
    if (!awaitingMachineRefund) {
      await allocateBookingRefundToAdditionalCharges(supabaseAdmin, { bookingId, refundId });
    }

    if (booking.customer_id) {
      try {
        const { insertNotification } = await import("@/lib/notifications/insert-notification");
        await insertNotification({
          user_id: booking.customer_id,
          type: "refund_processed",
          title: notifyTitle,
          message: notifyMessage,
          data: {
            booking_id: bookingId,
            booking_ref: bookingRef,
            refund_id: (refund as { id: string }).id,
            amount: refundMethod === "store_credit" ? walletPaidToCustomer : amount,
            reason,
            refund_method: refundMethod,
          },
          action_url: notifyUrl,
        });
        const { sendToUser } = await import("@/lib/notifications/onesignal");
        await sendToUser(
          booking.customer_id,
          {
            title: notifyTitle,
            message: notifyMessage,
            data: { type: "refund_processed", booking_id: bookingId, refund_id: (refund as { id: string }).id },
            url: notifyUrl,
          },
          ["push"],
          { appType: "customer" },
        );
      } catch (notifError) {
        console.warn("Failed to create refund notification:", notifError);
      }
    }

    return successResponse({
      refund,
      refund_method: refundMethod,
      message:
        refundMethod === "cash"
          ? `Refund of ${formatMoney(amount)} recorded as returned in person`
          : refundMethod === "original"
            ? `Refund of ${formatMoney(amount)} recorded as returned to the customer's card`
            : staffNotice.message,
      fully_refunded: isFullyRefunded,
    });
  } catch (error) {
    return handleApiError(error, "Failed to process refund");
  }
}
