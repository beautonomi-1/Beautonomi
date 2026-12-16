/**
 * Waitlist Matching Logic
 * Matches waitlist entries with available booking slots
 */

import { getSupabaseAdmin } from "@/lib/supabase/admin";
import {
  mergeWaitlistContact,
  WAITLIST_COLUMNS_WITHOUT_CONTACT,
} from "@/lib/waitlist/waitlist-columns";

export interface WaitlistMatch {
  entry: {
    id: string;
    provider_id?: string;
    service_id?: string;
    staff_id?: string | null;
    customer_id?: string;
    customer_email?: string;
    customer_name?: string;
    customer_phone?: string;
    [key: string]: any;
  };
  availableSlots: Array<{ date: string; time: string }>;
  matchReason?: string;
}
import { sendTemplateNotification } from "@/lib/notifications/onesignal";
import { resolveTz, wallClockPartsInTz } from "@/lib/dates/provider-tz";
import { createAutoBookingAtInstant, isAutoBookingEnabled } from "@/lib/waitlist/auto-booking";
import { waitlistWindowAllowsTime } from "@/lib/waitlist/waitlist-time-window";
import { nullableEqOr } from "@/lib/waitlist/waitlist-match-filter";

/**
 * Match waitlist entries when a booking is cancelled
 */
export async function matchWaitlistOnCancellation(supabase: any, cancelledBookingId: string) {
  const supabaseAdmin = getSupabaseAdmin();

  try {
    // Get cancelled booking details
    const { data: booking, error: bookingError } = await supabase
      .from("bookings")
      .select(`
        id,
        provider_id,
        scheduled_at,
        location_type,
        location_id,
        address_line1,
        address_city,
        address_state,
        address_postal_code,
        address_country,
        address_latitude,
        address_longitude,
        providers!inner(slug, timezone, business_name),
        booking_services(
          id,
          offering_id,
          staff_id,
          scheduled_start_at,
          scheduled_end_at
        )
      `)
      .eq("id", cancelledBookingId)
      .single();

    if (bookingError || !booking) {
      return;
    }

    const bookingServices = booking.booking_services as any[];
    if (bookingServices.length === 0) {
      return;
    }

    const firstService = bookingServices[0];
    const staffId = firstService.staff_id;
    const serviceId = firstService.offering_id;
    const scheduledDate = new Date(booking.scheduled_at);
    const providerRow = booking.providers as
      | { slug?: string; timezone?: string | null; business_name?: string | null }
      | { slug?: string; timezone?: string | null; business_name?: string | null }[]
      | null;
    const providerRecord = Array.isArray(providerRow) ? providerRow[0] : providerRow;
    const wall = wallClockPartsInTz(scheduledDate, resolveTz(providerRecord?.timezone));
    const dateStr = wall.scheduled_date;
    const timeStr = wall.scheduled_time;
    const providerSlug = providerRecord?.slug;
    const bookingActionQuery = providerSlug
      ? `/booking?slug=${encodeURIComponent(providerSlug)}${serviceId ? `&service=${encodeURIComponent(serviceId)}` : ""}&date=${encodeURIComponent(dateStr)}`
      : "/account-settings/bookings";

    // Find matching waitlist entries
    const { data: waitlistEntries, error: waitlistError } = await supabaseAdmin
      .from("waitlist_entries")
      .select(`
        *,
        customer:users(
          id,
          email,
          full_name
        )
      `)
      .eq("provider_id", booking.provider_id)
      .eq("status", "waiting")
      .or(nullableEqOr("staff_id", staffId))
      .or(nullableEqOr("service_id", serviceId))
      .or(nullableEqOr("preferred_date", dateStr))
      .order("priority", { ascending: false })
      .order("created_at", { ascending: true })
      .limit(10); // Notify top 10 matches

    if (waitlistError || !waitlistEntries || waitlistEntries.length === 0) {
      return;
    }

    let bookedEntryId: string | null = null;
    let bookedBookingId: string | null = null;
    if (Number.isFinite(scheduledDate.getTime()) && scheduledDate.getTime() > Date.now() && staffId && serviceId) {
      const autoBookingEnabled = await isAutoBookingEnabled(supabaseAdmin, booking.provider_id);
      if (autoBookingEnabled) {
        const candidates = waitlistEntries.filter((row) => {
          const customer = row.customer as { id?: string } | null;
          const email = typeof row.customer_email === "string" ? row.customer_email.trim() : "";
          const phone = typeof row.customer_phone === "string" ? row.customer_phone.trim() : "";
          if (!customer?.id && !row.customer_id && !email && !phone) return false;
          return waitlistWindowAllowsTime(row.preferred_time_start, row.preferred_time_end, timeStr);
        });
        for (const candidate of candidates) {
          const customer = candidate.customer as { id?: string; full_name?: string; email?: string } | null;
          const result = await createAutoBookingAtInstant(
            supabaseAdmin,
            {
              id: candidate.id,
              provider_id: booking.provider_id,
              service_id: candidate.service_id || serviceId,
              staff_id: candidate.staff_id || staffId,
              customer_id: candidate.customer_id || customer?.id,
              customer_name: candidate.customer_name || customer?.full_name,
              customer_email: candidate.customer_email || customer?.email,
              customer_phone: candidate.customer_phone,
            },
            scheduledDate,
            candidate.staff_id || staffId,
            candidate.service_id || serviceId,
            {
              location_type: booking.location_type,
              location_id: booking.location_id,
              address_line1: booking.address_line1,
              address_city: booking.address_city,
              address_state: booking.address_state,
              address_postal_code: booking.address_postal_code,
              address_country: booking.address_country,
              address_latitude: booking.address_latitude,
              address_longitude: booking.address_longitude,
            },
          );
          if (result.success && result.bookingId) {
            bookedEntryId = candidate.id;
            bookedBookingId = result.bookingId;
            break;
          }
        }
      }
    }

    if (bookedBookingId) {
      try {
        const { notifyProviderNewBooking } = await import("@/lib/notifications/notification-service");
        await notifyProviderNewBooking(bookedBookingId);
      } catch (providerNotifyError) {
        console.error("Waitlist auto-book provider notice failed:", providerNotifyError);
      }
    }

    // Notify matching waitlist entries
    const providerName = providerRecord?.business_name || "the salon";
    for (const entry of waitlistEntries) {
      const customer = entry.customer as any;
      const heldForThisClient = entry.id === bookedEntryId;
      if (!customer?.id) {
        const email = typeof entry.customer_email === "string" ? entry.customer_email : null;
        const phone = typeof entry.customer_phone === "string" ? entry.customer_phone : null;
        if (!email && !phone) continue;
        try {
          if (heldForThisClient && bookedBookingId) {
            const { queueGuestBookingConfirmation } = await import("@/lib/waitlist/notify-guest");
            const { data: heldBooking } = await supabaseAdmin
              .from("bookings")
              .select("booking_number, total_amount, currency")
              .eq("id", bookedBookingId)
              .maybeSingle();
            const heldRow = heldBooking as {
              booking_number?: string | null;
              total_amount?: number | null;
              currency?: string | null;
            } | null;
            await queueGuestBookingConfirmation({
              bookingId: bookedBookingId,
              email,
              phone,
              tenantId: null,
              variables: {
                provider_name: providerName,
                booking_date: dateStr,
                booking_time: timeStr,
                services: "your requested service",
                total_amount: `${heldRow?.currency || ""} ${heldRow?.total_amount ?? ""}`.trim(),
                booking_number: String(heldRow?.booking_number || ""),
                booking_id: bookedBookingId,
              },
            });
          } else if (!heldForThisClient) {
            const { queueWaitlistGuestNotice } = await import("@/lib/waitlist/notify-guest");
            await queueWaitlistGuestNotice({
              entryId: entry.id,
              email,
              phone,
              tenantId: null,
              variables: {
                provider_name: providerName,
                available_date: dateStr,
                available_time: timeStr,
                services: "your requested service",
                provider_id: booking.provider_id,
              },
            });
          }
        } catch (guestNoticeError) {
          console.error("Waitlist guest notice failed", { waitlist_entry_id: entry.id, guestNoticeError });
        }
        continue;
      }

      try {
        // Create notification
        const { insertNotification: insertWaitlistNotif } = await import("@/lib/notifications/insert-notification");
        await insertWaitlistNotif({
          user_id: customer.id,
          type: heldForThisClient ? "booking_confirmation" : "waitlist_available",
          title: heldForThisClient ? "Appointment held from the waitlist" : "Booking Slot Available!",
          message: heldForThisClient
            ? `We held ${dateStr} at ${timeStr} for you. It stays pending until payment is confirmed.`
            : `A booking slot has become available! Date: ${dateStr}, Time: ${timeStr}`,
          data: {
            waitlist_id: entry.id,
            booking_id: heldForThisClient && bookedBookingId ? bookedBookingId : cancelledBookingId,
            available_date: dateStr,
            available_time: timeStr,
          },
          action_url:
            heldForThisClient && bookedBookingId
              ? `/account-settings/bookings/${bookedBookingId}`
              : bookingActionQuery,
        });

        if (heldForThisClient && bookedBookingId) {
          const { notifyPaymentPending } = await import("@/lib/notifications/notification-service");
          await notifyPaymentPending(bookedBookingId, 0, "Online", ["push", "email"], { skipInApp: true });
        } else await sendTemplateNotification(
          "booking_waitlist_available",
          [customer.id],
          {
            provider_name: providerName,
            available_date: dateStr,
            available_time: timeStr,
            services: serviceId ? "Service" : "Services",
            provider_id: booking.provider_id,
          },
          ["push", "email"],
          // In-app bell row inserted manually above; skip template auto-insert.
          { appType: "customer", skipInApp: true }
        );
      } catch (notifError) {
        console.error(`Error notifying waitlist entry ${entry.id}:`, notifError);
      }
    }
  } catch (error) {
    console.error("Error matching waitlist on cancellation:", error);
  }
}

/**
 * Find waitlist entries for a provider (for provider UI to see matches)
 */
export async function findWaitlistMatches(
  supabase: any,
  providerId: string,
  options?: { date?: string; staffId?: string | null; maxMatches?: number }
): Promise<any[]> {
  let query = supabase
    .from("waitlist_entries")
    .select(`
      ${WAITLIST_COLUMNS_WITHOUT_CONTACT},
      customer:users(id, email, full_name)
    `)
    .eq("provider_id", providerId)
    .eq("status", "waiting")
    .order("priority", { ascending: false })
    .order("created_at", { ascending: true })
    .limit(options?.maxMatches ?? 10);

  if (options?.date) {
    query = query.or(`preferred_date.is.null,preferred_date.eq.${options.date}`);
  }
  if (options?.staffId) {
    query = query.or(`staff_id.is.null,staff_id.eq.${options.staffId}`);
  }

  const { data, error } = await query;
  if (error) throw error;
  return mergeWaitlistContact(data ?? [], true);
}

/**
 * Check and match waitlist entries for a specific date/staff/service
 */
export async function checkWaitlistForAvailability(
  providerId: string,
  staffId: string | null,
  serviceId: string | null,
  date: string,
  time: string
) {
  const supabaseAdmin = getSupabaseAdmin();

  try {
    const { data: providerRow } = await supabaseAdmin
      .from("providers")
      .select("slug")
      .eq("id", providerId)
      .maybeSingle();
    const providerSlug = providerRow?.slug as string | undefined;
    const bookingActionQuery = providerSlug
      ? `/booking?slug=${encodeURIComponent(providerSlug)}${serviceId ? `&service=${encodeURIComponent(serviceId)}` : ""}&date=${encodeURIComponent(date)}`
      : "/account-settings/bookings";

    // Find matching waitlist entries
    const { data: waitlistEntries } = await supabaseAdmin
      .from("waitlist_entries")
      .select(`
        *,
        customer:users(
          id,
          email,
          full_name
        )
      `)
      .eq("provider_id", providerId)
      .eq("status", "waiting")
      .or(nullableEqOr("preferred_date", date))
      .or(nullableEqOr("staff_id", staffId))
      .or(nullableEqOr("service_id", serviceId))
      .order("priority", { ascending: false })
      .order("created_at", { ascending: true })
      .limit(10);

    if (!waitlistEntries || waitlistEntries.length === 0) {
      return { matched: 0 };
    }

    // Notify entries
    let notified = 0;
    for (const entry of waitlistEntries) {
      const customer = entry.customer as any;
      if (!customer?.id) continue;

      try {
        const { insertNotification: insertSlotNotif } = await import("@/lib/notifications/insert-notification");
        await insertSlotNotif({
          user_id: customer.id,
          type: "waitlist_available",
          title: "Booking Slot Available!",
          message: `A booking slot has become available! Date: ${date}, Time: ${time}`,
          data: {
            waitlist_id: entry.id,
            available_date: date,
            available_time: time,
          },
          action_url: bookingActionQuery,
        });

        await sendTemplateNotification(
          "booking_waitlist_available",
          [customer.id],
          {
            provider_name: "Provider",
            available_date: date,
            available_time: time,
            services: serviceId ? "Service" : "Services",
            provider_id: providerId,
          },
          ["push", "email"],
          // In-app bell row inserted manually above; skip template auto-insert.
          { appType: "customer", skipInApp: true }
        );

        notified++;
      } catch (notifError) {
        console.error(`Error notifying waitlist entry ${entry.id}:`, notifError);
      }
    }

    return { matched: notified };
  } catch (error) {
    console.error("Error checking waitlist for availability:", error);
    throw error;
  }
}
