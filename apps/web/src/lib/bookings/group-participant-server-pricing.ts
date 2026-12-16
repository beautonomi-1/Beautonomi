import { addMoney } from "@beautonomi/utils";
/**
 * Server-side pricing for group-booking participants (F4-04).
 *
 * Clients send `participants[].price` (service + add-ons) and `travel_fee`.
 * Those values are never trusted: each participant price is re-derived from the
 * provider's `offerings` catalogue (service / variant price + add-on prices) and
 * the at-home travel fee is recomputed from the provider's travel settings.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { calculateTravelFeeForHold } from "@/lib/travel/calculateTravelFeeForHold";

type ParticipantLike = Record<string, unknown>;

function pickString(...vals: unknown[]): string | null {
  for (const v of vals) {
    if (typeof v === "string" && v.trim().length > 0) return v.trim();
  }
  return null;
}

function addonIdOf(row: unknown): string | null {
  if (!row || typeof row !== "object") return null;
  const r = row as Record<string, unknown>;
  return pickString(r.addon_id, r.addonId, r.id);
}

export type ResolvedParticipantPricing =
  | { ok: true; participants: ParticipantLike[]; participantTotal: number }
  | { ok: false; message: string; code: string };

export async function resolveGroupParticipantServerPrices(params: {
  supabaseAdmin: SupabaseClient;
  providerId: string;
  participants: ParticipantLike[];
  fallbackServiceId?: string | null;
}): Promise<ResolvedParticipantPricing> {
  const { supabaseAdmin, providerId, participants, fallbackServiceId } = params;
  if (participants.length === 0) return { ok: true, participants: [], participantTotal: 0 };

  const offeringIds = new Set<string>();
  for (const p of participants) {
    const sid = pickString(p.service_id, p.serviceId, fallbackServiceId);
    if (sid) offeringIds.add(sid);
    const addons = Array.isArray(p.addons) ? p.addons : [];
    for (const a of addons) {
      const aid = addonIdOf(a);
      if (aid) offeringIds.add(aid);
    }
  }

  const priceById = new Map<string, number>();
  if (offeringIds.size > 0) {
    const { data, error } = await supabaseAdmin
      .from("offerings")
      .select("id, price, provider_id")
      .in("id", [...offeringIds])
      .eq("provider_id", providerId);
    if (error) {
      return {
        ok: false,
        message: "Could not resolve service prices for this group. Please try again.",
        code: "PRICE_RESOLUTION_FAILED",
      };
    }
    for (const row of (data ?? []) as Array<{ id: string; price: unknown }>) {
      priceById.set(row.id, Math.max(0, Number(row.price) || 0));
    }
  }

  const priced: ParticipantLike[] = [];
  let participantTotal = 0;
  for (let idx = 0; idx < participants.length; idx++) {
    const p = participants[idx];
    const sid = pickString(p.service_id, p.serviceId, fallbackServiceId);
    if (!sid) {
      // No service → no child booking is created for this row; price is 0.
      priced.push({ ...p, price: 0 });
      continue;
    }
    if (!priceById.has(sid)) {
      return {
        ok: false,
        message: `Service for participant ${pickString(p.name, p.participant_name) ?? idx + 1} was not found in your catalogue.`,
        code: "INVALID_SERVICE",
      };
    }
    let price = priceById.get(sid) ?? 0;
    const rawAddons = Array.isArray(p.addons) ? p.addons : [];
    const pricedAddons: unknown[] = [];
    for (const a of rawAddons) {
      const aid = addonIdOf(a);
      if (!aid) continue;
      if (!priceById.has(aid)) {
        return {
          ok: false,
          message: `Add-on for participant ${pickString(p.name, p.participant_name) ?? idx + 1} was not found in your catalogue.`,
          code: "INVALID_ADDON",
        };
      }
      const addonPrice = priceById.get(aid) ?? 0;
      price = addMoney(price, addonPrice);
      pricedAddons.push({ ...(a as Record<string, unknown>), price: addonPrice });
    }

    const clientPrice = Number(p.price);
    if (Number.isFinite(clientPrice) && Math.abs(clientPrice - price) > 0.009) {
      console.warn(
        `[group-bookings] participant ${idx} client price ${clientPrice} differs from server price ${price}; using server price`,
      );
    }
    participantTotal = addMoney(participantTotal, price);
    priced.push({ ...p, price, addons: pricedAddons });
  }

  return { ok: true, participants: priced, participantTotal };
}

export type GroupTravelFeeResult =
  | { ok: true; travelFee: number; bufferMinutes: number }
  | { ok: false; code: string; message: string };

/**
 * Travel fee for an at-home group session. Customer and provider creates fail
 * closed when the address is outside coverage or the quote cannot be computed.
 * `serviceAreaOverride` is provider-only and still requires a computed quote.
 */
export async function resolveGroupTravelFeeServerSide(params: {
  supabaseAdmin: SupabaseClient;
  providerId: string;
  locationType: "at_home" | "at_salon";
  address: {
    latitude?: unknown;
    longitude?: unknown;
    line1?: unknown;
    city?: unknown;
    state?: unknown;
    country?: unknown;
    postal_code?: unknown;
  };
  clientTravelFee: unknown;
  serviceAreaOverride?: boolean;
}): Promise<GroupTravelFeeResult> {
  if (params.locationType !== "at_home") {
    return { ok: true, travelFee: 0, bufferMinutes: 0 };
  }
  const lat = Number(params.address.latitude);
  const lng = Number(params.address.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    return {
      ok: false,
      code: "VALIDATION_ERROR",
      message: "House-call group bookings need a validated service address.",
    };
  }
  try {
    const result = await calculateTravelFeeForHold(params.supabaseAdmin, params.providerId, {
      latitude: lat,
      longitude: lng,
      line1: typeof params.address.line1 === "string" ? params.address.line1 : undefined,
      city: typeof params.address.city === "string" ? params.address.city : undefined,
      country: typeof params.address.country === "string" ? params.address.country : undefined,
      postal_code:
        typeof params.address.postal_code === "string" ? params.address.postal_code : undefined,
    });
    if (!result.withinServiceArea && !params.serviceAreaOverride) {
      return {
        ok: false,
        code: result.errorCode ?? "OUTSIDE_SERVICE_AREA",
        message: "This address is outside the provider's service area.",
      };
    }
    if (!result.withinServiceArea && result.errorCode === "SERVICE_UNAVAILABLE") {
      return {
        ok: false,
        code: "SERVICE_UNAVAILABLE",
        message: "Could not verify the travel fee. Please try again.",
      };
    }
    const serverFee = Math.max(0, Number(result.travelFee) || 0);
    const clientFee = Number(params.clientTravelFee);
    if (Number.isFinite(clientFee) && Math.abs(clientFee - serverFee) > 0.009) {
      console.warn(
        `[group-bookings] client travel_fee ${clientFee} differs from server travel fee ${serverFee}; using server value`,
      );
    }
    return {
      ok: true,
      travelFee: serverFee,
      bufferMinutes: Math.max(0, Number(result.bufferMinutes) || 0),
    };
  } catch (err) {
    console.warn("[group-bookings] travel fee computation failed", err);
    return {
      ok: false,
      code: "SERVICE_UNAVAILABLE",
      message: "Could not verify the travel fee. Please try again.",
    };
  }
}

/**
 * A group house call is one trip. The session travel fee stays on a single
 * child booking. Extra copies (from an earlier sync that wrote the fee onto
 * every participant) are removed and taken back out of those totals.
 */
export async function applySessionTravelFeeToCarrier(
  supabaseAdmin: SupabaseClient,
  groupBookingId: string,
  nextFee: number,
): Promise<void> {
  const fee = Math.max(0, Number(nextFee) || 0);
  const { data: rows, error } = await supabaseAdmin
    .from("bookings")
    .select("id, travel_fee, total_amount, status")
    .eq("group_booking_id", groupBookingId);
  if (error) throw error;

  const active = (rows ?? []).filter((row) => {
    const status = String((row as { status?: string }).status ?? "");
    return status !== "cancelled" && status !== "no_show" && status !== "completed";
  });
  const carriers = active.filter(
    (row) => Number((row as { travel_fee?: unknown }).travel_fee) > 0.009,
  );
  const primary = carriers[0] ?? active[0];
  if (!primary) return;

  const now = new Date().toISOString();
  for (const row of carriers.slice(1)) {
    const extra = Math.max(0, Number((row as { travel_fee?: unknown }).travel_fee) || 0);
    const { error: clearError } = await supabaseAdmin
      .from("bookings")
      .update({
        travel_fee: 0,
        total_amount: Math.max(0, Number((row as { total_amount?: unknown }).total_amount ?? 0) - extra),
        updated_at: now,
      })
      .eq("id", (row as { id: string }).id);
    if (clearError) throw clearError;
  }

  const previous = Math.max(0, Number((primary as { travel_fee?: unknown }).travel_fee) || 0);
  if (Math.abs(previous - fee) <= 0.009 && carriers.length <= 1) return;
  const { error: carrierError } = await supabaseAdmin
    .from("bookings")
    .update({
      travel_fee: fee,
      total_amount: Math.max(
        0,
        Number((primary as { total_amount?: unknown }).total_amount ?? 0) + (fee - previous),
      ),
      updated_at: now,
    })
    .eq("id", (primary as { id: string }).id);
  if (carrierError) throw carrierError;
}
