import { NextRequest } from "next/server";
import { getSupabaseServer } from "@/lib/supabase/server";
import { getProviderIdForUser, successResponse, notFoundResponse, handleApiError } from "@/lib/supabase/api-helpers";
import { requirePermission } from "@/lib/auth/requirePermission";
import { hasPermission } from "@/lib/auth/permissions";
import { redactBookingCustomerContact } from "@/lib/provider/redact-booking-customer-contact";
import {
  mergeWaitlistContact,
  WAITLIST_COLUMNS_WITHOUT_CONTACT,
} from "@/lib/waitlist/waitlist-columns";
import { queueWaitlistGuestNotice } from "@/lib/waitlist/notify-guest";

function calendarDayLabel(value: string | null | undefined): string {
  if (!value) return "soon";
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!match) return value;
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).toLocaleDateString();
}

/**
 * POST /api/provider/waitlist/[id]/notify
 * 
 * Send notification to waitlist entry client
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const permissionCheck = await requirePermission("edit_appointments", request);
    if (!permissionCheck.authorized) return permissionCheck.response!;
    const { user } = permissionCheck;
    const canViewClients =
      user.role === "superadmin" ||
      (await hasPermission(user.id, "view_clients", undefined, request));

    const supabase = await getSupabaseServer(request);
    const { id } = await params;

    const providerId = await getProviderIdForUser(user.id, supabase);
    if (!providerId) {
      return notFoundResponse("Provider not found");
    }

    // Verify entry belongs to provider and get full details
    const { data: entry, error: fetchError } = await supabase
      .from("waitlist_entries")
      .select(`
        id,
        customer_id,
        customer_name,
        service_id,
        preferred_date,
        preferred_time_start,
        status,
        providers!inner(
          id,
          business_name,
          tenant_id
        ),
        offerings:service_id(
          id,
          title
        )
      `)
      .eq("id", id)
      .eq("provider_id", providerId)
      .single();

    if (fetchError || !entry) {
      return notFoundResponse("Waitlist entry not found");
    }

    if (entry.status === "booked" || entry.status === "cancelled") {
      return handleApiError(
        new Error("Waitlist entry is not waiting"),
        "This waitlist entry cannot be notified",
        "INVALID_STATUS",
        400,
      );
    }

    const [forSend] = await mergeWaitlistContact([entry], true);
    const contact = forSend ?? {
      ...entry,
      customer_email: null as string | null,
      customer_phone: null as string | null,
    };

    const serviceName = (entry.offerings as { title?: string } | null)?.title || "your requested service";
    const providerRow = entry.providers as { business_name?: string; tenant_id?: string | null } | null;
    const providerName = providerRow?.business_name || "the salon";
    const preferredDate = calendarDayLabel(entry.preferred_date);
    const preferredTime = entry.preferred_time_start || "";
    const variables = {
      provider_name: providerName,
      available_date: preferredDate,
      available_time: preferredTime,
      services: serviceName,
      provider_id: providerId,
      waitlist_entry_id: entry.id,
    };

    let delivered = false;
    try {
      if (entry.customer_id) {
        const { sendTemplateNotification } = await import("@/lib/notifications/onesignal");
        const channels: ("push" | "email" | "sms")[] = ["push"];
        if (contact.customer_email) channels.push("email");
        if (contact.customer_phone) channels.push("sms");
        const notificationResult = await sendTemplateNotification(
          "booking_waitlist_available",
          [entry.customer_id],
          variables,
          channels,
          { appType: "customer", tenantId: providerRow?.tenant_id ?? null },
        );
        delivered = notificationResult.success === true;
        if (!delivered) {
          console.warn("Failed to send waitlist notification:", notificationResult.error);
        }
      } else if (contact.customer_email || contact.customer_phone) {
        delivered = await queueWaitlistGuestNotice({
          entryId: entry.id,
          email: contact.customer_email,
          phone: contact.customer_phone,
          variables,
          tenantId: providerRow?.tenant_id ?? null,
        });
        if (!delivered) {
          console.warn("Waitlist guest has no customer account; notification was not sent", {
            waitlist_entry_id: entry.id,
          });
        }
      } else {
        console.warn("Waitlist guest has no customer account; notification was not sent", {
          waitlist_entry_id: entry.id,
        });
      }
    } catch (notificationError) {
      console.error("Error sending waitlist notification:", notificationError);
    }

    if (!delivered) {
      return handleApiError(
        new Error("Waitlist notice was not sent"),
        "This client could not be notified",
        "NOTIFY_FAILED",
        502,
      );
    }

    const { data: updatedEntry, error: updateError } = await supabase
      .from("waitlist_entries")
      .update({ status: "contacted" })
      .eq("id", id)
      .select(WAITLIST_COLUMNS_WITHOUT_CONTACT)
      .single();

    if (updateError || !updatedEntry) {
      throw updateError || new Error("Failed to update waitlist entry");
    }

    const [visibleUpdated] = await mergeWaitlistContact(
      updatedEntry ? [updatedEntry as unknown as { id: string }] : [],
      canViewClients,
    );
    return successResponse({
      success: true,
      message: "Notification sent successfully",
      entry: redactBookingCustomerContact(visibleUpdated ?? updatedEntry, canViewClients),
    });
  } catch (error) {
    return handleApiError(error, "Failed to notify waitlist entry");
  }
}
