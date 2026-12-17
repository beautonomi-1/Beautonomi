import { addMoney } from "@beautonomi/utils";
import { SupabaseClient } from "@supabase/supabase-js";
import type { PublicBookingValidatedBody } from "@/lib/public-booking/booking-draft-schema";
import { handleApiError } from "@/lib/supabase/api-helpers";
import { providerVatSnapshotColumns } from "@/lib/tax/resolve-provider-vat";
import { syncAppointmentProductOrder } from "@/lib/orders/sync-appointment-product-order";
import { releaseBookingSlotAfterPaymentFailure } from "./release-booking-slot-after-payment-failure";
import { returnBorrowedSessionIfReleased } from "@/lib/bookings/reschedule-carry-over";
import type { BookingDraft } from "@/types/beautonomi";
import type { ValidatedBookingData } from "./validate-booking";

// ─── Interfaces ───────────────────────────────────────────────────────────────

export interface CreatedBookingResult {
  booking: any;
  createdBookingServices: any[];
}

const releasedBookingResponses = new WeakMap<Response, string>();

/** The visit was released before this error was returned. */
export function releasedBookingIdFromResponse(response: Response): string | null {
  return releasedBookingResponses.get(response) ?? null;
}

function responseAfterRelease(response: Response, bookingId: string): Response {
  releasedBookingResponses.set(response, bookingId);
  return response;
}

/** discount_amount sent to create_booking_with_locking (loyalty folded in for total trigger). */
export function discountAmountForBookingRpcInsert(v: {
  packageDiscountAmount: number;
  loyaltyDiscountAmount: number;
  loyaltyPointsRedeemed: number;
}): number {
  return addMoney(
    v.packageDiscountAmount,
    v.loyaltyPointsRedeemed > 0 ? v.loyaltyDiscountAmount : 0,
  );
}

// ─── Main function ────────────────────────────────────────────────────────────

/**
 * Create the booking row + booking_services in the database via the atomic
 * `create_booking_with_locking` RPC, then insert addons, products, group
 * booking records, resource assignments, and double-booking events.
 *
 * Returns either a `CreatedBookingResult` or a NextResponse error.
 */
export async function createBookingRecord(
  supabase: SupabaseClient,
  adminSupabase: SupabaseClient,
  draft: BookingDraft,
  validatedDraft: PublicBookingValidatedBody,
  v: ValidatedBookingData,
  userId: string
): Promise<CreatedBookingResult | Response> {
  // ── Build the booking row ────────────────────────────────────────────────
  const bookingData: Record<string, any> = {
    booking_number: "", // Set by DB trigger
    customer_id: v.customerId,
    provider_id: draft.provider_id,
    status: v.appointmentStatus,
    location_type: draft.location_type,
    location_id: draft.location_id ?? null,
    booking_source: "online",
    scheduled_at: draft.selected_datetime,
    package_id: draft.package_id ?? null,
    /**
     * §Finance-truth 2026-05: persisted `subtotal` is the canonical sum of line items
     * BEFORE any discount (services + addons + products). The catalog package discount
     * is surfaced in `discount_amount` so the invariant
     *   subtotal + travel + tax + platform_fee + tip - all_discounts - cancellation ≈ total_amount
     * holds across customer/provider receipts and admin reports. Previously `v.subtotal`
     * was post-package while `discount_amount` ALSO carried the package amount, which
     * double-subtracted the package discount on every reconciliation surface.
     */
    subtotal: addMoney(v.subtotal, v.packageDiscountAmount),
    travel_fee: v.travelFee,
    platform_fee_config_id: v.serviceFeeConfigId,
    platform_fee_percentage: v.serviceFeePercentage,
    platform_fee_amount: v.serviceFeeAmount,
    platform_fee_paid_by: "customer",
    // Deprecated persistence aliases kept until every active client is migrated.
    service_fee_config_id: v.serviceFeeConfigId,
    service_fee_percentage: v.serviceFeePercentage,
    service_fee_amount: v.serviceFeeAmount,
    service_fee_paid_by: "customer",
    tip_amount: v.tipAmount,
    tax_amount: v.taxAmount,
    tax_rate: v.taxRate ?? null,
    ...providerVatSnapshotColumns(v.providerVat),
    // Package/manual catalog discount only; promo is promotion_discount_amount.
    // Loyalty is folded in for RPC insert so validate_booking_total balances; split after redeem.
    discount_amount: discountAmountForBookingRpcInsert({
      packageDiscountAmount: v.packageDiscountAmount,
      loyaltyDiscountAmount: v.loyaltyDiscountAmount,
      loyaltyPointsRedeemed: v.loyaltyPointsRedeemed,
    }),
    discount_code: v.promoCode || null,
    promotion_discount_amount: v.promoDiscountAmount,
    membership_discount_amount: v.membershipDiscountAmount,
    total_amount: v.totalAmount,
    currency: v.currency,
    payment_status: "pending" as const,
    // Read by create_booking_with_locking only. Not a bookings column.
    // A salon that allows overlap (processing time, braids, groups) is not rejected at insert.
    allow_double_booking: v.allowOverride,
    special_requests: draft.special_requests || null,
    loyalty_points_earned: 0,
    promotion_id: v.promotionId,
    membership_plan_id: v.membershipPlanId,
  };

  // Flatten address for at-home bookings
  if (draft.location_type === "at_home" && draft.address) {
    bookingData.address_line1 = draft.address.line1;
    bookingData.address_line2 = draft.address.line2 || null;
    bookingData.address_city = draft.address.city;
    bookingData.address_state = draft.address.state || null;
    bookingData.address_country = draft.address.country;
    bookingData.address_postal_code = draft.address.postal_code || null;
    bookingData.address_latitude = draft.address.latitude ?? null;
    bookingData.address_longitude = draft.address.longitude ?? null;
  }

  // Group booking flag
  if (validatedDraft.is_group_booking) {
    bookingData.is_group_booking = true;
  }

  if (validatedDraft.hold_id) {
    bookingData.hold_id = validatedDraft.hold_id;
  }

  // ── Atomic insert via RPC (+ optional entitlement redeem in same DB transaction) ──
  // Booking rows are inserted inside `create_booking_with_locking` (SECURITY DEFINER;
  // migration 136+), not via user-JWT `.from("bookings").insert`.
  const entitlementId = validatedDraft.customer_package_entitlement_id ?? null;
  // Resources are capacity-checked and inserted inside the same transaction as the
  // booking (same path as provider-created bookings), so two customers cannot both
  // take the last unit between the pre-check and the insert.
  const resourceIds = v.allResourceIds.length > 0 ? v.allResourceIds : null;
  // The database function that is already applied rejects any staff overlap.
  // When the salon has allowed a second client, skip that staff lock and still
  // send the room window, so a full room is refused inside the same save.
  const skipStaffLock = v.allowOverride === true;
  const { data: bookingId, error: bookingError } = await adminSupabase.rpc(
    "create_booking_with_locking",
    {
      p_booking_data: bookingData,
      p_booking_services: v.bookingServicesData,
      p_staff_id: skipStaffLock ? null : draft.services[0].staff_id || null,
      p_start_at: skipStaffLock ? null : v.selectedDatetime.toISOString(),
      p_end_at: skipStaffLock ? null : v.bookingEnd.toISOString(),
      p_entitlement_id: entitlementId,
      p_entitlement_customer_id: entitlementId ? v.customerId : null,
      p_resource_ids: resourceIds,
      p_resource_start_at: resourceIds ? v.selectedDatetime.toISOString() : null,
      p_resource_end_at: resourceIds ? v.bookingEnd.toISOString() : null,
    }
  );

  if (bookingError) {
    const msg = (bookingError as { message?: string }).message ?? "";
    if (msg.includes("BOOKING_SLOT_CONFLICT")) {
      return handleApiError(
        new Error("This time slot is no longer available. Please select another time."),
        "This time slot is no longer available. Please select another time.",
        "CONFLICT",
        409
      );
    }
    if (msg.includes("RESOURCE_CONFLICT") || msg.includes("RESOURCE_NOT_FOUND")) {
      return handleApiError(
        new Error("Required resources are not available"),
        "A room or piece of equipment needed for this booking is no longer available at this time. Please select another time.",
        "RESOURCE_UNAVAILABLE",
        409
      );
    }
    if (msg.includes("ENTITLEMENT_REDEEM_FAILED")) {
      return handleApiError(
        new Error("Could not apply package credit."),
        "Could not apply package credit. It may have been used already — refresh and try again.",
        "PACKAGE_ENTITLEMENT_REDEEM_FAILED",
        409
      );
    }
    // §Risk-hardening 2026-04: return a structured Response instead of
    // re-throwing. Previously an unknown RPC error leaked the raw DB
    // message into the outer route catch and produced a bare 500. Now the
    // caller gets a stable code and the outer catch sees a Response, not
    // a thrown exception, so the booking row (if created) and the hold
    // remain consistently cleanable.
    console.error("[create_booking_with_locking]", {
      message: msg,
      code: (bookingError as { code?: string }).code,
      details: (bookingError as { details?: string }).details,
    });
    return handleApiError(
      new Error(msg || "Failed to create booking (database)"),
      "Could not create booking. Please try again.",
      "CREATE_RPC_ERROR",
      500,
    );
  }

  if (!bookingId) {
    return handleApiError(
      new Error("Failed to create booking"),
      "Failed to create booking",
      "CREATE_ERROR",
      500
    );
  }

  const extraRoomSeats = Object.entries(v.resourceSeatCounts ?? {}).flatMap(([resourceId, count]) => {
    const extra = Math.max(0, Number(count) - 1);
    return Array.from({ length: extra }, () => ({
      booking_id: String(bookingId),
      resource_id: resourceId,
      scheduled_start_at: v.selectedDatetime.toISOString(),
      scheduled_end_at: v.bookingEnd.toISOString(),
    }));
  });
  if (extraRoomSeats.length > 0) {
    const { checkResourceAvailability } = await import("@/lib/resources/assignment");
    const partyStillFits = await checkResourceAvailability(
      adminSupabase,
      Object.keys(v.resourceSeatCounts).filter((resourceId) => Number(v.resourceSeatCounts[resourceId] ?? 0) > 1),
      v.selectedDatetime,
      v.bookingEnd,
      String(bookingId),
      undefined,
      v.resourceSeatCounts,
    );
    if (!partyStillFits.available) {
      await adminSupabase.from("bookings").delete().eq("id", bookingId);
      return handleApiError(
        new Error("Required resources are not available"),
        "A room or piece of equipment needed for this booking is no longer available at this time. Please select another time.",
        "RESOURCE_UNAVAILABLE",
        409,
      );
    }
    const { error: extraSeatError } = await adminSupabase
      .from("booking_resources")
      .insert(extraRoomSeats);
    if (extraSeatError) {
      await adminSupabase.from("bookings").delete().eq("id", bookingId);
      console.warn("[create booking] extra room seats failed", extraSeatError);
      return handleApiError(
        extraSeatError,
        "A room or piece of equipment needed for this booking is no longer available at this time. Please select another time.",
        "RESOURCE_UNAVAILABLE",
        409,
      );
    }
  }

  const releaseVisit = async (id: string, reason: string) => {
    try {
      await releaseBookingSlotAfterPaymentFailure(adminSupabase, id, v.customerId, reason);
    } catch (releaseErr) {
      console.error("[public bookings] could not release the visit", id, releaseErr);
    }
  };

  const keepBorrowedSession = async (id: string) => {
    if (!validatedDraft.reschedule_booking_id || !entitlementId) return;
    try {
      await returnBorrowedSessionIfReleased(adminSupabase, {
        id,
        customer_id: v.customerId,
        customer_package_entitlement_id: entitlementId,
        rescheduled_from_booking_id: String(validatedDraft.reschedule_booking_id),
      });
    } catch (sessionErr) {
      console.error("[public bookings] could not keep the borrowed package session", id, sessionErr);
    }
  };

  // ── Fetch the created booking ────────────────────────────────────────────
  const { data: booking, error: fetchError } = await adminSupabase
    .from("bookings")
    .select()
    .eq("id", bookingId)
    .single();

  if (fetchError || !booking) {
    await releaseVisit(
      String(bookingId),
      "Booking could not be loaded — the time was released so you can try again",
    );
    return responseAfterRelease(
      handleApiError(
        new Error("Failed to fetch created booking"),
        "Failed to fetch created booking",
        "FETCH_ERROR",
        500,
      ),
      String(bookingId),
    );
  }

  // At-home / ads columns are still outside the RPC INSERT list (10143 persists VAT).
  const atHomePatch: Record<string, unknown> = {
    ...providerVatSnapshotColumns(v.providerVat),
  };
  if (draft.location_type === "at_home" && draft.address) {
    const a = draft.address;
    atHomePatch.apartment_unit = a.apartment_unit ?? null;
    atHomePatch.building_name = a.building_name ?? null;
    atHomePatch.floor_number = a.floor_number ?? null;
    atHomePatch.parking_instructions = a.parking_instructions ?? null;
    atHomePatch.location_landmarks = a.location_landmarks ?? null;
    if (a.access_codes && typeof a.access_codes === "object") {
      atHomePatch.access_codes = a.access_codes;
    }
  }
  const hci = validatedDraft.house_call_instructions?.trim();
  if (hci) {
    atHomePatch.house_call_instructions = hci;
  }
  if (validatedDraft.campaign_id) {
    const { data: campaign } = await adminSupabase
      .from("ads_campaigns")
      .select("id, provider_id, status")
      .eq("id", validatedDraft.campaign_id)
      .eq("provider_id", draft.provider_id)
      .eq("status", "active")
      .maybeSingle();
    if (campaign?.id) {
      atHomePatch.ads_campaign_id = campaign.id;
      atHomePatch.ads_attribution = {
        campaign_id: campaign.id,
        source: "sponsored_listing",
        captured_at: new Date().toISOString(),
      };
    }
  }
  if (Object.keys(atHomePatch).length > 0) {
    await adminSupabase.from("bookings").update(atHomePatch).eq("id", bookingId);
  }

  if (v.loyaltyPointsRedeemed > 0) {
    const { recordLoyaltyRedemption } = await import("@/lib/loyalty/record-redemption");
    const redemptionResult = await recordLoyaltyRedemption(adminSupabase, {
      customerId: v.customerId,
      points: v.loyaltyPointsRedeemed,
      description: `Redeemed for booking ${(booking as { booking_number?: string }).booking_number ?? bookingId}`,
      bookingId,
    });
    if (!redemptionResult.recorded && redemptionResult.reason !== "already_redeemed") {
      await releaseVisit(String(bookingId), "Loyalty points could not be redeemed");
      return responseAfterRelease(
        handleApiError(
          new Error(redemptionResult.reason || "Loyalty redemption failed"),
          "We could not redeem your loyalty points. Please try again.",
          redemptionResult.reason === "insufficient_balance"
            ? "INSUFFICIENT_LOYALTY_BALANCE"
            : "LOYALTY_REDEMPTION_FAILED",
          400,
        ),
        String(bookingId),
      );
    }
    const { error: loyaltyPatchError } = await adminSupabase
      .from("bookings")
      .update({
        loyalty_points_used: v.loyaltyPointsRedeemed,
        loyalty_discount_amount: v.loyaltyDiscountAmount,
        discount_amount: v.packageDiscountAmount,
      })
      .eq("id", bookingId);
    if (loyaltyPatchError) {
      console.error("[create-booking-record] loyalty discount patch failed:", loyaltyPatchError);
      await releaseVisit(String(bookingId), "Loyalty could not be applied — the time was released so you can try again");
      return responseAfterRelease(
        handleApiError(
          new Error(loyaltyPatchError.message || "Failed to record loyalty redemption on booking"),
          "Booking was created but loyalty could not be applied. Please contact support.",
          "LOYALTY_PATCH_FAILED",
          500,
        ),
        String(bookingId),
      );
    }
  }

  if (v.membershipId) {
    await adminSupabase
      .from("bookings")
      .update({ membership_id: v.membershipId })
      .eq("id", bookingId);
  }

  const clientInfo = validatedDraft.client_info as { firstName?: string; lastName?: string } | undefined;
  if (clientInfo && (clientInfo.firstName || clientInfo.lastName)) {
    const guestName = [clientInfo.firstName, clientInfo.lastName].filter(Boolean).join(" ").trim();
    if (guestName) {
      (booking as { guest_name?: string }).guest_name = guestName;
    }
  }

  // ── Group booking ────────────────────────────────────────────────────────
  if (v.isGroupBooking && v.groupParticipants && v.groupParticipants.length > 0) {
    const clientInfo = (validatedDraft.client_info ?? {}) as {
      name?: string;
      email?: string | null;
      phone?: string | null;
    };

    try {
      const { createGroupBooking } = await import("@/lib/bookings/group-booking");
      const { tryRecalculateGroupBookingTotal } = await import(
        "@/lib/bookings/recalculate-group-total"
      );

      const allOfferingIds = new Set<string>(
        draft.services.map((s: any) => s.offering_id).concat(
          (v.groupParticipants || []).flatMap((p: any) => p.service_ids ?? p.serviceIds ?? []),
        ),
      );
      const servicesMap = new Map();
      for (const offeringId of allOfferingIds) {
        const off = v.offeringById.get(offeringId);
        if (!off) continue;
        servicesMap.set(offeringId, {
          offering_id: off.id,
          duration_minutes: Number(off.duration_minutes),
          buffer_minutes: Number(off.buffer_minutes || 0),
          price: Number(off.price),
          currency: v.currency,
        });
      }

      // ── Build full participants list for booking_participants ─────────────
      // Web UI includes the primary booker as group_participants[0]; mobile only
      // sends additional guests. Detect which case applies by checking whether
      // the first participant's service_ids are a subset of draft.services.
      const assigned = v.groupAssignedParticipants ?? [];
      // Same primary detection as assignGroupServiceOwners in validateBooking.
      const assignedGuestCount = assigned.filter((a) => !a.isPrimary).length;
      const primaryIsInParticipants =
        assigned.length > 0 && assignedGuestCount < v.groupParticipants.length;

      // Guests are all group_participants except the primary if they were included.
      const guestParticipants: any[] = primaryIsInParticipants
        ? v.groupParticipants.slice(1)
        : v.groupParticipants;
      const primaryAssigned = assigned.find((p) => p.isPrimary);
      const primaryServiceIds =
        primaryAssigned?.serviceIds ??
        draft.services.map((s: any) => s.offering_id as string);

      const primaryServiceTotal = primaryServiceIds.reduce((sum: number, id: string) => {
        const svc = servicesMap.get(id);
        return addMoney(sum, svc ? Number(svc.price) : 0);
      }, 0);
      const primaryDurationMinutes = primaryServiceIds.reduce((sum: number, id: string) => {
        const svc = servicesMap.get(id);
        return sum + (svc ? svc.duration_minutes : 0);
      }, 0);
      const primaryServiceId: string | null = primaryServiceIds[0] ?? null;
      const primaryServiceOff = primaryServiceId ? v.offeringById.get(primaryServiceId) : null;
      const primaryServiceName: string | null = (primaryServiceOff as any)?.title ?? null;

      // Build the full participant list: primary (with booking_id) + guests (booking_id = null).
      const allBookingParticipants = [
        {
          id: primaryAssigned?.id,
          booking_id: booking.id as string | null,
          participant_name: clientInfo.name || (booking as any).guest_name || "Primary Contact",
          participant_email: clientInfo.email ?? null,
          participant_phone: clientInfo.phone ?? null,
          is_primary_contact: true,
          price: primaryServiceTotal,
          service_id: primaryServiceId,
          service_name: primaryServiceName,
          duration_minutes: primaryDurationMinutes || null,
          customer_id: v.customerId,
        },
        ...guestParticipants.map((p: any, guestIdx: number) => {
          const guestServiceIds: string[] = (p.service_ids ?? p.serviceIds ?? []) as string[];
          const guestAssigned = assigned.find(
            (a) => !a.isPrimary && a.name === (p.name ?? p.participant_name ?? "Guest"),
          );
          const guestId =
            guestAssigned?.id ??
            assigned.filter((a) => !a.isPrimary)[guestIdx]?.id;
          const guestPrice = guestServiceIds.reduce((sum: number, id: string) => {
            const svc = servicesMap.get(id);
            return addMoney(sum, svc ? Number(svc.price) : 0);
          }, 0);
          const guestDuration = guestServiceIds.reduce((sum: number, id: string) => {
            const svc = servicesMap.get(id);
            return sum + (svc ? svc.duration_minutes : 0);
          }, 0);
          const firstSvcId: string | null = guestServiceIds[0] ?? null;
          const guestServiceName: string | null = guestServiceIds
            .map((id: string) => (v.offeringById.get(id) as any)?.title)
            .filter(Boolean)
            .join(", ") || null;
          return {
            id: guestId,
            booking_id: null as string | null,
            participant_name: (p.name ?? p.participant_name ?? "Guest") as string,
            participant_email: (p.email ?? p.participant_email ?? null) as string | null,
            participant_phone: (p.phone ?? p.participant_phone ?? null) as string | null,
            is_primary_contact: false,
            price: guestPrice,
            service_id: firstSvcId,
            service_name: guestServiceName,
            duration_minutes: guestDuration || null,
            ...(v.groupPaymentMode === "split" && v.groupSplit
              ? {
                  amount_due: v.groupSplit.guestAmounts[guestIdx] ?? guestPrice,
                  participant_payment_status: "pending",
                }
              : {}),
          };
        }),
      ];

      const groupBooking = await createGroupBooking(
        adminSupabase,
        draft.provider_id,
        booking.id,
        [booking.id],
        allBookingParticipants,
        { groupPaymentMode: v.groupPaymentMode === "split" ? "split" : "organizer_pays_all" },
      );

      (booking as any).group_booking_id = groupBooking.id;
      (booking as any).group_booking_ref = groupBooking.ref_number;

      await adminSupabase
        .from("bookings")
        .update({ group_booking_id: groupBooking.id })
        .eq("id", booking.id);

      await tryRecalculateGroupBookingTotal(adminSupabase, groupBooking.id);

      // Split payment: each guest gets an invite link to claim and pay their share. Created
      // before notifications so the link can go into the guest's confirmation.
      const invitesByParticipantId: Record<
        string,
        { token: string; amountDue: number | null; currency: string | null }
      > = {};
      if (v.groupPaymentMode === "split" && v.groupSplit) {
        const { createGroupBookingInvite } = await import("@/lib/bookings/group-invites");
        const guestRows = allBookingParticipants.slice(1);
        await Promise.all(
          guestRows.map(async (row, guestIdx) => {
            const participantId = row.id;
            if (!participantId) return;
            const amountDue = v.groupSplit!.guestAmounts[guestIdx] ?? null;
            try {
              const invite = await createGroupBookingInvite(adminSupabase, {
                groupBookingId: groupBooking.id,
                participantId,
                invitedName: row.participant_name,
                invitedEmail: row.participant_email,
                invitedPhone: row.participant_phone,
                amountDue,
                currency: v.currency,
              });
              invitesByParticipantId[participantId] = {
                token: invite.token,
                amountDue,
                currency: v.currency ?? null,
              };
            } catch (inviteErr) {
              console.warn("[create-booking-record] group invite failed:", inviteErr);
            }
          }),
        );
      }

      // Send group notifications (best-effort)
      try {
        const { sendGroupBookingNotifications } = await import(
          "@/lib/bookings/group-booking-notifications"
        );
        await sendGroupBookingNotifications(adminSupabase, booking.id, groupBooking.id, {
          skipPrimaryContact: true,
          invitesByParticipantId,
        });
      } catch (notifError) {
        console.error("Failed to send group booking notifications:", notifError);
      }
    } catch (err: any) {
      console.error("Failed to create group booking:", err);
      const { releaseBookingSlotAfterPaymentFailure } = await import(
        "./release-booking-slot-after-payment-failure"
      );
      await releaseBookingSlotAfterPaymentFailure(
        adminSupabase,
        booking.id as string,
        v.customerId,
      );
      return responseAfterRelease(
        handleApiError(
          err instanceof Error ? err : new Error(String(err)),
          "Could not complete your group booking. Please try again.",
          "GROUP_BOOKING_CREATE_FAILED",
          500,
        ),
        booking.id as string,
      );
    }
  }

  // ── Fetch created booking_services ───────────────────────────────────────
  const { error: bookingServicesError, data: createdBookingServices } = await adminSupabase
    .from("booking_services")
    .select()
    .eq("booking_id", booking.id);

  if (bookingServicesError) {
    // §Risk-hardening 2026-04: this read previously `throw`-ed, which would
    // bubble straight to the outer 500 handler even though the booking row
    // and its services already exist in the DB. Return a structured error
    // so the caller (process-payment / outer route) can release the slot
    // cleanly.
    console.error("[create-booking-record] fetch booking_services failed:", bookingServicesError);
    await releaseVisit(
      booking.id as string,
      "Booking could not be finished — the time was released so you can try again",
    );
    return responseAfterRelease(
      handleApiError(
        new Error(bookingServicesError.message || "Failed to load booking services"),
        "Booking was created but we couldn't finish preparing it. Please try again.",
        "BOOKING_SERVICES_FETCH_ERROR",
        500,
      ),
      booking.id as string,
    );
  }

  // ── Double-booking override event ────────────────────────────────────────
  if (v.allowOverride && v.conflictResult?.hasConflict) {
    await adminSupabase.from("booking_events").insert({
      booking_id: booking.id,
      event_type: "double_booking_override",
      event_data: {
        reason: "Manual override allowed by provider settings",
        warning_acknowledged: true,
        conflicting_bookings:
          v.conflictResult.conflictingBookings?.map((cb: any) => cb.booking_id) || [],
      },
      created_by: userId,
    });
  }

  // ── Addons ───────────────────────────────────────────────────────────────
  const addonIds = (draft.addons || []) as string[];
  if (addonIds.length > 0) {
    const bookingAddonsRows = addonIds.map((id) => ({
      booking_id: booking.id,
      addon_id: id,
      quantity: 1,
      price: Number(v.addonById.get(id)?.price || 0),
      currency: v.currency,
    }));
    const { error: bookingAddonsError } = await adminSupabase
      .from("booking_addons")
      .insert(bookingAddonsRows);
    if (bookingAddonsError) {
      await releaseVisit(booking.id as string, "Add-on could not be saved — the time was released so you can try again");
      await keepBorrowedSession(booking.id as string);
      throw bookingAddonsError;
    }
  }

  // ── Products ─────────────────────────────────────────────────────────────
  const products = draft.products ?? [];
  if (products.length > 0) {
    const bookingProductsRows = products.map((product) => ({
      booking_id: booking.id,
      product_id: product.productId ?? product.product_id,
      product_variant_id: product.productVariantId ?? null,
      quantity: Number(product.quantity),
      unit_price: Number(product.unitPrice),
      total_price: Number(product.totalPrice),
      currency: v.currency,
      staff_id: null,
      stock_deducted_at: null,
    }));

    const { data: insertedProducts, error: bookingProductsError } = await adminSupabase
      .from("booking_products")
      .insert(bookingProductsRows)
      .select("id, product_id, product_variant_id");
    if (bookingProductsError) {
      await releaseVisit(booking.id as string, "Products could not be saved — the time was released so you can try again");
      await keepBorrowedSession(booking.id as string);
      throw bookingProductsError;
    }

    const unstamped = [...((insertedProducts ?? []) as Array<{
      id: string;
      product_id: string | null;
      product_variant_id?: string | null;
    }>)];
    const stockDeductedAt = new Date().toISOString();

    try {
    for (const product of products) {
      const pid = product.productId ?? product.product_id;
      const productData = pid ? v.productById.get(pid) : undefined;
      if (productData?.track_stock_quantity !== true) continue;

      const quantity = Number(product.quantity);
      if (!(quantity > 0)) continue;

      const undoTakenStock = async () => {
        const { incrementStockQuantity } = await import("@/lib/orders/product-order-lifecycle");
        const restored = await incrementStockQuantity(adminSupabase, {
          variantId: product.productVariantId ?? null,
          productId: pid ?? null,
        }, quantity);
        if (!restored) {
          console.error("[public bookings] undo stock after a failed taken mark:", pid);
        }
      };

      if (product.productVariantId) {
        const { error: variantStockError } = await (adminSupabase.rpc as any)("decrement_product_variant_stock", {
          p_variant_id: product.productVariantId,
          p_quantity: quantity,
        });
        if (variantStockError) throw variantStockError;
      } else if (pid) {
        const { error: stockError } = await adminSupabase.rpc("decrement_product_stock", {
          p_product_id: pid,
          p_quantity: quantity,
        });
        if (stockError) throw stockError;
      }

      const variantId = product.productVariantId ?? null;
      const lineIndex = unstamped.findIndex(
        (row) =>
          row.product_id === pid &&
          (row.product_variant_id ?? null) === variantId,
      );
      const line = lineIndex >= 0 ? unstamped.splice(lineIndex, 1)[0] : null;
      if (!line) {
        await undoTakenStock();
        throw new Error("Could not record the stock deduction");
      }
      const { error: stampError } = await adminSupabase
        .from("booking_products")
        .update({ stock_deducted_at: stockDeductedAt })
        .eq("id", line.id);
      if (stampError) {
        await undoTakenStock();
        throw stampError;
      }
    }
    } catch (stockErr) {
      await releaseVisit(
        booking.id as string,
        "Product stock could not be taken — the time was released so you can try again",
      );
      await keepBorrowedSession(booking.id as string);
      throw stockErr;
    }

    try {
      await syncAppointmentProductOrder(adminSupabase, booking.id);
    } catch (orderSyncError) {
      console.error(
        `[public bookings] failed to sync appointment product order for booking ${booking.id}:`,
        orderSyncError,
      );
    }
  }

  return {
    booking,
    createdBookingServices: createdBookingServices || [],
  };
}
