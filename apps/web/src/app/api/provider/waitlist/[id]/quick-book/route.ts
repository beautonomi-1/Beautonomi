import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import {
  mergeWaitlistContact,
  WAITLIST_COLUMNS_WITHOUT_CONTACT,
} from "@/lib/waitlist/waitlist-columns";
import { waitlistBookingNotes } from "@/lib/waitlist/waitlist-match-filter";
import { queueGuestBookingConfirmation } from "@/lib/waitlist/notify-guest";
import { getProviderIdForUser, successResponse, handleApiError } from "@/lib/supabase/api-helpers";
import { requirePermission } from "@/lib/auth/requirePermission";
import { z } from "zod";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { resolveTenantIdWithZaFallback } from "@/lib/tenant/resolve-tenant-from-db";
import { providerMoneyLocaleFromParts } from "@/lib/invoices/provider-money-locale";
import { parseSelectedDatetimeInProviderTz } from "@/lib/bookings/parse-selected-datetime-in-provider-tz";
import {
  resolveWaitlistProviderVat,
  waitlistBookingMoney,
} from "@/lib/waitlist/waitlist-booking-financials";

const quickBookSchema = z.object({
  date: z.string().date(),
  time: z.string().regex(/^\d{2}:\d{2}$/), // HH:MM format
  staff_id: z.string().uuid().optional(),
});

/**
 * POST /api/provider/waitlist/[id]/quick-book
 * 
 * Convert waitlist entry to booking (quick booking)
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const permissionCheck = await requirePermission('create_appointments', request);
    if (!permissionCheck.authorized) {
      return permissionCheck.response!;
    }
    const { user } = permissionCheck;
    const { id: waitlistEntryId } = await params;
    const body = await request.json();

    const validationResult = quickBookSchema.safeParse(body);
    if (!validationResult.success) {
      return handleApiError(
        new Error(validationResult.error.issues.map((e: any) => e.message).join(", ")),
        "Validation failed",
        "VALIDATION_ERROR",
        400
      );
    }

    const { date, time, staff_id } = validationResult.data;
    const supabase = await getSupabaseServer(request);
    const adminSupabase = getSupabaseAdmin();

    // Load waitlist entry (provider owner and linked staff must both be allowed)
    const { data: entry, error: entryError } = await supabase
      .from("waitlist_entries")
      .select(WAITLIST_COLUMNS_WITHOUT_CONTACT)
      .eq("id", waitlistEntryId)
      .single();

    if (entryError || !entry) {
      return handleApiError(
        new Error("Waitlist entry not found"),
        "Waitlist entry not found",
        "NOT_FOUND",
        404
      );
    }
    const row = entry as unknown as {
      provider_id: string;
      status: string;
      service_id: string | null;
      staff_id: string | null;
      customer_id: string | null;
      customer_name: string | null;
      location_id: string | null;
    };
    const [contact] = await mergeWaitlistContact([{ id: waitlistEntryId }], true);

    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId || providerId !== row.provider_id) {
      return handleApiError(
        new Error("Unauthorized"),
        "You can only book waitlist entries for your provider",
        "UNAUTHORIZED",
        403
      );
    }

    if (row.status !== 'waiting' && row.status !== 'contacted') {
      return handleApiError(
        new Error("Waitlist entry is not available for booking"),
        "This waitlist entry cannot be booked",
        "INVALID_STATUS",
        400
      );
    }

    const { data: providerTenantRow } = await adminSupabase
      .from("providers")
      .select("tenant_id")
      .eq("id", row.provider_id)
      .maybeSingle();
    const bookingTenantId =
      (providerTenantRow as { tenant_id?: string | null } | null)?.tenant_id ?? null;
    const effectiveTenantId =
      bookingTenantId ?? (await resolveTenantIdWithZaFallback(request));
    const tenantRegion = await getTenantRegionConfig(effectiveTenantId);

    // Get service details
    let serviceDuration = 60;
    let servicePrice = 0;
    let serviceTitle = "your requested service";
    let serviceCurrency: string | null = null;
    if (row.service_id) {
      const { data: service } = await supabase
        .from('offerings')
        .select('duration_minutes, price, title, currency')
        .eq('id', row.service_id)
        .single();
      
      if (service) {
        serviceDuration = service.duration_minutes || 60;
        servicePrice = service.price || 0;
        if (service.title) serviceTitle = service.title;
        serviceCurrency = (service as { currency?: string | null }).currency ?? null;
      }
    }

    // §Provider-audit 2026-04 (round 7): `date` / `time` are the provider's
    // wall-clock selection from the waitlist sheet, NOT UTC. The previous
    // `new Date(\`${date}T${time}:00Z\`)` forced UTC interpretation, so a
    // provider in Africa/Johannesburg who quick-booked a waitlist entry for
    // 09:00 was silently creating a booking at 11:00 local. Resolve the
    // provider's business timezone and convert using the shared helper that
    // already handles `GMT±N` legacy values and malformed IANA strings.
    const { data: providerTzRow } = await adminSupabase
      .from("providers")
      .select("timezone, currency, business_name, business_type")
      .eq("id", row.provider_id)
      .maybeSingle();
    const providerTz = (providerTzRow as { timezone?: string | null } | null)?.timezone;
    const providerCurrency = (providerTzRow as { currency?: string | null } | null)?.currency;
    const moneyLocale = providerMoneyLocaleFromParts(
      { timezone: providerTz, currency: serviceCurrency || providerCurrency },
      {
        default_timezone: tenantRegion?.defaultTimezone,
        default_currency: tenantRegion?.defaultCurrency,
      },
    );
    const bookingDatetime = parseSelectedDatetimeInProviderTz(
      date,
      time,
      moneyLocale.timezone,
    );

    const bookingEnd = new Date(bookingDatetime.getTime() + serviceDuration * 60000);

    // Validate conflicts before creating the booking
    const effectiveStaffId = staff_id || row.staff_id;
    const { canOverrideDoubleBooking, checkBookingConflict } = await import("@/lib/bookings/conflict-check");
    const allowStaffOverlap = await canOverrideDoubleBooking(adminSupabase, row.provider_id);
    if (effectiveStaffId && !allowStaffOverlap) {
      const conflictResult = await checkBookingConflict(
        adminSupabase,
        effectiveStaffId,
        bookingDatetime,
        bookingEnd,
        0
      );
      if (conflictResult.hasConflict) {
        return handleApiError(
          new Error("Time slot conflict"),
          "This time slot conflicts with an existing booking. Please choose a different time.",
          "BOOKING_CONFLICT",
          409
        );
      }
    }

    const waitlistVat = await resolveWaitlistProviderVat(adminSupabase, row.provider_id);
    const money = waitlistBookingMoney({
      servicePrice,
      currency: moneyLocale.currency,
      vat: waitlistVat,
    });

    const { claimWaitlistEntry, releaseWaitlistClaim } = await import(
      "@/lib/waitlist/link-waitlist-booking"
    );
    const claim = await claimWaitlistEntry(adminSupabase, {
      providerId: row.provider_id,
      waitlistEntryId,
    });
    if (!claim.claimed || !claim.previousStatus) {
      return handleApiError(
        new Error("Waitlist entry is not available for booking"),
        "This waitlist entry cannot be booked",
        "INVALID_STATUS",
        400
      );
    }
    const releaseClaim = () =>
      releaseWaitlistClaim(adminSupabase, {
        providerId: row.provider_id,
        waitlistEntryId,
        previousStatus: claim.previousStatus!,
      });

    let locationType: "at_salon" | "at_home" = "at_salon";
    const businessType = (providerTzRow as { business_type?: string | null } | null)?.business_type;
    if (row.location_id) {
      const { data: locationRow } = await adminSupabase
        .from("provider_locations")
        .select("location_type")
        .eq("id", row.location_id)
        .maybeSingle();
      const stored = (locationRow as { location_type?: string | null } | null)?.location_type;
      locationType = stored === "base" ? "at_home" : "at_salon";
    } else if (businessType === "freelancer" || businessType === "mobile") {
      locationType = "at_home";
    }
    if (locationType === "at_home") {
      await releaseClaim();
      return handleApiError(
        new Error("house call address required"),
        "A house call needs a validated customer address. Create that visit from the calendar.",
        "HOUSE_CALL_ADDRESS_REQUIRED",
        400,
      );
    }

    let requiredResourceIds: string[] = [];
    if (row.service_id) {
      try {
        const { checkResourceAvailability, getRequiredResourcesForOffering } = await import(
          "@/lib/resources/assignment"
        );
        const required = await getRequiredResourcesForOffering(
          adminSupabase,
          row.service_id,
          locationType,
        );
        requiredResourceIds = required;
        if (required.length > 0) {
          const resourceCheck = await checkResourceAvailability(
            adminSupabase,
            required,
            bookingDatetime,
            bookingEnd,
          );
          if (!resourceCheck.available) {
            await releaseClaim();
            return handleApiError(
              new Error("Required room is full"),
              "A required room or piece of equipment is full for this time. Choose another time.",
              "RESOURCE_CONFLICT",
              409,
            );
          }
        }
      } catch (resourceErr) {
        console.warn("[waitlist quick-book] resource pre-check skipped", resourceErr);
      }
    }

    // Create booking
    const { data: booking, error: bookingError } = await adminSupabase
      .from('bookings')
      .insert({
        provider_id: row.provider_id,
        customer_id: row.customer_id,
        guest_name: row.customer_name,
        guest_email: contact?.customer_email ?? null,
        guest_phone: contact?.customer_phone ?? null,
        tenant_id: bookingTenantId,
        booking_number: "",
        scheduled_at: bookingDatetime.toISOString(),
        location_type: locationType,
        ...(row.location_id ? { location_id: row.location_id } : {}),
        notes: waitlistBookingNotes(waitlistEntryId),
        status: 'confirmed',
        payment_status: "pending",
        ...money,
      })
      .select()
      .single();

    if (bookingError) {
      await releaseClaim();
      throw bookingError;
    }

    // Create booking service if service_id exists
    if (row.service_id) {
      const { error: serviceError } = await adminSupabase
        .from('booking_services')
        .insert({
          booking_id: booking.id,
          offering_id: row.service_id,
          staff_id: staff_id || row.staff_id || null,
          scheduled_start_at: bookingDatetime.toISOString(),
          scheduled_end_at: bookingEnd.toISOString(),
          duration_minutes: serviceDuration,
          price: servicePrice,
          currency: moneyLocale.currency,
          guest_name: row.customer_name,
        });

      if (serviceError) {
        await adminSupabase.from("bookings").delete().eq("id", booking.id);
        await releaseClaim();
        throw serviceError;
      }
    }

    if (requiredResourceIds.length > 0) {
      try {
        const { assignResourcesToBooking, checkResourceAvailability } = await import(
          "@/lib/resources/assignment"
        );
        const reserved = await checkResourceAvailability(
          adminSupabase,
          requiredResourceIds,
          bookingDatetime,
          bookingEnd,
          booking.id,
        );
        if (!reserved.available) {
          await adminSupabase.from("bookings").delete().eq("id", booking.id);
          await releaseClaim();
          return handleApiError(
            new Error("Required room is full"),
            "A required room or piece of equipment is full for this time. Choose another time.",
            "RESOURCE_CONFLICT",
            409,
          );
        }
        await assignResourcesToBooking(
          adminSupabase,
          requiredResourceIds.map((resourceId) => ({
            booking_id: booking.id,
            resource_id: resourceId,
            scheduled_start_at: bookingDatetime.toISOString(),
            scheduled_end_at: bookingEnd.toISOString(),
          })),
        );
      } catch (resourceErr) {
        await adminSupabase.from("bookings").delete().eq("id", booking.id);
        await releaseClaim();
        console.warn("[waitlist quick-book] resource assignment failed", resourceErr);
        return handleApiError(
          resourceErr,
          "A required room or piece of equipment is full for this time. Choose another time.",
          "RESOURCE_CONFLICT",
          409,
        );
      }
    }

    // Create booking event
    await adminSupabase.from('booking_events').insert({
      booking_id: booking.id,
      event_type: 'created',
      event_data: {
        source: 'waitlist',
        waitlist_entry_id: waitlistEntryId,
      },
      created_by: user.id,
    });

    if (row.customer_id) {
      const { sendBookingConfirmationNotification } = await import('@/lib/bookings/notifications');
      await sendBookingConfirmationNotification(booking.id);
    } else {
      try {
        const providerName =
          (providerTzRow as { business_name?: string | null } | null)?.business_name || "the salon";
        await queueGuestBookingConfirmation({
          bookingId: booking.id,
          email: contact?.customer_email ?? null,
          phone: contact?.customer_phone ?? null,
          tenantId: bookingTenantId,
          variables: {
            provider_name: providerName,
            booking_date: date,
            booking_time: time,
            services: serviceTitle,
            total_amount: `${money.currency} ${money.total_amount}`,
            booking_number: String(booking.booking_number || ""),
            booking_id: booking.id,
          },
        });
      } catch (notifyError) {
        console.error("Waitlist quick-book guest confirmation failed", {
          waitlist_entry_id: waitlistEntryId,
          booking_id: booking.id,
          notifyError,
        });
      }
    }

    const { guest_email: _guestEmail, guest_phone: _guestPhone, ...safeBooking } = booking;
    return successResponse({
      booking: safeBooking,
      message: "Booking created from waitlist successfully",
    });
  } catch (error) {
    return handleApiError(error, "Failed to create booking from waitlist");
  }
}
