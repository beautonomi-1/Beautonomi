/**
 * Maps in-app notification payloads (link / action_url + metadata) to provider portal routes.
 * Fixes customer-only paths, legacy URLs, and enriches ecommerce links with order id from payload.
 */

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isProviderNotificationUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value.trim());
}

export type ProviderNotificationLinkInput = {
  type?: string | null;
  link?: string | null;
  metadata?: Record<string, unknown> | null;
  data?: Record<string, unknown> | null;
};

function parsePathAndSearch(raw: string): { pathname: string; searchParams: URLSearchParams } | null {
  const t = raw.trim();
  if (!t) return null;
  try {
    const base =
      typeof window !== "undefined" && window.location?.origin
        ? window.location.origin
        : "http://localhost";
    const u = /^https?:\/\//i.test(t) ? new URL(t) : new URL(t.startsWith("/") ? t : `/${t}`, base);
    return { pathname: u.pathname, searchParams: u.searchParams };
  } catch {
    return null;
  }
}

function pathWithQuery(pathname: string, sp: URLSearchParams): string {
  const qs = sp.toString();
  return qs ? `${pathname}?${qs}` : pathname;
}

function bookingIdFromPath(pathname: string): string | null {
  const match = pathname.match(/\/bookings\/([0-9a-f-]{36})\/?$/i);
  return match && isProviderNotificationUuid(match[1]) ? match[1] : null;
}

/** Keep only the query keys the provider booking page actually reads. */
function providerBookingPath(id: string, searchParams: URLSearchParams): string {
  const q = new URLSearchParams();
  for (const key of ["action", "collectPaycloud", "collectYoco", "charge_id"] as const) {
    const value = searchParams.get(key);
    if (value) q.set(key, value);
  }
  return pathWithQuery(`/provider/bookings/${id}`, q);
}

/**
 * Returns a path suitable for `router.push` in the provider web portal, or undefined if unknown.
 */
export function deriveProviderPortalNotificationUrl(
  n: ProviderNotificationLinkInput,
): string | undefined {
  const d = { ...(n.data ?? {}), ...(n.metadata ?? {}) };
  const nType = (n.type ?? "").toLowerCase();
  const templateKey =
    typeof d.template_key === "string" ? String(d.template_key).toLowerCase() : "";

  if (
    nType === "identity_verification_approved" ||
    nType === "identity_verification_rejected" ||
    nType === "account_verification" ||
    templateKey === "identity_verification_approved" ||
    templateKey === "identity_verification_rejected"
  ) {
    return "/provider/settings/verification";
  }

  // Support ticket — check metadata first (most reliable)
  const rawTicketId = (d as { ticket_id?: unknown }).ticket_id;
  const ticketId =
    typeof rawTicketId === "string" && rawTicketId.trim() && isProviderNotificationUuid(rawTicketId)
      ? rawTicketId.trim()
      : null;
  if (ticketId) {
    return `/help/my-tickets/${ticketId}`;
  }

  const productOrderId =
    (isProviderNotificationUuid(d.product_order_id) && String(d.product_order_id).trim()) ||
    (isProviderNotificationUuid((d as { order_id?: unknown }).order_id) &&
      String((d as { order_id: string }).order_id).trim()) ||
    null;
  const rawReturnId = (d as { return_request_id?: unknown }).return_request_id;
  const returnRequestId = isProviderNotificationUuid(rawReturnId)
    ? String(rawReturnId).trim()
    : null;

  const linkRaw = typeof n.link === "string" ? n.link.trim() : "";
  if (linkRaw) {
    const p = parsePathAndSearch(linkRaw);
    if (p) {
      const { pathname, searchParams } = p;

      // Support ticket paths — /support/tickets/:id or /help/my-tickets/:id
      if (pathname.startsWith("/support/tickets/") || pathname.startsWith("/help/my-tickets/")) {
        const seg = pathname
          .replace(/^\/(support\/tickets|help\/my-tickets)\/?/, "")
          .split("/")
          .filter(Boolean)[0];
        if (seg && seg !== "{{ticket_id}}" && isProviderNotificationUuid(seg)) {
          return `/help/my-tickets/${seg}`;
        }
        return "/help/my-tickets";
      }

      // Customer app paths → provider portal
      if (pathname === "/product-orders" || pathname.startsWith("/product-orders/")) {
        const seg = pathname
          .replace(/^\/product-orders\/?/, "")
          .split("/")
          .filter(Boolean)[0];
        const id = isProviderNotificationUuid(seg) ? seg : productOrderId;
        return id
          ? `/provider/ecommerce/orders?order=${encodeURIComponent(id)}`
          : "/provider/ecommerce/orders";
      }

      const legacyOrders = pathname.match(/^\/provider\/orders\/([0-9a-f-]{36})$/i);
      if (legacyOrders) {
        return `/provider/ecommerce/orders?order=${encodeURIComponent(legacyOrders[1])}`;
      }

      if (pathname === "/provider/ecommerce/returns") {
        return returnRequestId
          ? `/provider/ecommerce/returns?return=${encodeURIComponent(returnRequestId)}`
          : "/provider/ecommerce/returns";
      }

      if (pathname === "/provider/ecommerce/orders") {
        const q = new URLSearchParams(searchParams);
        if (productOrderId && !q.get("order")) q.set("order", productOrderId);
        return pathWithQuery(pathname, q);
      }

      const bookingM = pathname.match(/^\/account-settings\/bookings\/([0-9a-f-]{36})$/i);
      if (bookingM) {
        return providerBookingPath(bookingM[1], searchParams);
      }

      if (
        pathname === "/settings/subscription" ||
        pathname === "/provider/settings/subscription" ||
        pathname.endsWith("/more/subscription")
      ) {
        return "/provider/subscription";
      }

      if (pathname === "/booking-detail") {
        const id = searchParams.get("id");
        if (isProviderNotificationUuid(id)) return providerBookingPath(id, searchParams);
      }

      if (pathname === "/group-booking-detail") {
        const id = searchParams.get("id");
        if (isProviderNotificationUuid(id)) {
          return `/provider/group-bookings?open_group_id=${encodeURIComponent(id.trim())}`;
        }
        return "/provider/group-bookings";
      }

      const groupDeep = pathname.match(/^\/provider\/group-bookings\/([0-9a-f-]{36})\/?$/i);
      if (groupDeep && isProviderNotificationUuid(groupDeep[1])) {
        return `/provider/group-bookings?open_group_id=${encodeURIComponent(groupDeep[1])}`;
      }

      const clientDeep = pathname.match(/^\/provider\/clients\/([0-9a-f-]{36})\/?$/i);
      if (clientDeep && isProviderNotificationUuid(clientDeep[1])) {
        return `/provider/clients?client=${encodeURIComponent(clientDeep[1])}`;
      }

      if (pathname === "/provider/products" || pathname.startsWith("/provider/products/")) {
        return pathWithQuery("/provider/catalogue/products", searchParams);
      }

      const foreignBookingId = bookingIdFromPath(pathname);
      if (
        foreignBookingId &&
        !pathname.startsWith("/provider/bookings/") &&
        (pathname.includes("(app)") || pathname === `/bookings/${foreignBookingId}` || pathname.startsWith("/bookings/"))
      ) {
        return providerBookingPath(foreignBookingId, searchParams);
      }

      if (pathname === "/account-settings/messages" || pathname.startsWith("/account-settings/messages")) {
        const conv = searchParams.get("conversation");
        if (conv && isProviderNotificationUuid(conv)) {
          return `/provider/messaging?conversationId=${encodeURIComponent(conv)}`;
        }
        return "/provider/messaging";
      }

      if (pathname.startsWith("/provider/")) {
        if (pathname === "/provider/bookings") {
          const q = new URLSearchParams(searchParams);
          if (q.get("filter") === "close_out" && !q.get("status")) {
            q.set("status", "close_out");
            q.delete("filter");
          }
          return pathWithQuery(pathname, q);
        }
        return pathWithQuery(pathname, searchParams);
      }

      if (pathname.startsWith("/booking")) {
        return pathWithQuery(pathname, searchParams);
      }
    }
  }

  if (isProviderNotificationUuid(d.booking_id)) {
    const chargeId = d.charge_id ?? d.additional_charge_id;
    const q = new URLSearchParams();
    if (isProviderNotificationUuid(chargeId)) q.set("charge_id", chargeId.trim());
    return providerBookingPath(String(d.booking_id).trim(), q);
  }
  if (isProviderNotificationUuid(d.group_booking_id)) {
    return `/provider/group-bookings?open_group_id=${encodeURIComponent(String(d.group_booking_id).trim())}`;
  }
  if (isProviderNotificationUuid(d.conversation_id)) {
    return `/provider/messaging?conversationId=${encodeURIComponent(String(d.conversation_id).trim())}`;
  }
  if (isProviderNotificationUuid(d.appointment_id)) {
    return `/provider/calendar`;
  }
  if (isProviderNotificationUuid(d.client_id)) {
    return `/provider/clients?client=${encodeURIComponent(String(d.client_id).trim())}`;
  }
  if (productOrderId) {
    return `/provider/ecommerce/orders?order=${encodeURIComponent(productOrderId)}`;
  }
  if (isProviderNotificationUuid(d.staff_id)) {
    return `/provider/team/members`;
  }

  return undefined;
}

