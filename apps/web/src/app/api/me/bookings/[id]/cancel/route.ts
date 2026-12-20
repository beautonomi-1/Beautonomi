import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { successResponse, handleApiError, requireAuthInApi } from "@/lib/supabase/api-helpers";
import { loadCancellationOutcomeForBooking } from "@/lib/bookings/load-cancellation-outcome";
import {
  assertCancellationAllowed,
  cancellationNoticeFromGroupChild,
  cancellationNoticeFromSettlement,
  settleParamsFromCancellationOutcome,
} from "@/lib/bookings/cancellation-outcome-bridge";
import { recordSettledWalletOnCancelEvent } from "@/lib/bookings/record-settled-cancel-event-wallet";
import {
  settleBookingCancellation,
  type BookingFinancialSnapshot,
} from "@/lib/bookings/settle-booking-cancellation";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import {
  lineUpBookingStockWithSavedStatus,
  restoreBookingRetailStock,
} from "@/lib/bookings/deduct-booking-retail-stock";
import { returnPackageSessionAfterCancel } from "@/lib/bookings/return-package-session-after-cancel";
import { trackServer } from "@/lib/analytics/amplitude/server";
import {
  hasPendingRescheduleReplacement,
  RESCHEDULE_IN_PROGRESS_MESSAGE,
} from "@/lib/bookings/reschedule-carry-over";
import { EVENT_BOOKING_CANCELLED } from "@/lib/analytics/amplitude/types";

/**
 * POST /api/me/bookings/[id]/cancel
 * 
 * Cancel a booking (subject to cancellation policy)
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { user } = await requireAuthInApi(request);
    const { id: bookingId } = await params;

    const supabase = await getSupabaseServer(request);
    const adminSupabase = getSupabaseAdmin();

    // Load booking (include version + pricing for cancellation fee / total validation trigger).
    // group_booking_id is included so we can recalculate the group total when a
    // non-primary participant cancels their own booking.
    const { data: booking, error: bookingError } = await supabase
      .from('bookings')
      .select(
        'id, provider_id, tenant_id, location_type, scheduled_at, created_at, status, customer_id, version, booking_number, subtotal, discount_amount, tax_amount, service_fee_amount, travel_fee, tip_amount, total_amount, total_paid, total_refunded, wallet_amount, gift_card_amount, currency, cancellation_fee, customer_package_entitlement_id, loyalty_points_used, loyalty_points_redeemed, loyalty_points_earned, group_booking_id'
      )
      .eq('id', bookingId)
      .single();

    if (bookingError || !booking) {
      return handleApiError(
        new Error("Booking not found"),
        "Booking not found",
        "NOT_FOUND",
        404
      );
    }

    // Verify user owns the booking
    if (booking.customer_id !== user.id) {
      return handleApiError(
        new Error("Unauthorized"),
        "You can only cancel your own bookings",
        "UNAUTHORIZED",
        403
      );
    }

    if (await hasPendingRescheduleReplacement(adminSupabase, bookingId)) {
      return handleApiError(
        new Error("Reschedule in progress"),
        RESCHEDULE_IN_PROGRESS_MESSAGE,
        "RESCHEDULE_IN_PROGRESS",
        409
      );
    }

    const { outcome, error: outcomeError } = await loadCancellationOutcomeForBooking(
      supabase,
      bookingId,
      "customer",
    );
    if (outcomeError || !outcome) {
      return handleApiError(new Error("Booking not found"), "Booking not found", "NOT_FOUND", 404);
    }
    const gate = assertCancellationAllowed(outcome);
    if (!gate.ok) {
      return handleApiError(
        new Error(gate.message),
        gate.message,
        gate.code,
        gate.httpStatus,
      );
    }
    const policy = outcome.policy;

    // Get request body for optional fields
    let body: { reason?: string; version?: number } = {};
    try {
      body = await request.json().catch(() => ({}));
    } catch {
      // Body is optional
    }

    type BookingRow = { version?: number };
    if (body.version !== undefined && (booking as BookingRow).version !== body.version) {
      return handleApiError(
        new Error("Booking was modified by another user"),
        "This booking was modified by another user. Please refresh and try again.",
        "CONFLICT",
        409
      );
    }

    type FinancialBooking = {
      subtotal?: number | null;
      discount_amount?: number | null;
      tax_amount?: number | null;
      service_fee_amount?: number | null;
      travel_fee?: number | null;
      tip_amount?: number | null;
      total_amount?: number | null;
      currency?: string | null;
    };
    const bFin = booking as FinancialBooking;
    const { data: provForCurrency } = await adminSupabase
      .from("providers")
      .select("tenant_id")
      .eq("id", booking.provider_id)
      .maybeSingle();
    const tenantRegionForCancel = provForCurrency?.tenant_id
      ? await getTenantRegionConfig(provForCurrency.tenant_id)
      : null;
    const cancelCurrency =
      (bFin.currency as string) || tenantRegionForCancel?.defaultCurrency || LAST_RESORT_CURRENCY;
    const bookingTotal = Number(bFin.total_amount ?? 0);
    const isLate = outcome.isLate;
    const cancellationFeeApplied =
      (outcome as { leadFeeRetained?: number }).leadFeeRetained ?? outcome.feeRetained;
    const walletRefundAmount =
      (outcome as { leadWalletRefund?: number }).leadWalletRefund ?? outcome.walletRefund;

    const financialSnapshot: BookingFinancialSnapshot = {
      id: bookingId,
      provider_id: booking.provider_id,
      customer_id: booking.customer_id,
      booking_number: (booking as { booking_number?: string | null }).booking_number,
      tenant_id:
        (booking as { tenant_id?: string | null }).tenant_id ??
        provForCurrency?.tenant_id ??
        null,
      subtotal: bFin.subtotal,
      discount_amount: bFin.discount_amount,
      tax_amount: bFin.tax_amount,
      service_fee_amount: bFin.service_fee_amount,
      travel_fee: bFin.travel_fee,
      tip_amount: bFin.tip_amount,
      total_amount: bookingTotal,
      total_paid: (booking as { total_paid?: number | null }).total_paid,
      total_refunded: (booking as { total_refunded?: number | null }).total_refunded,
      wallet_amount: (booking as { wallet_amount?: number | null }).wallet_amount,
      gift_card_amount: (booking as { gift_card_amount?: number | null }).gift_card_amount,
      loyalty_points_used: (booking as { loyalty_points_used?: number | null }).loyalty_points_used,
      loyalty_points_redeemed: (booking as { loyalty_points_redeemed?: number | null })
        .loyalty_points_redeemed,
      loyalty_points_earned: (booking as { loyalty_points_earned?: number | null }).loyalty_points_earned,
    };

    const currentVersion = (booking as BookingRow).version ?? 0;
    let stockReturned: Awaited<ReturnType<typeof restoreBookingRetailStock>> = [];
    try {
      stockReturned = await restoreBookingRetailStock(adminSupabase, bookingId);
    } catch (stockErr) {
      return handleApiError(
        stockErr instanceof Error ? stockErr : new Error("Product stock could not be restored"),
        "Product stock could not be restored. The visit was not cancelled.",
        "STOCK_ERROR",
        409,
      );
    }
    const { data: updatedRows, error: updateError } = await adminSupabase
      .from('bookings')
      .update({
        status: 'cancelled',
        cancelled_at: new Date().toISOString(),
        cancelled_by: user.id,
        cancellation_reason: body.reason || 'Customer cancellation',
        cancellation_fee: cancellationFeeApplied,
        version: currentVersion + 1,
        updated_at: new Date().toISOString(),
      })
      .eq('id', bookingId)
      .eq('version', currentVersion)
      .select();

    if (updateError || !updatedRows || updatedRows.length === 0) {
      try {
        await lineUpBookingStockWithSavedStatus(adminSupabase, bookingId, [], stockReturned);
      } catch (undoErr) {
        return handleApiError(
          undoErr instanceof Error ? undoErr : new Error("Product stock could not be deducted"),
          "This booking changed, and the product stock could not be put back in line with it.",
          "STOCK_ERROR",
          409,
        );
      }
    }

    if (updateError) {
      throw updateError;
    }

    if (!updatedRows || updatedRows.length === 0) {
      return handleApiError(
        new Error("Booking was modified concurrently"),
        "This booking was updated by someone else. Please refresh and try again.",
        "CONFLICT",
        409
      );
    }

    const updatedBooking = updatedRows[0];

    const { syncProviderCalendarAfterBookingChange } = await import(
      "@/lib/provider-portal/booking-calendar-change"
    );
    await syncProviderCalendarAfterBookingChange(adminSupabase, bookingId, "cancelled");

    const entitlementId = (booking as { customer_package_entitlement_id?: string | null })
      .customer_package_entitlement_id;
    if (entitlementId) {
      await returnPackageSessionAfterCancel(adminSupabase, bookingId);
    }

    // Create booking event
    await adminSupabase.from('booking_events').insert({
      booking_id: bookingId,
      event_type: 'cancelled',
      event_data: {
        cancelled_by: user.id,
        policy_applied: policy.id,
        grace_window_used: outcome.penaltyWaivedReason === "grace",
        penalty_waived_reason: outcome.penaltyWaivedReason ?? null,
        is_late_cancellation: isLate,
        cancellation_fee_applied: cancellationFeeApplied,
        wallet_refund_amount: walletRefundAmount,
      },
      created_by: user.id,
    });

    // Create audit log entry
    try {
      const { data: userData } = await supabase
        .from("users")
        .select("full_name, email")
        .eq("id", user.id)
        .single();

      await adminSupabase
        .from("booking_audit_log")
        .insert({
          booking_id: bookingId,
          event_type: "cancelled",
          event_data: {
            previous_status: booking.status,
            new_status: "cancelled",
            field: "status",
            old_value: booking.status,
            new_value: "cancelled",
            cancelled_by: "customer",
            cancellation_reason: body.reason || 'Customer cancellation',
            policy_applied: policy.id,
            is_late_cancellation: isLate,
            cancellation_fee_applied: cancellationFeeApplied,
          },
          created_by: user.id,
          created_by_name: userData?.full_name || userData?.email || "Customer",
        });
    } catch (auditError) {
      // Log but don't fail the request if audit logging fails
      console.error("Failed to create audit log entry:", auditError);
    }

    // Check if this is the primary-contact booking for a group.
    // Use maybeSingle() so a missing row returns null instead of an error
    // (single() throws PGRST116 "0 rows" when no group exists for this booking).
    const { data: groupBookingData } = await adminSupabase
      .from('group_bookings')
      .select('id, status')
      .eq('primary_contact_booking_id', bookingId)
      .maybeSingle();

    const isGroupBooking = !!groupBookingData;

    const { sendCancellationNotification } = await import('@/lib/bookings/notifications');
    let groupLeadNotice: ReturnType<typeof cancellationNoticeFromSettlement> | null = null;

    // §Group-booking-qa 2026-05: when a non-primary participant cancels their
    // individual booking the group continues but its total_price becomes stale
    // (it still included the cancelled participant's service price). Recalculate
    // best-effort using the admin client (RLS would block participant reads).
    const nonPrimaryGroupId =
      !isGroupBooking && (booking as { group_booking_id?: string | null }).group_booking_id
        ? (booking as { group_booking_id: string }).group_booking_id
        : null;
    if (nonPrimaryGroupId) {
      try {
        const { data: participantRow } = await adminSupabase
          .from('booking_participants')
          .select('id')
          .eq('group_booking_id', nonPrimaryGroupId)
          .eq('booking_id', bookingId)
          .maybeSingle();

        if (participantRow?.id) {
          const { cancelGroupBookingParticipant } = await import(
            '@/lib/bookings/group-booking-cancellation'
          );
          await cancelGroupBookingParticipant(
            adminSupabase,
            bookingId,
            participantRow.id as string,
            user.id,
            body.reason || 'Customer cancellation',
            { bookingAlreadyCancelled: true },
          );
        }

        const { tryRecalculateGroupBookingTotal } = await import(
          '@/lib/bookings/recalculate-group-total'
        );
        await tryRecalculateGroupBookingTotal(adminSupabase, nonPrimaryGroupId);
        const { syncGroupBookingStatusFromChildren } = await import(
          '@/lib/bookings/group-booking'
        );
        await syncGroupBookingStatusFromChildren(adminSupabase, nonPrimaryGroupId);
      } catch (recalcErr) {
        console.warn('[cancel] non-primary group total/status sync failed:', recalcErr);
      }
    }

    // If group booking, cancel entire group and notify all participants
    if (isGroupBooking && groupBookingData) {
      let leadNoticeSent = false;
      try {
        const { cancelGroupBooking, getGroupBookingParticipantsForCancellation } = await import('@/lib/bookings/group-booking-cancellation');
        const childSettlements = await cancelGroupBooking(adminSupabase, groupBookingData.id, user.id, body.reason || 'Customer cancellation', {
          settleFinance: true,
          financeActor: "customer",
          settleAlreadyCancelledBookingIds: [bookingId],
          financeContext: {
            policy,
            isLateCancellation: isLate,
          },
        });
        const leadChild = childSettlements.find((child) => child.bookingId === bookingId);
        groupLeadNotice = leadChild
          ? cancellationNoticeFromGroupChild(leadChild)
          : cancellationNoticeFromSettlement({
              currency: cancelCurrency,
              walletRefundAmount: 0,
              refundSucceeded: false,
              settlementFailed: true,
            });
        await sendCancellationNotification(bookingId, {
          cancelledBy: 'customer',
          refundInfo: groupLeadNotice.refundInfo,
          feeRetained: cancellationFeeApplied,
          walletRefund: groupLeadNotice.walletRefund,
          currency: cancelCurrency,
        });
        leadNoticeSent = true;
        await recordSettledWalletOnCancelEvent(
          adminSupabase,
          bookingId,
          groupLeadNotice.walletRefund ?? 0,
        );

        const { sendToUser } = await import('@/lib/notifications/onesignal');
        const participants = await getGroupBookingParticipantsForCancellation(supabase, groupBookingData.id);
        const { notifyGroupGuestsWithoutAccountsOfCancellation } = await import("@/lib/bookings/group-booking-notifications");
        await notifyGroupGuestsWithoutAccountsOfCancellation(adminSupabase, {
          participants,
          providerId: booking.provider_id,
          bookingRef: booking.booking_number || bookingId,
          cancelledBy: "customer",
          guestCardRefundPending: childSettlements.some((child) => child.guestShareRefundFailed),
        });
        for (const participant of participants) {
          if (participant.is_primary_contact || !participant.participant_email) continue;
          const child = participant.booking_id
            ? childSettlements.find((row) => row.bookingId === participant.booking_id)
            : undefined;
          const participantRefund = child
            ? cancellationNoticeFromGroupChild(child).refundInfo
            : "The group booking has been cancelled.";
          const { data: participantUser } = await adminSupabase
            .from('users')
            .select('id')
            .eq('email', participant.participant_email)
            .maybeSingle();
          if (!participantUser?.id) continue;
          try {
            await sendToUser(
              participantUser.id,
              {
                title: `Group Booking Cancelled - ${booking.booking_number || bookingId}`,
                message: `Hi ${participant.participant_name}, the group booking ${booking.booking_number || bookingId} has been cancelled. ${participantRefund}`,
                type: 'group_booking_cancellation',
              },
              ['email'],
            );
          } catch (notifyErr) {
            console.error('[cancel] group participant notify failed:', notifyErr);
          }
        }
      } catch (groupError) {
        console.error('Error handling group booking cancellation:', groupError);
        if (!leadNoticeSent) {
          const pendingNotice = cancellationNoticeFromSettlement({
            currency: cancelCurrency,
            walletRefundAmount: 0,
            refundSucceeded: false,
            settlementFailed: true,
          });
          await sendCancellationNotification(bookingId, {
            cancelledBy: 'customer',
            refundInfo: pendingNotice.refundInfo,
            feeRetained: cancellationFeeApplied,
            walletRefund: pendingNotice.walletRefund,
            currency: cancelCurrency,
          });
        }
        return handleApiError(
          groupError instanceof Error ? groupError : new Error(String(groupError)),
          'Your booking was cancelled but we could not finish cancelling the rest of the group. Please contact support.',
          'GROUP_CANCEL_INCOMPLETE',
          500,
        );
      }
    }

    // Invalidate availability cache for the cancelled booking
    try {
      const { invalidateAvailabilityCache } = await import('@/lib/availability/cache-invalidation');
      const { data: bookingServices } = await supabase
        .from('booking_services')
        .select('staff_id, scheduled_start_at')
        .eq('booking_id', bookingId)
        .limit(1);
      
      if (bookingServices && bookingServices.length > 0) {
        const service = bookingServices[0];
        const cancelledDate = new Date(service.scheduled_start_at).toISOString().split('T')[0];
        if (service.staff_id) {
          await invalidateAvailabilityCache(supabase, service.staff_id, cancelledDate);
        }
      }
    } catch (cacheError) {
      console.error('Error invalidating availability cache:', cacheError);
    }

    // Match waitlist entries for the cancelled slot
    try {
      const { matchWaitlistOnCancellation } = await import('@/lib/waitlist/matching');
      await matchWaitlistOnCancellation(supabase, bookingId);
    } catch (waitlistError) {
      // Don't fail cancellation if waitlist matching fails
      console.error('Error matching waitlist on cancellation:', waitlistError);
    }

    // Finance settlement: wallet refund, ledger clawbacks, cancellation fee, loyalty, gift card.
    // Skip for group primaries: cancelGroupBooking(settleFinance: true) above already settled
    // every participant booking (including this one); settling again would re-run
    // processBookingRefund against a stale snapshot and double-credit the wallet.
    let refundStatus: "settled" | "pending" | "none" = isGroupBooking
      ? groupLeadNotice?.refundPending
        ? "pending"
        : groupLeadNotice?.walletRefund
          ? "settled"
          : "none"
      : "none";
    if (!isGroupBooking) {
      let notice = cancellationNoticeFromSettlement({
        currency: cancelCurrency,
        walletRefundAmount: 0,
        refundSucceeded: false,
        settlementFailed: true,
      });
      try {
        const settlement = await settleBookingCancellation(
          settleParamsFromCancellationOutcome(outcome, "customer", {
            booking: financialSnapshot,
            currency: cancelCurrency,
            refundBookingTotal: bookingTotal,
          }),
        );
        const owesWalletRefund = (settlement.walletRefundAmount ?? 0) > 0.009;
        refundStatus = !owesWalletRefund
          ? "none"
          : settlement.refundResult.success === false
            ? "pending"
            : "settled";
        notice = cancellationNoticeFromSettlement({
          currency: cancelCurrency,
          walletRefundAmount: settlement.walletRefundAmount ?? 0,
          refundSucceeded: settlement.refundResult.success === true,
          giftCardRestored: settlement.giftCardVoidAttempted === true,
          giftValueStillDue: settlement.giftValueStillDue === true,
          inPersonRefundDue: settlement.inPersonCashRefundDue,
        });
        if (settlement.cancellationFeeApplied != null) {
          const { error: feeError } = await adminSupabase
            .from("bookings")
            .update({ cancellation_fee: settlement.cancellationFeeApplied })
            .eq("id", bookingId);
          if (feeError) {
            console.error("Error saving cancellation fee:", feeError);
          }
        }
      } catch (settleErr) {
        const message = settleErr instanceof Error ? settleErr.message : "settlement_failed";
        console.error("Error processing cancellation settlement:", settleErr);
        await adminSupabase
          .from("bookings")
          .update({ cancellation_settlement_error: message.slice(0, 500) })
          .eq("id", bookingId);
        refundStatus = "pending";
      }
      await sendCancellationNotification(bookingId, {
        cancelledBy: "customer",
        refundInfo: notice.refundInfo,
        feeRetained: cancellationFeeApplied,
        walletRefund: notice.walletRefund,
        currency: cancelCurrency,
      });
      await recordSettledWalletOnCancelEvent(
        adminSupabase,
        bookingId,
        notice.walletRefund ?? 0,
      );
    }

    // Track Amplitude event
    try {
      await trackServer(EVENT_BOOKING_CANCELLED, {
        portal: "client",
        provider_id: booking.provider_id,
        booking_id: bookingId,
        cancellation_reason: body.reason || "user_requested",
      }, user.id);
    } catch (amplitudeError) {
      console.error("[Amplitude] Failed to track booking cancellation:", amplitudeError);
    }

    return successResponse({
      booking: updatedBooking,
      policy_applied: policy,
      refund_status: refundStatus,
      message:
        refundStatus === "pending"
          ? "Booking cancelled. Your refund is still processing."
          : "Booking cancelled successfully",
    });
  } catch (error) {
    return handleApiError(error, "Failed to cancel booking");
  }
}
