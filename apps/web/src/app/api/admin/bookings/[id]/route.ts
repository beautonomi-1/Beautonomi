import { NextRequest } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { requireAdminSection, successResponse, notFoundResponse, handleApiError, errorResponse  } from "@/lib/supabase/api-helpers";
import { ADMIN_SECTION_PROVIDERS_OPERATIONS } from "@/lib/admin-sections";
import { resolveAdminApiTenantId } from "@/lib/tenant/admin-request-tenant";
import { writeAuditLog, extractRequestMeta } from "@/lib/audit/audit";
import { isValidAdminBookingStatusTransition } from "@/lib/bookings/booking-status-transitions";
import {
  holdRequiredRoomsForScheduledVisit,
  releaseSalonFloorResources,
} from "@/lib/provider-waiting-room/seat-waiting-client";
import { calculateTravelFeeForHold } from "@/lib/travel/calculateTravelFeeForHold";

/** Embedded relations aligned with provider booking detail (variants, package, fees, tips, add-ons). */
const ADMIN_BOOKING_DETAIL_SELECT = `
  *,
  customer:users!bookings_customer_id_fkey(id, full_name, email, phone, avatar_url),
  provider:providers!bookings_provider_id_fkey(id, business_name, slug, email, phone),
  location:provider_locations(id, name, address_line1, city, country),
  service_packages!bookings_package_id_fkey(id, name),
  group_bookings!bookings_group_booking_id_fkey(ref_number),
  booking_services(
    id,
    offering_id,
    staff_id,
    duration_minutes,
    price,
    currency,
    customization,
    guest_name,
    scheduled_start_at,
    scheduled_end_at,
    offerings:offerings!booking_services_offering_id_fkey(id, title, variant_name, parent_service_id, service_type),
    staff:provider_staff(id, name, role)
  ),
  booking_products(
    id,
    product_id,
    product_variant_id,
    quantity,
    unit_price,
    total_price,
    notes,
    products:products!booking_products_product_id_fkey(id, name, retail_price),
    product_variant:product_variants(id, option_values)
  ),
  booking_addons(
    id,
    addon_id,
    addon_name,
    quantity,
    price
  ),
  additional_charges(
    id,
    description,
    amount,
    currency,
    status,
    requested_at,
    paid_at
  ),
  booking_tip_allocations(
    id,
    staff_id,
    amount,
    staff:provider_staff(id, name)
  )
`;

async function loadAdminBookingPayload(
  supabase: SupabaseClient,
  id: string,
  tenantId: string
): Promise<{ data: Record<string, unknown> | null; error: unknown }> {
  const { data: booking, error } = await supabase
    .from("bookings")
    .select(ADMIN_BOOKING_DETAIL_SELECT)
    .eq("id", id)
    .eq("tenant_id", tenantId)
    .single();

  if (error || !booking) {
    return { data: null, error };
  }

  const { data: transaction } = await supabase
    .from("payment_transactions")
    .select("*")
    .eq("booking_id", id)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  return {
    data: {
      ...(booking as Record<string, unknown>),
      payment_transaction: transaction ?? null,
    },
    error: null,
  };
}

/**
 * GET /api/admin/bookings/[id]
 *
 * Get detailed booking information. Uses admin client so superadmin always sees any booking.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await requireAdminSection(ADMIN_SECTION_PROVIDERS_OPERATIONS, request);

    const { id } = await params;
    const supabase = getSupabaseAdmin();
    const tenantId = await resolveAdminApiTenantId(request);

    const { data: payload, error } = await loadAdminBookingPayload(supabase, id, tenantId);
    if (error || !payload) {
      return notFoundResponse("Booking not found");
    }

    // Lifecycle coherence (mirrors customer + provider detail endpoints):
    // a row stuck in `pending_payment` while already paid is misleading. The
    // DB trigger (migration 595) repairs this automatically, but if a list
    // hits this endpoint before the trigger has caught up, normalise here too.
    const _payloadRow = payload.data as Record<string, unknown> | null;
    if (_payloadRow) {
      const _adminStatus = _payloadRow.status as string | undefined;
      const _adminPaymentStatus = _payloadRow.payment_status as string | undefined;
      if (
        _adminStatus === "pending_payment" &&
        (_adminPaymentStatus === "paid" || _adminPaymentStatus === "partially_paid")
      ) {
        _payloadRow.status = "pending";
        // Fire-and-forget DB repair so future reads are also correct.
        import("@/lib/bookings/sync-booking-after-paystack-success")
          .then(({ syncBookingAfterPaystackSuccess }) =>
            syncBookingAfterPaystackSuccess(supabase, id).catch(() => {}),
          )
          .catch(() => {});
      }
    }

    return successResponse(payload);
  } catch (error) {
    return handleApiError(error, "Failed to fetch booking");
  }
}

/**
 * PATCH /api/admin/bookings/[id]
 *
 * Update booking details
 */
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { user: admin } = await requireAdminSection(ADMIN_SECTION_PROVIDERS_OPERATIONS, request);
    const { id } = await params;
    const supabase = getSupabaseAdmin();
    const tenantId = await resolveAdminApiTenantId(request);
    const body = await request.json();

    // Verify booking exists
    const { data: booking } = await supabase
      .from("bookings")
      .select("id, status, location_type, provider_id, travel_fee, total_amount, address_line1, address_city, address_country, address_postal_code, address_latitude, address_longitude")
      .eq("id", id)
      .eq("tenant_id", tenantId)
      .single();

    if (!booking) {
      return notFoundResponse("Booking not found");
    }

    const currentStatus = (booking as { status?: string }).status ?? "";
    if (
      body.status !== undefined &&
      body.status !== currentStatus &&
      !isValidAdminBookingStatusTransition(currentStatus, String(body.status))
    ) {
      return errorResponse(
        `Cannot transition booking from ${currentStatus} to ${String(body.status)}`,
        "INVALID_STATUS_TRANSITION",
        400
      );
    }

    const updateData: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };

    if (body.status !== undefined) updateData.status = body.status;
    if (body.scheduled_at !== undefined) updateData.scheduled_at = body.scheduled_at;
    if (body.location_type === "at_home") {
      updateData.location_id = null;
    } else if (body.location_id !== undefined) {
      updateData.location_id = body.location_id;
    }
    if (body.location_type !== undefined) updateData.location_type = body.location_type;
    if (body.address_line1 !== undefined) updateData.address_line1 = body.address_line1;
    if (body.address_line2 !== undefined) updateData.address_line2 = body.address_line2;
    if (body.address_city !== undefined) updateData.address_city = body.address_city;
    else if (body.city !== undefined) updateData.address_city = body.city;
    if (body.address_state !== undefined) updateData.address_state = body.address_state;
    if (body.address_postal_code !== undefined) updateData.address_postal_code = body.address_postal_code;
    if (body.address_country !== undefined) updateData.address_country = body.address_country;
    else if (body.country !== undefined) updateData.address_country = body.country;
    if (body.total_amount !== undefined) updateData.total_amount = body.total_amount;
    if (body.notes !== undefined) updateData.notes = body.notes;
    if (body.admin_notes !== undefined) updateData.admin_notes = body.admin_notes;
    if (body.payment_status !== undefined) updateData.payment_status = body.payment_status;

    // Provider reassignment (admin-only — verify target provider exists in same tenant)
    if (body.provider_id !== undefined) {
      const { data: targetProvider } = await supabase
        .from("providers")
        .select("id, tenant_id, status")
        .eq("id", body.provider_id)
        .eq("tenant_id", tenantId)
        .eq("status", "active")
        .maybeSingle();
      if (!targetProvider) {
        return errorResponse("Target provider not found or not active in this tenant", "INVALID_PROVIDER", 400);
      }
      updateData.provider_id = body.provider_id;
    }

    const previousLocation = String((booking as { location_type?: string | null }).location_type ?? "at_salon");
    const nextLocation = body.location_type !== undefined ? String(body.location_type) : previousLocation;
    const movingHome = nextLocation === "at_home" && previousLocation !== "at_home";
    const movingToSalon = nextLocation !== "at_home" && previousLocation === "at_home";
    const visitStillOpen = !["completed", "cancelled", "no_show"].includes(currentStatus);
    const roomsAddedForSalonMove: string[] = [];
    if (movingToSalon && visitStillOpen) {
      const beforeLoad = await supabase.from("booking_resources").select("resource_id").eq("booking_id", id);
      if (beforeLoad.error && beforeLoad.error.code !== "42P01") {
        return errorResponse(
          "We could not confirm that room is free right now. Please try again in a moment.",
          "SEAT_CHECK_UNAVAILABLE",
          503,
        );
      }
      const before = new Set(
        ((beforeLoad.data ?? []) as Array<{ resource_id?: string }>)
          .map((row) => String(row.resource_id ?? ""))
          .filter(Boolean),
      );
      const roomHold = await holdRequiredRoomsForScheduledVisit(supabase, id, "at_salon");
      if (!roomHold.ok) return errorResponse(roomHold.message, roomHold.code, roomHold.status);
      const afterLoad = await supabase.from("booking_resources").select("resource_id").eq("booking_id", id);
      for (const row of (afterLoad.data ?? []) as Array<{ resource_id?: string }>) {
        const resourceId = String(row.resource_id ?? "");
        if (resourceId && !before.has(resourceId)) roomsAddedForSalonMove.push(resourceId);
      }
    }

    const row = booking as {
      provider_id?: string;
      travel_fee?: number | null;
      total_amount?: number | null;
      address_line1?: string | null;
      address_city?: string | null;
      address_country?: string | null;
      address_postal_code?: string | null;
      address_latitude?: number | null;
      address_longitude?: number | null;
    };
    const addressTouched =
      body.address_line1 !== undefined ||
      body.address_city !== undefined ||
      body.address_latitude != null ||
      body.address_longitude != null;
    if (nextLocation === "at_home" && (movingHome || addressTouched)) {
      const lat = body.address_latitude != null ? Number(body.address_latitude) : Number(row.address_latitude);
      const lng = body.address_longitude != null ? Number(body.address_longitude) : Number(row.address_longitude);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return errorResponse(
          "A house call needs a validated customer address.",
          "VALIDATION_ERROR",
          400,
        );
      }
      const providerId = String(updateData.provider_id ?? row.provider_id ?? "");
      const quote = await calculateTravelFeeForHold(supabase, providerId, {
        latitude: lat,
        longitude: lng,
        line1: String(body.address_line1 ?? row.address_line1 ?? ""),
        city: String(body.address_city ?? body.city ?? row.address_city ?? ""),
        country: String(body.address_country ?? body.country ?? row.address_country ?? ""),
        postal_code: String(body.address_postal_code ?? row.address_postal_code ?? ""),
      });
      if (quote.errorCode === "SERVICE_UNAVAILABLE") {
        return errorResponse("Could not verify the travel fee. Please try again.", "SERVICE_UNAVAILABLE", 503);
      }
      if (!quote.withinServiceArea) {
        return errorResponse(
          "This address is outside the provider's service area.",
          quote.errorCode ?? "OUTSIDE_SERVICE_AREA",
          400,
        );
      }
      const nextFee = Math.max(0, Number(quote.travelFee) || 0);
      const previousFee = Math.max(0, Number(row.travel_fee) || 0);
      updateData.travel_fee = nextFee;
      updateData.address_latitude = lat;
      updateData.address_longitude = lng;
      if (body.total_amount === undefined) {
        updateData.total_amount = Math.max(0, Number(row.total_amount ?? 0) + (nextFee - previousFee));
      }
    }
    if (movingToSalon) {
      const previousFee = Math.max(0, Number(row.travel_fee) || 0);
      updateData.travel_fee = 0;
      if (body.total_amount === undefined) {
        updateData.total_amount = Math.max(0, Number(row.total_amount ?? 0) - previousFee);
      }
    }

    const { error: updateError } = await supabase
      .from("bookings")
      .update(updateData)
      .eq("id", id)
      .eq("tenant_id", tenantId);

    if (updateError) {
      if (roomsAddedForSalonMove.length > 0) {
        await supabase.from("booking_resources").delete().eq("booking_id", id).in("resource_id", roomsAddedForSalonMove);
      }
      return handleApiError(updateError, "Failed to update booking");
    }

    if (movingHome) {
      await releaseSalonFloorResources(supabase, id);
    }

    const { data: updatedPayload, error: reloadError } = await loadAdminBookingPayload(supabase, id, tenantId);
    if (reloadError || !updatedPayload) {
      return handleApiError(reloadError ?? new Error("Failed to reload booking"), "Failed to update booking");
    }

    // Notify customer if status changed
    if (body.status && body.status !== (booking as { status?: string }).status) {
      try {
        const { sendToUser } = await import("@/lib/notifications/onesignal");
        const { data: bookingData } = await supabase
          .from("bookings")
          .select("customer_id, booking_number")
          .eq("id", id)
          .eq("tenant_id", tenantId)
          .single();

        if (bookingData) {
          const bd = bookingData as { customer_id?: string; booking_number?: string };
          if (bd.customer_id) {
            await sendToUser(
              bd.customer_id,
              {
                title: "Booking Updated",
                message: `Your booking ${bd.booking_number ?? ""} has been updated.`,
                data: {
                  type: "booking_updated",
                  booking_id: id,
                },
                url: `/account-settings/bookings/${id}`,
              },
              ["push"],
              { appType: "customer" }
            );
          }
        }
      } catch (notifError) {
        console.error("Error sending notification:", notifError);
      }
    }

    const reqMeta = extractRequestMeta(request);
    await writeAuditLog({
      actor_user_id: admin.id,
      actor_role: admin.role,
      action: "admin.booking.update",
      entity_type: "booking",
      entity_id: id,
      module: "providers_operations",
      risk_level: "high",
      retention_tier: "operational",
      status: "succeeded",
      before_json: { status: (booking as { status?: string }).status },
      after_json: updateData,
      changed_fields: Object.keys(updateData).filter((k) => k !== "updated_at"),
      ip_address: reqMeta.ip_address,
      user_agent: reqMeta.user_agent,
    });

    return successResponse(updatedPayload);
  } catch (error) {
    return handleApiError(error, "Failed to update booking");
  }
}
