/**
 * Maps stored notification `link` / `action_url` + `data` to real customer web routes.
 * Templates historically used paths that do not exist (e.g. `/support/tickets/...`).
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Notification types that ask the customer to pay an additional charge. */
const CHARGE_REQUEST_TYPES = new Set(["additional_charge_requested", "additional_payment_requested"]);

function isUuid(s: string): boolean {
  return UUID_RE.test(s.trim());
}

function bookingQueryFromRaw(raw?: string | null): string {
  const value = (raw ?? "").trim();
  if (!value) return "";
  try {
    const url =
      value.startsWith("http://") || value.startsWith("https://")
        ? new URL(value)
        : new URL(value, "https://placeholder.local");
    const params = new URLSearchParams();
    const focus = url.searchParams.get("focus");
    const chargeId = url.searchParams.get("charge_id");
    if (focus) params.set("focus", focus);
    if (chargeId) params.set("charge_id", chargeId);
    return params.toString();
  } catch {
    return "";
  }
}

function customerBookingHref(bookingId: string, rawLink?: string | null): string {
  const query = bookingQueryFromRaw(rawLink);
  return query
    ? `/account-settings/bookings/${bookingId}?${query}`
    : `/account-settings/bookings/${bookingId}`;
}

/**
 * Charge requests open the pay-additional screen; base payment links keep `/bookings/{id}/pay`.
 * Returns undefined for every other booking notification.
 */
function customerPaymentHref(
  bookingId: string,
  nType: string,
  templateKey: string,
  chargeId: string | null,
  rawLink: string,
): string | undefined {
  const isChargeRequest =
    CHARGE_REQUEST_TYPES.has(nType) ||
    templateKey === "additional_charge_requested" ||
    ((nType === "payment_received" || nType === "payment_link_sent") && Boolean(chargeId));
  if (isChargeRequest) {
    if (chargeId && isUuid(chargeId)) {
      return `/account-settings/bookings/${bookingId}/pay-additional/${chargeId}`;
    }
    return `/account-settings/bookings/${bookingId}?focus=additional_charge`;
  }
  if (nType === "payment_link_sent") {
    const payAdditional = rawLink.match(/\/pay-additional\/([0-9a-f-]{36})/i);
    if (payAdditional && isUuid(payAdditional[1])) {
      return `/account-settings/bookings/${bookingId}/pay-additional/${payAdditional[1]}`;
    }
    if (rawLink.includes(`/bookings/${bookingId}/pay`) && !rawLink.includes("/account-settings/")) {
      return `/bookings/${bookingId}/pay`;
    }
  }
  return undefined;
}

export function deriveCustomerNotificationHref(notification: {
  type?: string | null;
  link?: string | null;
  action_url?: string | null;
  data?: Record<string, unknown> | null;
  metadata?: Record<string, unknown> | null;
}): string | undefined {
  const data = { ...(notification.data ?? {}), ...(notification.metadata ?? {}) };
  const nType = (notification.type ?? "").toLowerCase();
  const templateKey =
    typeof data.template_key === "string" ? data.template_key.toLowerCase() : "";

  if (
    nType === "identity_verification_approved" ||
    nType === "identity_verification_rejected" ||
    nType === "account_verification" ||
    templateKey === "identity_verification_approved" ||
    templateKey === "identity_verification_rejected"
  ) {
    return "/account-settings/identity-verification";
  }
  const bookingId =
    typeof data.booking_id === "string" && data.booking_id.trim()
      ? data.booking_id.trim()
      : typeof data.bookingId === "string" && data.bookingId.trim()
        ? data.bookingId.trim()
        : null;
  const chargeId =
    typeof data.charge_id === "string" && data.charge_id.trim()
      ? data.charge_id.trim()
      : typeof data.additional_charge_id === "string" && data.additional_charge_id.trim()
        ? data.additional_charge_id.trim()
        : null;
  const conversationId =
    typeof data.conversation_id === "string" && data.conversation_id.trim()
      ? data.conversation_id.trim()
      : typeof data.conversationId === "string" && data.conversationId.trim()
        ? data.conversationId.trim()
        : null;
  const ticketId =
    typeof data.ticket_id === "string" && data.ticket_id.trim()
      ? data.ticket_id.trim()
      : null;
  const rawLink = (notification.link ?? notification.action_url ?? "").trim();
  // Prefer explicit structured IDs over template/action URLs. Older templates
  // sometimes stored provider/admin web paths or `/bookings/:id`, which can
  // send customers to the error boundary even though the notification has the
  // correct customer booking id in metadata.
  if (bookingId && isUuid(bookingId)) {
    return (
      customerPaymentHref(bookingId, nType, templateKey, chargeId, rawLink) ??
      customerBookingHref(bookingId, rawLink)
    );
  }
  if (conversationId && isUuid(conversationId)) {
    return `/account-settings/messages?conversation=${encodeURIComponent(conversationId)}`;
  }
  if (ticketId && isUuid(ticketId)) {
    return `/help/my-tickets/${ticketId}`;
  }

  let raw = rawLink;
  if (!raw) return undefined;

  if (raw.startsWith("http://") || raw.startsWith("https://")) {
    try {
      const parsed = new URL(raw);
      raw = `${parsed.pathname}${parsed.search}`;
    } catch {
      return undefined;
    }
  }

  if (raw.startsWith("/support/tickets/") || raw === "/support/tickets/{{ticket_id}}") {
    const seg = raw.replace(/^\/support\/tickets\/?/, "").split("/").filter(Boolean)[0];
    if (seg && seg !== "{{ticket_id}}" && isUuid(seg)) {
      return `/help/my-tickets/${seg}`;
    }
    return "/help/my-tickets";
  }

  if (raw.startsWith("/messages/")) {
    const seg = raw.replace(/^\/messages\/?/, "").split("/").filter(Boolean)[0];
    if (seg && seg !== "{{conversation_id}}" && isUuid(seg)) {
      return `/account-settings/messages?conversation=${encodeURIComponent(seg)}`;
    }
    return "/account-settings/messages";
  }

  if (raw.startsWith("/bookings/") || raw.startsWith("/account-settings/bookings/")) {
    const pathOnly = raw.split("?")[0] ?? raw;
    const payAdditional = pathOnly.match(
      /^\/account-settings\/bookings\/([0-9a-f-]{36})\/pay-additional\/([0-9a-f-]{36})\/?$/i,
    );
    if (payAdditional && isUuid(payAdditional[1]) && isUuid(payAdditional[2])) {
      return `/account-settings/bookings/${payAdditional[1]}/pay-additional/${payAdditional[2]}`;
    }
    const seg = pathOnly
      .replace(/^\/account-settings\/bookings\/?/, "")
      .replace(/^\/bookings\/?/, "")
      .split("/")
      .filter(Boolean)[0];
    if (seg && isUuid(seg)) return customerBookingHref(seg, raw);
    return "/account-settings/bookings";
  }

  return raw;
}
