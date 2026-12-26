import type { Href } from "expo-router";

/** Safe post-auth navigation (blocks open redirects). Parses deep-link-style paths with query strings. */
export function resolvePostLoginHref(returnTo: string | string[] | undefined): Href {
  const raw = Array.isArray(returnTo) ? returnTo[0] : returnTo;
  if (!raw || typeof raw !== "string") return "/(app)/(tabs)/home";
  const t = raw.trim();
  if (!t.startsWith("/(app)/") && !t.startsWith("/(auth)/")) return "/(app)/(tabs)/home";
  if (t.startsWith("/(app)/book") && !t.startsWith("/(app)/book-checkout") && !t.startsWith("/(app)/book/continue")) {
    const q = t.includes("?") ? t.split("?")[1] : "";
    if (q) {
      const sp = new URLSearchParams(q);
      const params: Record<string, string> = {};
      sp.forEach((value, key) => {
        params[key] = value;
      });
      if (Object.keys(params).length > 0) {
        return { pathname: "/(app)/book", params };
      }
    }
    if (t === "/(app)/book") {
      return "/(app)/book" as Href;
    }
  }
  if (t.startsWith("/(app)/book/continue")) {
    const q = t.includes("?") ? t.split("?")[1] : "";
    const sp = new URLSearchParams(q);
    const hid = sp.get("hold_id");
    if (hid) {
      const p: Record<string, string> = { hold_id: hid };
      const rid = sp.get("reschedule_booking_id");
      if (rid) p.reschedule_booking_id = rid;
      return { pathname: "/(app)/book/continue", params: p };
    }
    return "/(app)/(tabs)/home";
  }
  if (t.startsWith("/(app)/book-checkout")) {
    const q = t.includes("?") ? t.split("?")[1] : "";
    const sp = new URLSearchParams(q);
    const hid = sp.get("hold_id");
    if (hid) {
      const p: Record<string, string> = { hold_id: hid };
      const rid = sp.get("reschedule_booking_id");
      if (rid) p.reschedule_booking_id = rid;
      return { pathname: "/(app)/book-checkout", params: p };
    }
    return "/(app)/(tabs)/home";
  }
  if (t.startsWith("/(app)/(tabs)/shop/product-checkout") || t.startsWith("/(app)/product-checkout")) {
    const q = t.includes("?") ? t.split("?")[1] : "";
    const pid = new URLSearchParams(q).get("provider_id");
    if (pid) return { pathname: "/(app)/(tabs)/shop/product-checkout", params: { provider_id: pid } };
  }
  if (t.startsWith("/(app)/product-detail")) {
    const q = t.includes("?") ? t.split("?")[1] : "";
    const id = new URLSearchParams(q).get("id");
    if (id) return { pathname: "/(app)/product-detail", params: { id } };
  }
  if (t.startsWith("/(app)/gift-card-purchase")) {
    return "/(app)/gift-card-purchase" as Href;
  }
  if (t.startsWith("/(app)/account-settings/wallet")) {
    return "/(app)/account-settings/wallet" as Href;
  }
  if (t.startsWith("/(app)/booking-detail")) {
    const q = t.includes("?") ? t.split("?")[1] : "";
    const id = new URLSearchParams(q).get("id");
    if (id) return { pathname: "/(app)/booking-detail", params: { id } };
  }
  if (t.startsWith("/(app)/custom-offer-checkout")) {
    const q = t.includes("?") ? t.split("?")[1] : "";
    const sp = new URLSearchParams(q);
    const offerId = sp.get("offer_id") ?? sp.get("id");
    if (offerId) {
      return { pathname: "/(app)/custom-offer-checkout", params: { offer_id: offerId } };
    }
  }
  if (t.startsWith("/(app)/explore-post")) {
    const q = t.includes("?") ? t.split("?")[1] : "";
    const id = new URLSearchParams(q).get("id");
    if (id) return { pathname: "/(app)/explore-post", params: { id } };
  }
  if (/^\/\(app\)\/explore\/[0-9a-f-]{36}$/i.test(t)) {
    const id = t.split("/").pop();
    if (id) return { pathname: "/(app)/explore-post", params: { id } };
  }
  return t as Href;
}
