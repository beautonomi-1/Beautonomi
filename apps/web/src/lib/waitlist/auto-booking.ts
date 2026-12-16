/**
 * Waitlist Auto-Booking
 * Automatically creates bookings for waitlist entries when slots become available
 */

import { SupabaseClient } from '@supabase/supabase-js';
import type { WaitlistMatch } from './matching';
import { getSupabaseAdmin } from '@/lib/supabase/admin';
import {
  providerMoneyLocaleFromParts,
  resolveProviderMoneyLocale,
} from '@/lib/invoices/provider-money-locale';
import { normalizeProviderTimezone } from '@/lib/availability/time-utils';
import {
  resolveWaitlistProviderVat,
  waitlistBookingMoney,
  waitlistBookingRpcInsertMoney,
} from '@/lib/waitlist/waitlist-booking-financials';
import { parseSelectedDatetimeInProviderTz } from '@/lib/bookings/parse-selected-datetime-in-provider-tz';
import { waitlistBookingNotes } from '@/lib/waitlist/waitlist-match-filter';
import { claimWaitlistEntry, releaseWaitlistClaim } from '@/lib/waitlist/link-waitlist-booking';
import { calculateTravelFeeForHold } from '@/lib/travel/calculateTravelFeeForHold';

/** Wall-clock waitlist slot (`YYYY-MM-DD` + `HH:MM`) in the salon's timezone. */
export function waitlistSlotInstant(
  dateYmd: string,
  timeHHMM: string,
  timezone?: string | null,
): Date {
  return parseSelectedDatetimeInProviderTz(dateYmd, timeHHMM, timezone);
}

/**
 * Check if provider has auto-booking enabled
 */
export async function isAutoBookingEnabled(
  supabase: SupabaseClient,
  providerId: string
): Promise<boolean> {
  const { data: provider } = await supabase
    .from('providers')
    .select('waitlist_auto_booking_enabled')
    .eq('id', providerId)
    .single();

  return provider?.waitlist_auto_booking_enabled === true;
}

/**
 * Automatically create booking for waitlist entry
 */
export async function createAutoBooking(
  supabase: SupabaseClient,
  match: WaitlistMatch,
  scheduledAtOverride?: Date,
  place?: WaitlistBookingPlace,
): Promise<{ success: boolean; bookingId?: string; error?: string }> {
  const { entry, availableSlots } = match;
  const overrideIsValid =
    scheduledAtOverride instanceof Date && Number.isFinite(scheduledAtOverride.getTime());

  if (!overrideIsValid && (!Array.isArray(availableSlots) || availableSlots.length === 0)) {
    return { success: false, error: 'No available slots' };
  }

  let slotDate: Date;
  if (overrideIsValid && scheduledAtOverride) {
    slotDate = scheduledAtOverride;
  } else {
    const selectedSlot = availableSlots[0];
    if (!selectedSlot) {
      return { success: false, error: 'No available slots' };
    }
    const { data: providerTzRow } = await getSupabaseAdmin()
      .from('providers')
      .select('timezone, tenant_id')
      .eq('id', entry.provider_id ?? '')
      .maybeSingle();
    const storedTimezone = (providerTzRow as { timezone?: string | null } | null)?.timezone;
    const slotTenantId = (providerTzRow as { tenant_id?: string | null } | null)?.tenant_id ?? null;
    let tenantTimezone: string | null = null;
    if (slotTenantId && !normalizeProviderTimezone(storedTimezone)) {
      const { data: tenant } = await getSupabaseAdmin()
        .from('tenants')
        .select('default_timezone')
        .eq('id', slotTenantId)
        .maybeSingle();
      tenantTimezone =
        (tenant as { default_timezone?: string | null } | null)?.default_timezone ?? null;
    }
    slotDate = waitlistSlotInstant(
      selectedSlot.date,
      selectedSlot.time,
      providerMoneyLocaleFromParts(
        { timezone: storedTimezone },
        { default_timezone: tenantTimezone },
      ).timezone,
    );
  }

  if (!Number.isFinite(slotDate.getTime())) {
    return { success: false, error: 'Invalid slot time' };
  }

  // Get service details
  if (!entry.service_id) {
    return { success: false, error: 'Service ID required for auto-booking' };
  }

  const { data: service } = await supabase
    .from('offerings')
    .select('id, duration_minutes, buffer_minutes, price, currency, provider_id')
    .eq('id', entry.service_id)
    .single();

  if (!service) {
    return { success: false, error: 'Service not found' };
  }

  // Get staff ID (use entry staff_id or find available staff)
  let staffId = entry.staff_id;
  if (!staffId) {
    const { data: staff } = await supabase
      .from('provider_staff')
      .select('id')
      .eq('provider_id', entry.provider_id)
      .eq('is_active', true)
      .limit(1)
      .single();
    
    if (!staff) {
      return { success: false, error: 'No available staff' };
    }
    staffId = staff.id;
  }

  const durationMinutes = Number(service.duration_minutes) || 60;
  const bufferMinutes = Number((service as any).buffer_minutes || 0);
  const endTime = new Date(slotDate.getTime() + durationMinutes * 60000);
  const lockEndTime = new Date(slotDate.getTime() + (durationMinutes + bufferMinutes) * 60000);
  const adminSupabase = getSupabaseAdmin();
  const providerId = String(entry.provider_id || (service as { provider_id?: string }).provider_id || "");
  const serviceCurrency = typeof service.currency === "string" ? service.currency.trim() : "";
  const currency = /^[A-Za-z]{3}$/.test(serviceCurrency)
    ? serviceCurrency.toUpperCase()
    : (await resolveProviderMoneyLocale(adminSupabase, providerId)).currency;
  const claim = await claimWaitlistEntry(adminSupabase, {
    providerId,
    waitlistEntryId: entry.id,
  });
  if (!claim.claimed || !claim.previousStatus) {
    return { success: false, error: "Waitlist entry is no longer waiting" };
  }
  let bookingSaved = false;
  const releaseClaim = async () => {
    if (bookingSaved || !claim.previousStatus) return;
    await releaseWaitlistClaim(adminSupabase, {
      providerId,
      waitlistEntryId: entry.id,
      previousStatus: claim.previousStatus,
    });
  };
  let waitlistVat: Awaited<ReturnType<typeof resolveWaitlistProviderVat>>;
  try {
  waitlistVat = await resolveWaitlistProviderVat(adminSupabase, providerId || entry.provider_id);
  const atHome = place?.location_type === "at_home";
  let travelFee = 0;
  let travelBufferMinutes = 0;
  if (atHome) {
    const lat = Number(place?.address_latitude);
    const lng = Number(place?.address_longitude);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
      await releaseClaim();
      return { success: false, error: "missing_address_coordinates" };
    }
    const quote = await calculateTravelFeeForHold(adminSupabase, providerId || entry.provider_id, {
      latitude: lat,
      longitude: lng,
      line1: place?.address_line1 ?? undefined,
      city: place?.address_city ?? undefined,
      country: place?.address_country ?? undefined,
      postal_code: place?.address_postal_code ?? undefined,
    });
    if (!quote.withinServiceArea) {
      await releaseClaim();
      return { success: false, error: quote.errorCode ?? "address_outside_service_area" };
    }
    travelFee = Math.max(0, Number(quote.travelFee) || 0);
    travelBufferMinutes = Math.max(0, Number(quote.bufferMinutes) || 0);
  }
  const money = waitlistBookingMoney({
    servicePrice: Number(service.price),
    currency,
    vat: waitlistVat,
    travelFee,
  });
  const lockStart = new Date(slotDate.getTime() - travelBufferMinutes * 60000);

    const bookingData = {
      provider_id: entry.provider_id,
      customer_id: entry.customer_id,
      guest_name: entry.customer_name,
      guest_email: entry.customer_email,
      guest_phone: entry.customer_phone,
      location_type: atHome ? "at_home" : "at_salon",
      ...(atHome ? { location_id: null } : place?.location_id ? { location_id: place.location_id } : {}),
      ...(place?.address_line1 ? { address_line1: place.address_line1 } : {}),
      ...(place?.address_city ? { address_city: place.address_city } : {}),
      ...(place?.address_state ? { address_state: place.address_state } : {}),
      ...(place?.address_postal_code ? { address_postal_code: place.address_postal_code } : {}),
      ...(place?.address_country ? { address_country: place.address_country } : {}),
      ...(atHome
        ? {
            address_latitude: Number(place?.address_latitude),
            address_longitude: Number(place?.address_longitude),
          }
        : {}),
      scheduled_at: slotDate.toISOString(),
      status: 'pending',
      notes: waitlistBookingNotes(entry.id),
      ...waitlistBookingRpcInsertMoney(money),
      booking_source: "online",
    };

    const bookingServicesData = [{
      offering_id: service.id,
      staff_id: staffId,
      duration_minutes: durationMinutes,
      price: Number(service.price),
      currency,
      scheduled_start_at: slotDate.toISOString(),
      scheduled_end_at: endTime.toISOString(),
    }];

    const { canOverrideDoubleBooking } = await import("@/lib/bookings/conflict-check");
    const allowStaffOverlap = providerId
      ? await canOverrideDoubleBooking(adminSupabase, providerId)
      : false;
    if (allowStaffOverlap) {
      (bookingData as { allow_double_booking?: boolean }).allow_double_booking = true;
    }
    let resourceIds: string[] = [];
    try {
      const { getRequiredResourcesForOffering } = await import("@/lib/resources/assignment");
      resourceIds = await getRequiredResourcesForOffering(
        adminSupabase,
        service.id,
        atHome ? "at_home" : "at_salon",
      );
    } catch (resourceErr) {
      console.warn("[waitlist auto-book] resource lookup skipped", resourceErr);
    }
    const { data: bookingId, error: bookingError } = await adminSupabase.rpc(
      'create_booking_with_locking',
      {
        p_booking_data: bookingData as Record<string, unknown>,
        p_booking_services: bookingServicesData as unknown[],
        p_staff_id: allowStaffOverlap ? null : staffId,
        p_start_at: allowStaffOverlap ? null : lockStart.toISOString(),
        p_end_at: allowStaffOverlap ? null : lockEndTime.toISOString(),
        p_entitlement_id: null,
        p_entitlement_customer_id: null,
        p_resource_ids: resourceIds.length > 0 ? resourceIds : null,
        p_resource_start_at: resourceIds.length > 0 ? slotDate.toISOString() : null,
        p_resource_end_at: resourceIds.length > 0 ? lockEndTime.toISOString() : null,
      }
    );

    if (bookingError || !bookingId) {
      await releaseClaim();
      const message = bookingError?.message || 'Failed to create booking';
      return {
        success: false,
        error: /RESOURCE_CONFLICT/i.test(message) ? 'resource_conflict' : message,
      };
    }

    bookingSaved = true;
    await adminSupabase
      .from('bookings')
      .update(money)
      .eq('id', bookingId);

    return { success: true, bookingId };
  } catch (error) {
    await releaseClaim();
    console.error('Error creating auto-booking:', error);
    return { 
      success: false, 
      error: error instanceof Error ? error.message : 'Unknown error' 
    };
  }
}

export type WaitlistBookingPlace = {
  location_type?: string | null;
  location_id?: string | null;
  address_line1?: string | null;
  address_city?: string | null;
  address_state?: string | null;
  address_postal_code?: string | null;
  address_country?: string | null;
  address_latitude?: number | null;
  address_longitude?: number | null;
};

/** Book one waitlist client at a freed appointment's existing instant. */
export async function createAutoBookingAtInstant(
  supabase: SupabaseClient,
  entry: WaitlistMatch['entry'],
  scheduledAt: Date,
  staffId: string,
  serviceId: string,
  place?: WaitlistBookingPlace,
): Promise<{ success: boolean; bookingId?: string; error?: string }> {
  return createAutoBooking(
    supabase,
    {
      entry: { ...entry, staff_id: staffId, service_id: serviceId },
      availableSlots: [],
    },
    scheduledAt,
    place,
  );
}

/**
 * Process waitlist matches with auto-booking if enabled
 */
export async function processWaitlistMatches(
  supabase: SupabaseClient,
  matches: WaitlistMatch[],
  providerId: string
): Promise<void> {
  const autoBookingEnabled = await isAutoBookingEnabled(supabase, providerId);

  for (const match of matches) {
    if (!match?.entry?.id) continue;
    if (autoBookingEnabled) {
      // Attempt auto-booking
      const result = await createAutoBooking(supabase, match);
      
      if (result.success) {
        // Booking created successfully, send confirmation notification
        const { notifyWaitlistMatch } = await import('./notifications');
        await notifyWaitlistMatch(supabase, match, undefined);
        
        // Update notification to indicate auto-booking
        await supabase
          .from('waitlist_entries')
          .update({
            notes: `Auto-booked. Booking ID: ${result.bookingId}`,
          })
          .eq('id', match.entry.id);
      } else {
        // Auto-booking failed, send notification for manual booking
        const { notifyWaitlistMatch } = await import('./notifications');
        await notifyWaitlistMatch(supabase, match, undefined);
      }
    } else {
      // Auto-booking disabled, just send notification
      const { notifyWaitlistMatch } = await import('./notifications');
      await notifyWaitlistMatch(supabase, match, undefined);
    }
  }
}
