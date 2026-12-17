import { NextRequest } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import {
  getProviderIdForUser,
  handleApiError,
  requireAuthInApi,
  successResponse,
  userHasProviderAccessAdmin,
} from "@/lib/supabase/api-helpers";
import { firstServiceTitle, reportableSalonOwner, safetyCandidateOutcome, type SafetyCandidateOutcome } from "@/lib/safety/report-user-payload";
import { isUuid } from "@/lib/safety/resolve-reported-user";

const LIMIT = 25;

type BookingCandidate = {
  booking_id: string;
  perspective: "as_customer" | "as_provider";
  title: string;
  scheduled_at: string | null;
  service_title: string | null;
  booking_number: string | null;
};

type ConversationCandidate = {
  conversation_id: string;
  booking_id: string | null;
  perspective: "as_customer" | "as_provider";
  title: string;
  last_message_at: string | null;
  preview: string | null;
};

/**
 * GET /api/me/safety/report-candidates
 * People this account can report, named the way they appear on a booking or in a chat.
 */
export async function GET(request: NextRequest) {
  try {
    const { user } = await requireAuthInApi(request);
    const admin = getSupabaseAdmin();
    const providerId = await getProviderIdForUser(user.id, undefined, { request });
    const presetBookingId = request.nextUrl.searchParams.get("bookingId")?.trim() ?? "";
    const presetConversationId = request.nextUrl.searchParams.get("conversationId")?.trim() ?? "";

    const customerBookingsQuery = admin
      .from("bookings")
      .select(
        "id, booking_number, scheduled_at, provider_id, provider:providers(id, business_name), booking_services(offering:offerings(title))",
      )
      .eq("customer_id", user.id)
      .order("scheduled_at", { ascending: false })
      .limit(LIMIT);

    const providerBookingsQuery = providerId
      ? admin
          .from("bookings")
          .select(
            "id, booking_number, scheduled_at, customer_id, booking_services(offering:offerings(title))",
          )
          .eq("provider_id", providerId)
          .neq("customer_id", user.id)
          .order("scheduled_at", { ascending: false })
          .limit(LIMIT)
      : null;

    const customerConversationsQuery = admin
      .from("conversations")
      .select("id, booking_id, provider_id, last_message_at, last_message_preview, provider:providers(id, business_name)")
      .eq("customer_id", user.id)
      .not("last_message_at", "is", null)
      .order("last_message_at", { ascending: false })
      .limit(LIMIT);

    const providerConversationsQuery = providerId
      ? admin
          .from("conversations")
          .select("id, booking_id, customer_id, last_message_at, last_message_preview")
          .eq("provider_id", providerId)
          .neq("customer_id", user.id)
          .not("last_message_at", "is", null)
          .order("last_message_at", { ascending: false })
          .limit(LIMIT)
      : null;

    const [customerBookings, providerBookings, customerConversations, providerConversations] =
      await Promise.all([
        customerBookingsQuery,
        providerBookingsQuery ?? Promise.resolve({ data: [], error: null }),
        customerConversationsQuery,
        providerConversationsQuery ?? Promise.resolve({ data: [], error: null }),
      ]);

    const firstError =
      customerBookings.error ||
      providerBookings.error ||
      customerConversations.error ||
      providerConversations.error;
    if (firstError) return handleApiError(firstError, "Failed to load people you can report");

    const customerIds = [
      ...new Set(
        ((providerBookings.data ?? []) as Array<{ customer_id?: string | null }>)
          .map((row) => row.customer_id)
          .concat(
            ((providerConversations.data ?? []) as Array<{ customer_id?: string | null }>).map(
              (row) => row.customer_id,
            ),
          )
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const providerIds = [
      ...new Set(
        ((customerBookings.data ?? []) as Array<{ provider_id?: string | null }>)
          .map((row) => row.provider_id)
          .concat(
            ((customerConversations.data ?? []) as Array<{ provider_id?: string | null }>).map(
              (row) => row.provider_id,
            ),
          )
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    const owners = new Map<string, string>();
    if (providerIds.length > 0) {
      const { data: ownerRows, error: ownerError } = await admin
        .from("providers")
        .select("id, user_id")
        .in("id", providerIds);
      if (ownerError) return handleApiError(ownerError, "Failed to load people you can report");
      for (const row of ownerRows ?? []) {
        const owner = row as { id: string; user_id?: string | null };
        if (owner.user_id) owners.set(owner.id, owner.user_id);
      }
    }

    const names = new Map<string, string>();
    if (customerIds.length > 0) {
      const { data: people, error: peopleError } = await admin.from("users").select("id, full_name").in("id", customerIds);
      if (peopleError) return handleApiError(peopleError, "Failed to load people you can report");
      for (const person of people ?? []) {
        const row = person as { id: string; full_name?: string | null };
        const name = row.full_name?.trim();
        if (name) names.set(row.id, name);
      }
    }

    const bookings: BookingCandidate[] = [];
    for (const raw of customerBookings.data ?? []) {
      const row = raw as {
        id: string;
        booking_number?: string | null;
        scheduled_at?: string | null;
        provider_id?: string | null;
        booking_services?: unknown;
        provider?: { id?: string; business_name?: string | null } | Array<{
          id?: string;
          business_name?: string | null;
        }>;
      };
      const provider = Array.isArray(row.provider) ? row.provider[0] : row.provider;
      const ownerId = reportableSalonOwner(row.provider_id ? owners.get(row.provider_id) : null, user.id);
      if (!ownerId) continue;
      bookings.push({
        booking_id: row.id,
        perspective: "as_customer",
        title: provider?.business_name?.trim() || "Salon",
        scheduled_at: row.scheduled_at ?? null,
        service_title: firstServiceTitle(row.booking_services),
        booking_number: row.booking_number ?? null,
      });
    }
    for (const raw of providerBookings.data ?? []) {
      const row = raw as {
        id: string;
        customer_id?: string | null;
        booking_number?: string | null;
        scheduled_at?: string | null;
        booking_services?: unknown;
      };
      if (!row.customer_id) continue;
      bookings.push({
        booking_id: row.id,
        perspective: "as_provider",
        title: names.get(row.customer_id) || "Client",
        scheduled_at: row.scheduled_at ?? null,
        service_title: firstServiceTitle(row.booking_services),
        booking_number: row.booking_number ?? null,
      });
    }

    const conversations: ConversationCandidate[] = [];
    for (const raw of customerConversations.data ?? []) {
      const row = raw as {
        id: string;
        booking_id?: string | null;
        last_message_at?: string | null;
        provider_id?: string | null;
        last_message_preview?: string | null;
        provider?: { id?: string; business_name?: string | null } | Array<{
          id?: string;
          business_name?: string | null;
        }>;
      };
      const provider = Array.isArray(row.provider) ? row.provider[0] : row.provider;
      const ownerId = reportableSalonOwner(row.provider_id ? owners.get(row.provider_id) : null, user.id);
      if (!ownerId) continue;
      conversations.push({
        conversation_id: row.id,
        booking_id: row.booking_id ?? null,
        perspective: "as_customer",
        title: provider?.business_name?.trim() || "Salon",
        last_message_at: row.last_message_at ?? null,
        preview: row.last_message_preview?.trim() || null,
      });
    }
    for (const raw of providerConversations.data ?? []) {
      const row = raw as {
        id: string;
        customer_id?: string | null;
        booking_id?: string | null;
        last_message_at?: string | null;
        last_message_preview?: string | null;
      };
      if (!row.customer_id) continue;
      conversations.push({
        conversation_id: row.id,
        booking_id: row.booking_id ?? null,
        perspective: "as_provider",
        title: names.get(row.customer_id) || "Client",
        last_message_at: row.last_message_at ?? null,
        preview: row.last_message_preview?.trim() || null,
      });
    }

    let bookingNotice: SafetyCandidateOutcome | null = null;
    if (isUuid(presetBookingId) && !bookings.some((row) => row.booking_id === presetBookingId)) {
      const { data: presetBooking, error: presetBookingError } = await admin
        .from("bookings")
        .select(
          "id, customer_id, provider_id, booking_number, scheduled_at, booking_services(offering:offerings(title)), provider:providers(id, business_name)",
        )
        .eq("id", presetBookingId)
        .maybeSingle();
      if (presetBookingError) return handleApiError(presetBookingError, "Failed to load people you can report");
      const row = presetBooking as {
        id: string;
        customer_id?: string | null;
        provider_id?: string | null;
        booking_number?: string | null;
        scheduled_at?: string | null;
        booking_services?: unknown;
        provider?: { business_name?: string | null } | Array<{ business_name?: string | null }>;
      } | null;
      if (!row?.id || !row.customer_id) {
        bookingNotice = "not_on_account";
      } else {
        const asCustomer = row.customer_id === user.id;
        const asProvider = Boolean(row.provider_id) && (await userHasProviderAccessAdmin(admin, user.id, row.provider_id as string));
        let ownerUserId: string | null = null;
        if (asCustomer && row.provider_id) {
          const { data: owner, error: ownerError } = await admin.from("providers").select("user_id").eq("id", row.provider_id).maybeSingle();
          if (ownerError) return handleApiError(ownerError, "Failed to load people you can report");
          ownerUserId = (owner as { user_id?: string | null } | null)?.user_id ?? null;
        }
        const outcome = safetyCandidateOutcome({
          isCustomer: asCustomer,
          isProviderSide: asProvider,
          ownerUserId,
          customerUserId: row.customer_id,
          reporterId: user.id,
        });
        bookingNotice = outcome === "ready" ? null : outcome;
        if (outcome === "ready") {
          const embedded = Array.isArray(row.provider) ? row.provider[0] : row.provider;
          let title = embedded?.business_name?.trim() || "Salon";
          let perspective: BookingCandidate["perspective"] = "as_customer";
          if (!asCustomer && asProvider) {
            perspective = "as_provider";
            const { data: client, error: clientError } = await admin.from("users").select("full_name").eq("id", row.customer_id).maybeSingle();
            if (clientError) return handleApiError(clientError, "Failed to load people you can report");
            title = (client as { full_name?: string | null } | null)?.full_name?.trim() || "Client";
          }
          bookings.unshift({
            booking_id: row.id,
            perspective,
            title,
            scheduled_at: row.scheduled_at ?? null,
            service_title: firstServiceTitle(row.booking_services),
            booking_number: row.booking_number ?? null,
          });
        }
      }
    }

    let conversationNotice: SafetyCandidateOutcome | null = null;
    if (isUuid(presetConversationId) && !conversations.some((row) => row.conversation_id === presetConversationId)) {
      const { data: presetConversation, error: presetConversationError } = await admin
        .from("conversations")
        .select("id, customer_id, provider_id, booking_id, last_message_at, last_message_preview, provider:providers(business_name)")
        .eq("id", presetConversationId)
        .maybeSingle();
      if (presetConversationError) return handleApiError(presetConversationError, "Failed to load people you can report");
      const row = presetConversation as {
        id: string;
        customer_id?: string | null;
        provider_id?: string | null;
        booking_id?: string | null;
        last_message_at?: string | null;
        last_message_preview?: string | null;
        provider?: { business_name?: string | null } | Array<{ business_name?: string | null }>;
      } | null;
      if (!row?.id || !row.customer_id || !row.provider_id) {
        conversationNotice = "not_on_account";
      } else {
        const asCustomer = row.customer_id === user.id;
        const asProvider = await userHasProviderAccessAdmin(admin, user.id, row.provider_id);
        let ownerUserId: string | null = null;
        if (asCustomer) {
          const { data: owner, error: ownerError } = await admin.from("providers").select("user_id").eq("id", row.provider_id).maybeSingle();
          if (ownerError) return handleApiError(ownerError, "Failed to load people you can report");
          ownerUserId = (owner as { user_id?: string | null } | null)?.user_id ?? null;
        }
        const outcome = safetyCandidateOutcome({
          isCustomer: asCustomer,
          isProviderSide: asProvider,
          ownerUserId,
          customerUserId: row.customer_id,
          reporterId: user.id,
        });
        conversationNotice = outcome === "ready" ? null : outcome;
        if (outcome === "ready") {
          const embedded = Array.isArray(row.provider) ? row.provider[0] : row.provider;
          let title = embedded?.business_name?.trim() || "Salon";
          let perspective: ConversationCandidate["perspective"] = "as_customer";
          if (!asCustomer && asProvider) {
            perspective = "as_provider";
            const { data: client, error: clientError } = await admin.from("users").select("full_name").eq("id", row.customer_id).maybeSingle();
            if (clientError) return handleApiError(clientError, "Failed to load people you can report");
            title = (client as { full_name?: string | null } | null)?.full_name?.trim() || "Client";
          }
          conversations.unshift({
            conversation_id: row.id,
            booking_id: row.booking_id ?? null,
            perspective,
            title,
            last_message_at: row.last_message_at ?? null,
            preview: row.last_message_preview?.trim() || null,
          });
        }
      }
    }

    return successResponse({
      bookings,
      conversations,
      booking_notice: bookingNotice,
      conversation_notice: conversationNotice,
    });
  } catch (error) {
    return handleApiError(error, "Failed to load people you can report");
  }
}
