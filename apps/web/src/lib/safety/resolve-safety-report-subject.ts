import type { SupabaseClient } from "@supabase/supabase-js";
import { firstServiceTitle, isSafetyReportReason, SAFETY_REPORT_SOURCES, type SafetyReportSource } from "@/lib/safety/report-user-payload";
import { isUuid, resolveReportedUserId } from "@/lib/safety/resolve-reported-user";

export type ResolvedSafetySubject = {
  reportedUserId: string | null;
  bookingId: string | null;
  conversationId: string | null;
  reasonCode: string | null;
  identitySource: SafetyReportSource | null;
  subjectName: string | null;
  subjectDetail: string | null;
  tenantId: string | null;
};

export type SafetySubjectFailure = {
  ok: false;
  status: number;
  message: string;
};

export type SafetySubjectResult = { ok: true; value: ResolvedSafetySubject } | SafetySubjectFailure;

type BookingRow = {
  id: string;
  customer_id: string;
  provider_id: string | null;
  tenant_id?: string | null;
  booking_number?: string | null;
  scheduled_at?: string | null;
  booking_services?: unknown;
};

type ConversationRow = {
  id: string;
  customer_id: string;
  provider_id: string;
  booking_id?: string | null;
  last_message_preview?: string | null;
};

function text(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, max);
}

function fail(status: number, message: string): SafetySubjectFailure {
  return { ok: false, status, message };
}

function detailFromBooking(row: BookingRow): string {
  const service = firstServiceTitle(row.booking_services);
  return [row.booking_number, row.scheduled_at, service].filter((part) => typeof part === "string" && part.trim()).join(" · ");
}

/**
 * Attach a safety report to a booking, a message, a typed name, or a legacy handle/id.
 * Booking and message reports resolve the other person on the server.
 */
export async function resolveSafetyReportSubject(
  supabase: SupabaseClient,
  input: {
    reporterId: string;
    body: Record<string, unknown>;
    hasProviderAccess: (providerId: string) => Promise<boolean>;
  },
): Promise<SafetySubjectResult> {
  const sourceRaw = text(input.body.identity_source, 40);
  const source = (SAFETY_REPORT_SOURCES as readonly string[]).includes(sourceRaw)
    ? (sourceRaw as SafetyReportSource)
    : null;

  if (!source) {
    const resolved = await resolveReportedUserId(supabase, {
      reported_user_id: typeof input.body.reported_user_id === "string" ? input.body.reported_user_id : undefined,
      reported_handle: typeof input.body.reported_handle === "string" ? input.body.reported_handle : undefined,
    });
    if (!resolved) {
      return fail(400, "Choose a booking, a message, or tell us their name.");
    }
    if (resolved === input.reporterId) {
      return fail(400, "You cannot report yourself");
    }
    return {
      ok: true,
      value: {
        reportedUserId: resolved,
        bookingId: isUuid(text(input.body.booking_id, 80)) ? text(input.body.booking_id, 80) : null,
        conversationId: null,
        reasonCode: null,
        identitySource: null,
        subjectName: null,
        subjectDetail: null,
        tenantId: null,
      },
    };
  }

  const reason = text(input.body.reason_code, 40);
  if (!isSafetyReportReason(reason)) {
    return fail(400, "Choose what happened.");
  }

  if (source === "name_only") {
    const subjectName = text(input.body.subject_name, 120);
    const subjectDetail = text(input.body.subject_detail, 300);
    if (subjectName.length < 2 || subjectDetail.length < 2) {
      return fail(400, "Add their name, and where or when you dealt with them.");
    }
    return {
      ok: true,
      value: {
        reportedUserId: null,
        bookingId: null,
        conversationId: null,
        reasonCode: reason,
        identitySource: "name_only",
        subjectName,
        subjectDetail,
        tenantId: null,
      },
    };
  }

  if (source === "booking") {
    const bookingId = text(input.body.booking_id, 80);
    if (!isUuid(bookingId)) return fail(400, "Choose a booking.");
    const { data, error } = await supabase
      .from("bookings")
      .select(
        "id, customer_id, provider_id, tenant_id, booking_number, scheduled_at, booking_services(offering:offerings(title))",
      )
      .eq("id", bookingId)
      .maybeSingle();
    if (error) return fail(500, "We couldn't look up that booking. Try again.");
    const booking = data as BookingRow | null;
    if (!booking?.id || !booking.customer_id) {
      return fail(404, "That booking is not on your account.");
    }
    const party = await otherParty(supabase, input, {
      customerId: booking.customer_id,
      providerId: booking.provider_id,
    });
    if ("status" in party) return party;
    return {
      ok: true,
      value: {
        reportedUserId: party.reportedUserId,
        bookingId: booking.id,
        conversationId: null,
        reasonCode: reason,
        identitySource: "booking",
        subjectName: party.subjectName,
        subjectDetail: detailFromBooking(booking) || null,
        tenantId: booking.tenant_id ?? party.tenantId,
      },
    };
  }

  const conversationId = text(input.body.conversation_id, 80);
  if (!isUuid(conversationId)) return fail(400, "Choose a message.");
  const { data: conversationData, error: conversationError } = await supabase
    .from("conversations")
    .select("id, customer_id, provider_id, booking_id, last_message_preview")
    .eq("id", conversationId)
    .maybeSingle();
  if (conversationError) return fail(500, "We couldn't look up that message. Try again.");
  const conversation = conversationData as ConversationRow | null;
  if (!conversation?.id || !conversation.customer_id || !conversation.provider_id) {
    return fail(404, "That message is not on your account.");
  }
  const party = await otherParty(supabase, input, {
    customerId: conversation.customer_id,
    providerId: conversation.provider_id,
  });
  if ("status" in party) return party;

  let bookingId: string | null = null;
  let tenantId = party.tenantId;
  if (conversation.booking_id && isUuid(conversation.booking_id)) {
    bookingId = conversation.booking_id;
    const { data: bookingTenant } = await supabase
      .from("bookings")
      .select("tenant_id")
      .eq("id", bookingId)
      .maybeSingle();
    const fromBooking = (bookingTenant as { tenant_id?: string | null } | null)?.tenant_id ?? null;
    if (fromBooking) tenantId = fromBooking;
  }

  const preview = conversation.last_message_preview?.trim().slice(0, 160) || null;
  return {
    ok: true,
    value: {
      reportedUserId: party.reportedUserId,
      bookingId,
      conversationId: conversation.id,
      reasonCode: reason,
      identitySource: "conversation",
      subjectName: party.subjectName,
      subjectDetail: preview,
      tenantId,
    },
  };
}

type OtherPartyResolved = {
  reportedUserId: string;
  subjectName: string;
  tenantId: string | null;
};

async function otherParty(
  supabase: SupabaseClient,
  input: {
    reporterId: string;
    hasProviderAccess: (providerId: string) => Promise<boolean>;
  },
  row: { customerId: string; providerId: string | null },
): Promise<OtherPartyResolved | SafetySubjectFailure> {
  const isCustomer = row.customerId === input.reporterId;
  const isProviderSide = row.providerId ? await input.hasProviderAccess(row.providerId) : false;
  if (!isCustomer && !isProviderSide) {
    return fail(403, "That booking or message is not on your account.");
  }

  let provider: { user_id?: string | null; business_name?: string | null; tenant_id?: string | null } | null = null;
  if (row.providerId) {
    const { data, error } = await supabase
      .from("providers")
      .select("user_id, business_name, tenant_id")
      .eq("id", row.providerId)
      .maybeSingle();
    if (error) return fail(500, "We couldn't look up that salon. Try again.");
    provider = data as { user_id?: string | null; business_name?: string | null; tenant_id?: string | null } | null;
  }

  if (isCustomer && provider?.user_id && provider.user_id !== input.reporterId) {
    return {
      reportedUserId: provider.user_id,
      subjectName: provider.business_name?.trim() || "Salon",
      tenantId: provider.tenant_id ?? null,
    };
  }
  if (!isCustomer && isProviderSide && row.customerId !== input.reporterId) {
    const { data: customer } = await supabase
      .from("users")
      .select("full_name")
      .eq("id", row.customerId)
      .maybeSingle();
    const name = (customer as { full_name?: string | null } | null)?.full_name?.trim();
    return {
      reportedUserId: row.customerId,
      subjectName: name || "Client",
      tenantId: provider?.tenant_id ?? null,
    };
  }
  if (isCustomer && !provider?.user_id) {
    return fail(400, "This salon has no account to report. Tell us their name instead.");
  }
  return fail(400, "You cannot report yourself");
}
