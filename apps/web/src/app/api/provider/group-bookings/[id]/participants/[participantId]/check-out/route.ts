import { NextRequest } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import {
  requireRoleInApi,
  successResponse,
  notFoundResponse,
  handleApiError,
  forbiddenResponse,
  errorResponse,
  userHasProviderAccessAdmin,
} from "@/lib/supabase/api-helpers";
import { requirePermission } from "@/lib/auth/requirePermission";
import { assertCalendarScopeAllowsGroupBooking } from "@/lib/auth/calendar-scope";
import { evaluateGroupCompletion } from "@/lib/bookings/completion-guards";
import { releaseFinishedVisitTail } from "@/lib/bookings/release-finished-visit-tail";
import {
  deductBookingRetailStock,
  lineUpBookingStockWithSavedStatus,
} from "@/lib/bookings/deduct-booking-retail-stock";

function normalizeGroupBookingId(rawId: string): string {
  return rawId.startsWith("group:") ? rawId.slice("group:".length) : rawId;
}

/**
 * POST /api/provider/group-bookings/[id]/participants/[participantId]/check-out
 * 
 * Check out a group booking participant
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; participantId: string }> }
) {
  try {
    const admin = getSupabaseAdmin();
    const permissionCheck = await requirePermission("edit_appointments", request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const { id: rawId, participantId } = await params;
    const id = normalizeGroupBookingId(rawId);

    const { data: group, error: groupError } = await admin
      .from("group_bookings")
      .select("id, provider_id")
      .eq("id", id)
      .maybeSingle();

    if (groupError) {
      throw groupError;
    }
    if (!group) {
      return notFoundResponse("Group booking not found");
    }
    if (
      user.role !== "superadmin" &&
      !(await userHasProviderAccessAdmin(admin, user.id, group.provider_id))
    ) {
      return forbiddenResponse("You do not have access to this group booking");
    }
    const scopeGate = await assertCalendarScopeAllowsGroupBooking(
      admin,
      user.id,
      group.provider_id,
      id,
      request,
    );
    if (scopeGate.allowed === false) return scopeGate.response;

    // Fetch the participant first to enforce check-in-before-check-out ordering
    // and to guard against double check-out resetting an already-recorded time.
    const { data: existing, error: fetchError } = await admin
      .from("booking_participants")
      .select("id, booking_id, checked_in_at, checked_out_at")
      .eq("id", participantId)
      .eq("group_booking_id", id)
      .maybeSingle();

    if (fetchError) throw fetchError;
    if (!existing) return notFoundResponse("Participant not found");

    if (existing.booking_id) {
      const { data: linkedBooking, error: linkedBookingError } = await admin
        .from("bookings")
        .select("status")
        .eq("id", existing.booking_id)
        .maybeSingle();
      if (linkedBookingError) throw linkedBookingError;
      const linkedStatus = String(linkedBooking?.status ?? "").toLowerCase();
      if (linkedStatus === "cancelled" || linkedStatus === "no_show") {
        return errorResponse(
          "This participant's booking is cancelled or marked as a no-show.",
          "BOOKING_NOT_ACTIVE",
          409,
        );
      }
    }

    if (!existing.checked_in_at) {
      return errorResponse(
        "Participant has not been checked in yet. Check in before checking out.",
        "NOT_CHECKED_IN",
        400
      );
    }

    if (existing.checked_out_at) {
      return successResponse({
        success: true,
        message: "Participant already checked out",
        checked_out_at: existing.checked_out_at,
        participant: existing,
      });
    }

    let stockTaken: Awaited<ReturnType<typeof deductBookingRetailStock>> = [];
    if (existing.booking_id) {
      try {
        stockTaken = await deductBookingRetailStock(admin, existing.booking_id);
      } catch (stockErr) {
        return errorResponse(
          stockErr instanceof Error ? stockErr.message : "Product stock could not be deducted",
          "STOCK_ERROR",
          409,
        );
      }
    }

    const now = new Date().toISOString();
    const { data: participant, error } = await admin
      .from("booking_participants")
      .update({
        checked_out_at: now,
        updated_at: now,
      })
      .eq("id", participantId)
      .eq("group_booking_id", id)
      .is("checked_out_at", null)
      .select("id, booking_id, checked_out_at")
      .maybeSingle();

    if (error || !participant) {
      if (existing.booking_id) {
        try {
          await lineUpBookingStockWithSavedStatus(admin, existing.booking_id, stockTaken, []);
        } catch (undoErr) {
          console.error("[group check-out] stock could not be lined up:", undoErr);
          return errorResponse(
            "This check-out was not saved, and the product stock could not be put back in line with the visit.",
            "STOCK_ERROR",
            409,
          );
        }
      }
      return notFoundResponse("Participant not found");
    }

    // §Group-booking-audit 2026-05: keep participant check-out authoritative
    // even when the linked booking sync or the auto group-status promotion
    // fail; previously a transient bookings/RLS error reverted the check-out
    // entirely.
    if (participant.booking_id) {
      const { data: completedRows, error: bookingError } = await admin
        .from("bookings")
        .update({
          status: "completed",
          completed_at: now,
          updated_at: now,
        })
        .eq("id", participant.booking_id)
        .eq("group_booking_id", id)
        .eq("provider_id", group.provider_id)
        .not("status", "in", "(cancelled,no_show)")
        .select("id");
      if (!bookingError && completedRows?.length) {
        await releaseFinishedVisitTail(admin, participant.booking_id, new Date(now));
      }
      if (bookingError || !completedRows?.length) {
        try {
          await lineUpBookingStockWithSavedStatus(admin, participant.booking_id, stockTaken, []);
        } catch (undoErr) {
          console.error("[group check-out] stock could not be lined up:", undoErr);
        }
        if (bookingError) {
          console.warn(
            "[provider group check-out] linked booking update failed (continuing):",
            bookingError
          );
        }
      }
    }

    await admin
      .from("group_bookings")
      .update({ updated_at: now })
      .eq("id", id)
      .eq("provider_id", group.provider_id);

    const { data: roster, error: remainingError } = await admin
      .from("booking_participants")
      .select("id, booking_id, checked_out_at")
      .eq("group_booking_id", id);
    if (remainingError) {
      console.warn(
        "[provider group check-out] remaining participant count failed (continuing):",
        remainingError
      );
    } else {
      const bookingIds = [
        ...new Set(
          (roster ?? [])
            .map((row: { booking_id?: string | null }) => row.booking_id)
            .filter((bid): bid is string => Boolean(bid)),
        ),
      ];
      const inactiveBookingIds = new Set<string>();
      if (bookingIds.length > 0) {
        const { data: bookingRows, error: bookingStatusError } = await admin
          .from("bookings")
          .select("id, status")
          .in("id", bookingIds);
        if (bookingStatusError) {
          console.warn(
            "[provider group check-out] booking status lookup failed (continuing):",
            bookingStatusError
          );
        } else {
          for (const row of bookingRows ?? []) {
            const st = String(row.status ?? "").toLowerCase();
            if (st === "cancelled" || st === "no_show") {
              inactiveBookingIds.add(row.id);
            }
          }
        }
      }

      const remainingActive = (roster ?? []).filter(
        (row: { booking_id?: string | null; checked_out_at?: string | null }) => {
          if (row.checked_out_at) return false;
          if (!row.booking_id) return true;
          return !inactiveBookingIds.has(row.booking_id);
        },
      ).length;

      let groupCompletionBlocked: unknown = null;
      if (remainingActive === 0) {
        const completionCheck = await evaluateGroupCompletion(admin, {
          providerId: group.provider_id,
          groupId: id,
          allowUnpaid: false,
        });
        if (completionCheck.allowed) {
          const { error: statusError } = await admin
            .from("group_bookings")
            .update({ status: "completed", updated_at: now })
            .eq("id", id)
            .eq("provider_id", group.provider_id)
            .not("status", "in", "(cancelled)");
          if (statusError) {
            console.warn(
              "[provider group check-out] group status update failed (continuing):",
              statusError,
            );
          }
        } else {
          groupCompletionBlocked = completionCheck.blockers;
        }
      }

      return successResponse({
        success: true,
        message: "Participant checked out successfully",
        checked_out_at: participant.checked_out_at,
        participant,
        group_completion_blocked: groupCompletionBlocked,
      });
    }

    return successResponse({
      success: true,
      message: "Participant checked out successfully",
      checked_out_at: participant.checked_out_at,
      participant,
      group_completion_blocked: null,
    });
  } catch (error) {
    return handleApiError(error, "Failed to check out participant");
  }
}
