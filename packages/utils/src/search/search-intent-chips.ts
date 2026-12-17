import { INTENT_OWNED_KEYS, type SearchIntentChip, type SearchIntentChipKind, type SearchParamsRecord } from "./search-intent-types";

export interface ChipBuildContext {
  formatPrice?: (amount: number, currency?: string) => string;
  categoryLabel?: (slug: string) => string;
  placeLabel?: string;
}

export function clearIntentOwnedKeys(params: SearchParamsRecord): SearchParamsRecord {
  const next = { ...params };
  for (const k of INTENT_OWNED_KEYS) {
    delete next[k];
  }
  delete next.interpret;
  return next;
}

export function chipsFromParams(params: SearchParamsRecord, ctx: ChipBuildContext = {}): SearchIntentChip[] {
  const chips: SearchIntentChip[] = [];
  if (params.category) {
    chips.push({
      kind: "category",
      label: ctx.categoryLabel?.(params.category) ?? params.category,
      value: params.category,
    });
  }
  if (params.subcategory) {
    chips.push({ kind: "subcategory", label: params.subcategory, value: params.subcategory });
  }
  if (params.place) {
    chips.push({ kind: "place", label: params.place, value: params.place });
  } else if (params.lat && params.lng && !params.place) {
    chips.push({ kind: "near_me", label: ctx.placeLabel ?? "Near you" });
  }
  if (params.price_max) {
    const amt = Number(params.price_max);
    chips.push({
      kind: "price",
      label: ctx.formatPrice ? ctx.formatPrice(amt, params.currency) : `Under ${params.price_max}`,
      value: `max:${params.price_max}`,
    });
  } else if (params.price_min) {
    chips.push({
      kind: "price",
      label: ctx.formatPrice ? ctx.formatPrice(Number(params.price_min)) : `From ${params.price_min}`,
      value: `min:${params.price_min}`,
    });
  }
  if (params.at_home === "true") {
    chips.push({ kind: "at_home", label: "At my place" });
  }
  if (params.date || params.time_preference) {
    const when = [params.date, params.time_preference].filter(Boolean).join(" · ");
    chips.push({ kind: "when", label: when, value: when });
  }
  if (params.rating_min) {
    chips.push({ kind: "rating", label: `${params.rating_min}+ stars`, value: params.rating_min });
  }
  if (params.sort_by && params.sort_by !== "relevance") {
    chips.push({ kind: "sort", label: params.sort_by, value: params.sort_by });
  }
  return chips;
}

const KIND_TO_KEYS: Record<SearchIntentChipKind, string[]> = {
  category: ["category", "subcategory"],
  subcategory: ["subcategory"],
  place: ["place", "lat", "lng", "radius_km", "city"],
  near_me: ["lat", "lng", "radius_km", "place"],
  price: ["price_min", "price_max"],
  at_home: ["at_home"],
  when: ["date", "time_preference", "custom_time_start", "custom_time_end"],
  rating: ["rating_min"],
  sort: ["sort_by"],
  text: ["q", "query"],
};

export function removeChip(params: SearchParamsRecord, kind: SearchIntentChipKind): SearchParamsRecord {
  const next = { ...params };
  for (const key of KIND_TO_KEYS[kind] ?? []) {
    delete next[key];
  }
  const remaining = chipsFromParams(next);
  if (remaining.length === 0) {
    delete next.nl;
    delete next.nlq;
  }
  return next;
}

export type SearchRelaxation = {
  id: "remove_price" | "widen_radius" | "remove_time" | "remove_place";
  labelKey: string;
  params: SearchParamsRecord;
};

export function relaxations(params: SearchParamsRecord): SearchRelaxation[] {
  const out: SearchRelaxation[] = [];
  if (params.price_max || params.price_min) {
    const p = { ...params };
    delete p.price_min;
    delete p.price_max;
    out.push({ id: "remove_price", labelKey: "removePrice", params: p });
  }
  const radius = Number(params.radius_km ?? 6);
  if (params.lat && params.lng && radius < 25) {
    const widened = Math.min(25, Math.ceil(radius * 2.5));
    out.push({
      id: "widen_radius",
      labelKey: "widenArea",
      params: { ...params, radius_km: String(widened) },
    });
  }
  if (params.date || params.time_preference) {
    const p = { ...params };
    delete p.date;
    delete p.time_preference;
    delete p.custom_time_start;
    delete p.custom_time_end;
    out.push({ id: "remove_time", labelKey: "removeTime", params: p });
  }
  return out;
}

export function parsedPartsToSearchParams(
  parts: import("./search-intent-types").ParsedSearchParts & {
    lat?: number;
    lng?: number;
    radius_km?: number;
    place?: string;
  },
  nlq: string,
): SearchParamsRecord {
  const params: SearchParamsRecord = {
    nl: "1",
    nlq,
  };
  if (parts.categorySlug) params.category = parts.categorySlug;
  if (parts.subcategorySlug) params.subcategory = parts.subcategorySlug;
  if (parts.residualQ) params.q = parts.residualQ;
  if (parts.place) params.place = parts.place;
  if (parts.lat != null && parts.lng != null) {
    params.lat = String(parts.lat);
    params.lng = String(parts.lng);
  }
  if (parts.radius_km != null) params.radius_km = String(parts.radius_km);
  if (parts.priceMin != null) params.price_min = String(parts.priceMin);
  if (parts.priceMax != null) params.price_max = String(parts.priceMax);
  if (parts.atHome) params.at_home = "true";
  if (parts.date) params.date = parts.date;
  if (parts.timePreference && parts.timePreference !== "any") {
    params.time_preference = parts.timePreference;
  }
  if (parts.ratingMin != null) params.rating_min = String(parts.ratingMin);
  if (parts.sortBy) params.sort_by = parts.sortBy;
  return params;
}