import type { AvailabilitySlot } from "@/types/api";

export type BookDraftStep =
  | "service"
  | "venue"
  | "staff"
  | "date"
  | "time"
  | "addons";

export type BookDraftAtHomeAddress = {
  line1: string;
  line2: string;
  city: string;
  country: string;
  postal_code: string;
  apartment_unit: string;
  building_name: string;
  floor_number: string;
  gate_code: string;
  buzzer_code: string;
  door_code: string;
  parking_instructions: string;
  location_landmarks: string;
  house_call_instructions: string;
};

export type BookDraftSelectedService = {
  offeringId: string;
  title: string;
  duration_minutes: number;
  buffer_minutes?: number;
  price: number;
  currency: string;
  supports_at_home?: boolean;
  supports_at_salon?: boolean;
};

export type BookDraftState = {
  slug: string;
  step: BookDraftStep;
  locationType: "at_salon" | "at_home";
  selectedLocationId: string | null;
  selectedServices: BookDraftSelectedService[];
  selectedVariantId: string | null;
  selectedStaffId: string | null;
  selectedDateIso: string | null;
  selectedSlot: AvailabilitySlot | null;
  selectedAddonIds: string[];
  atHomeAddress: BookDraftAtHomeAddress;
  atHomeCoords: { latitude: number; longitude: number } | null;
  atHomeShowArrivalDetails: boolean;
  packageIdForCheckout: string | null;
  activePackage: {
    id: string;
    name: string;
    price: number;
    currency: string;
    discount_percentage?: number | null;
  } | null;
  selectedPackageProducts: {
    id: string;
    name: string;
    price: number;
    quantity: number;
    currency: string;
  }[];
  excludeHoldIdForSlots: string | null;
};

const TTL_MS = 30 * 60_000;
let draft: { slug: string; savedAt: number; state: BookDraftState } | null = null;

export function saveBookDraft(state: BookDraftState): void {
  draft = { slug: state.slug, savedAt: Date.now(), state };
}

export function takeBookDraft(slug: string): BookDraftState | null {
  const d = draft;
  if (!d || d.slug !== slug) return null;
  draft = null;
  return Date.now() - d.savedAt <= TTL_MS ? d.state : null;
}

export function clearBookDraft(): void {
  draft = null;
}

export function isBookingReturnTo(returnTo: string | string[] | undefined): boolean {
  const raw = Array.isArray(returnTo) ? returnTo[0] : returnTo;
  if (!raw || typeof raw !== "string") return false;
  const pathOnly = raw.trim().split("?")[0] ?? "";
  let p = pathOnly;
  if (p.startsWith("/(app)")) {
    p = p.slice("/(app)".length) || "/";
  }
  if (!p.startsWith("/")) p = `/${p}`;
  p = p.replace(/\/+$/, "") || "/";
  if (p === "/book" || (p.startsWith("/book/") && !p.startsWith("/book-checkout"))) return true;
  if (p === "/book-checkout" || p.startsWith("/book-checkout/")) return true;
  if (p === "/book/continue" || p.startsWith("/book/continue/")) return true;
  return false;
}

/** Current in-app path — skip forced onboarding while guest completes a booking. */
export function isBookingAppPath(path: string): boolean {
  const raw = path.trim();
  if (!raw) return false;
  const pathOnly = raw.split("?")[0] ?? raw;
  let p = pathOnly;
  if (p.startsWith("/(app)")) {
    p = p.slice("/(app)".length) || "/";
  }
  if (!p.startsWith("/")) p = `/${p}`;
  p = p.replace(/\/+$/, "") || "/";
  if (p === "/book" || (p.startsWith("/book/") && !p.startsWith("/book-checkout"))) return true;
  if (p === "/book-checkout" || p.startsWith("/book-checkout/")) return true;
  if (p === "/book/continue" || p.startsWith("/book/continue/")) return true;
  return false;
}