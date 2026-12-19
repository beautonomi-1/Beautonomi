import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getBookingsAdminClient } from "@/lib/bookings/bookings-admin-write";
import { requireAdminSection, successResponse, errorResponse, handleApiError } from "@/lib/supabase/api-helpers";
import { ADMIN_SECTION_PROVIDERS_OPERATIONS } from "@/lib/admin-sections";
import { writeAuditLog } from "@/lib/audit/audit";
import { resolveAdminApiTenantId } from "@/lib/tenant/admin-request-tenant";
import { z } from "zod";
import {
  deductBookingRetailStock,
  restoreBookingRetailStock,
  lineUpBookingStockWithSavedStatus,
} from "@/lib/bookings/deduct-booking-retail-stock";
import { returnPackageSessionAfterCancel } from "@/lib/bookings/return-package-session-after-cancel";
import { releaseFinishedVisitTail } from "@/lib/bookings/release-finished-visit-tail";

const bulkActionSchema = z.object({
  booking_ids: z.array(z.string().uuid()).min(1, "At least one booking ID is required"),
  action: z.enum(["cancel", "complete", "export"]),
  reason: z.string().optional().nullable(),
});

/**
 * POST /api/admin/bookings/bulk
 * 
 * Perform bulk actions on bookings
 */
export async function POST(request: NextRequest) {
  try {
    const { user } = await requireAdminSection(ADMIN_SECTION_PROVIDERS_OPERATIONS, request);

    const supabase = await getSupabaseServer(request);
    const body = await request.json();

    // Validate request body
    const validationResult = bulkActionSchema.safeParse(body);
    if (!validationResult.success) {
      return errorResponse(
        "Validation failed",
        "VALIDATION_ERROR",
        400
      );
    }

    const { booking_ids, action, reason } = validationResult.data;

    const tenantId = await resolveAdminApiTenantId(request);
    const { data: tenantRows, error: tenantCheckError } = await supabase
      .from("bookings")
      .select("id")
      .in("id", booking_ids)
      .eq("tenant_id", tenantId);

    if (tenantCheckError) {
      throw tenantCheckError;
    }
    if (!tenantRows || tenantRows.length !== booking_ids.length) {
      return errorResponse(
        "One or more bookings are not in the current market",
        "TENANT_MISMATCH",
        403
      );
    }

    let updateData: Record<string, unknown> = {};
    const results = { success: 0, failed: 0, errors: [] as string[] };

    switch (action) {
      case "cancel":
        updateData = {};
        break;
      case "complete":
        updateData = { status: "completed" };
        break;
      case "export":
        // Export is handled separately, just return success
        return successResponse({
          success: true,
          message: "Export functionality should use /api/admin/export/bookings",
        });
    }

    const bookingsAdmin = getBookingsAdminClient();
    if (action === "complete") {
      results.success = 0;
      const now = new Date().toISOString();
      for (const bid of booking_ids) {
        const { data: row, error: rowError } = await bookingsAdmin
          .from("bookings")
          .select("status")
          .eq("id", bid)
          .eq("tenant_id", tenantId)
          .maybeSingle();
        if (rowError) {
          results.failed += 1;
          results.errors.push(`${bid}: ${rowError.message}`);
          continue;
        }
        const currentStatus = String((row as { status?: string } | null)?.status ?? "");
        if (!row || currentStatus === "cancelled" || currentStatus === "no_show") {
          results.failed += 1;
          results.errors.push(`${bid}: skipped (status ${currentStatus || "unknown"})`);
          continue;
        }
        if (currentStatus !== "completed") {
          let stockTaken: Awaited<ReturnType<typeof deductBookingRetailStock>> = [];
          try {
            stockTaken = await deductBookingRetailStock(bookingsAdmin, bid);
          } catch (stockErr) {
            results.failed += 1;
            results.errors.push(
              `${bid}: ${stockErr instanceof Error ? stockErr.message : "Product stock could not be deducted"}`,
            );
            continue;
          }
          const { data: completedRows, error: completeError } = await bookingsAdmin
            .from("bookings")
            .update({ status: "completed", completed_at: now, updated_at: now })
            .eq("id", bid)
            .eq("tenant_id", tenantId)
            .not("status", "in", "(cancelled,no_show)")
            .select("id");
          if (completeError || !completedRows?.length) {
            try {
              await lineUpBookingStockWithSavedStatus(bookingsAdmin, bid, stockTaken, []);
            } catch (undoErr) {
              results.failed += 1;
              results.errors.push(`${bid}: Product stock could not be put back in line with this booking.`);
              console.error("[admin bulk complete] stock undo failed:", undoErr);
              continue;
            }
            results.failed += 1;
            results.errors.push(
              `${bid}: ${completeError?.message ?? "skipped (status changed)"}`,
            );
            continue;
          }
          await releaseFinishedVisitTail(bookingsAdmin, bid, new Date(now));
        } else {
          try {
            await deductBookingRetailStock(bookingsAdmin, bid);
          } catch (stockErr) {
            results.failed += 1;
            results.errors.push(
              `${bid}: ${stockErr instanceof Error ? stockErr.message : "Product stock could not be deducted"}`,
            );
            continue;
          }
        }
        results.success += 1;
      }
    } else if (action !== "cancel") {
      const { error: updateError } = await bookingsAdmin
        .from("bookings")
        .update(updateData)
        .in("id", booking_ids)
        .eq("tenant_id", tenantId);

      if (updateError) {
        throw updateError;
      }
      results.success = booking_ids.length;
    }

    // Log audit trail
    await writeAuditLog({
      actor_user_id: user.id,
      actor_role: user.role ?? "superadmin",
      action: `admin.bookings.bulk.${action}`,
      entity_type: "booking",
      entity_id: booking_ids.join(","),
      metadata: { booking_ids, action, reason, count: booking_ids.length },
    });

    if (action === "cancel") {
      try {
        const adminClient = getBookingsAdminClient();
        const { loadCancellationOutcomeForBooking } = await import(
          "@/lib/bookings/load-cancellation-outcome"
        );
        const { cancellationNoticeFromSettlement, settleParamsFromCancellationOutcome } =
          await import("@/lib/bookings/cancellation-outcome-bridge");
        const { settleBookingCancellation } = await import(
          "@/lib/bookings/settle-booking-cancellation"
        );
        const { notifyBookingCancelled } = await import("@/lib/notifications/notification-service");
        const { customerBookingChannels } = await import("@/lib/notifications/customer-booking-channels");
        const channels = await customerBookingChannels(tenantId);
        const now = new Date().toISOString();
        results.success = 0;
        for (const bid of booking_ids) {
          const { data: finRow } = await adminClient
            .from("bookings")
            .select(
              "id, status, provider_id, customer_id, booking_number, tenant_id, subtotal, discount_amount, tax_amount, service_fee_amount, travel_fee, tip_amount, total_amount, total_paid, total_refunded, wallet_amount, gift_card_amount, currency, loyalty_points_used, loyalty_points_redeemed, loyalty_points_earned",
            )
            .eq("id", bid)
            .eq("tenant_id", tenantId)
            .maybeSingle();
          const currentStatus = String(finRow?.status ?? "");
          if (!finRow || ["cancelled", "completed", "no_show"].includes(currentStatus)) {
            results.failed += 1;
            results.errors.push(`${bid}: skipped (status ${currentStatus || "unknown"})`);
            continue;
          }
          const { outcome } = await loadCancellationOutcomeForBooking(adminClient, bid, "admin");
          if (!outcome || !outcome.allowed) {
            results.failed += 1;
            results.errors.push(`${bid}: ${outcome?.blockReason ?? "could not load booking"}`);
            continue;
          }
          let stockReturned: Awaited<ReturnType<typeof restoreBookingRetailStock>> = [];
          try {
            stockReturned = await restoreBookingRetailStock(adminClient, bid);
          } catch (stockErr) {
            results.failed += 1;
            results.errors.push(
              `${bid}: ${stockErr instanceof Error ? stockErr.message : "Product stock could not be restored"}`,
            );
            continue;
          }
          const { data: cancelledRows, error: cancelErr } = await adminClient
            .from("bookings")
            .update({
              status: "cancelled",
              cancelled_at: now,
              cancelled_by: user.id,
              cancellation_reason: reason ?? "Bulk cancelled by admin",
              cancellation_fee: outcome.feeRetained,
              updated_at: now,
            })
            .eq("id", bid)
            .eq("tenant_id", tenantId)
            .neq("status", "cancelled")
            .select("id");
          if (cancelErr || !cancelledRows?.length) {
            try {
              await lineUpBookingStockWithSavedStatus(adminClient, bid, [], stockReturned);
            } catch (undoErr) {
              results.failed += 1;
              results.errors.push(`${bid}: Product stock could not be put back in line with this booking.`);
              console.error("[admin bulk cancel] stock undo failed:", undoErr);
              continue;
            }
            results.failed += 1;
            results.errors.push(`${bid}: ${cancelErr?.message ?? "skipped (status changed)"}`);
            continue;
          }
          await returnPackageSessionAfterCancel(adminClient, bid);
          const { syncProviderCalendarAfterBookingChange } = await import(
            "@/lib/provider-portal/booking-calendar-change"
          );
          await syncProviderCalendarAfterBookingChange(adminClient, bid, "cancelled");
          results.success += 1;

          const grossTotal = Number(finRow.total_amount ?? 0);
          const currency = (finRow.currency as string) || "ZAR";
          let notice = cancellationNoticeFromSettlement({
            currency,
            walletRefundAmount: 0,
            refundSucceeded: false,
            settlementFailed: true,
          });
          try {
            const { status: _status, ...financial } = finRow;
            const settlement = await settleBookingCancellation(
              settleParamsFromCancellationOutcome(outcome, "admin", {
                booking: { ...financial, total_amount: grossTotal },
                currency,
                refundBookingTotal: grossTotal,
              }),
            );
            notice = cancellationNoticeFromSettlement({
              currency,
              walletRefundAmount: settlement.walletRefundAmount ?? 0,
              refundSucceeded: settlement.refundResult.success === true,
              giftCardRestored: settlement.giftCardVoidAttempted === true,
              giftValueStillDue: settlement.giftValueStillDue === true,
              inPersonRefundDue: settlement.inPersonCashRefundDue,
            });
          } catch (settleErr) {
            console.error("[admin bulk cancel] settlement failed for", bid, settleErr);
          }

          try {
            await notifyBookingCancelled(bid, "system", notice.refundInfo, channels, {
              cancellationReason: reason ?? null,
              feeRetained: outcome.feeRetained,
              walletRefund: notice.walletRefund,
              currency,
            });
          } catch (notifyErr) {
            console.error("[admin bulk cancel] notification failed for", bid, notifyErr);
          }
        }
        const { matchWaitlistOnCancellation } = await import("@/lib/waitlist/matching");
        await Promise.allSettled(
          booking_ids.map((bid: string) => matchWaitlistOnCancellation(supabase, bid))
        );
      } catch (waitlistErr) {
        console.error("[admin bulk cancel] waitlist matching failed:", waitlistErr);
      }
    }

    return successResponse({
      success: true,
      results,
    });
  } catch (error) {
    return handleApiError(error, "Failed to perform bulk action");
  }
}
