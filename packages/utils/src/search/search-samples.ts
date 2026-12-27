import { graphemeSegments } from "./grapheme-segments";
import { parseSearchText } from "./parse-search-text";
import type { ParseCategoryInput } from "./search-intent-types";
import { shouldInterpret } from "./should-interpret";

export const SEARCH_SAMPLE_MAX_GRAPHEMES = 42;
export const SEARCH_SAMPLE_COUNT = 3;

export type SearchSampleCategoryFact = {
  slug: string;
  name: string;
  offeringCount: number;
  medianPrice: number | null;
  hasAtHome: boolean;
};

export type SearchSampleFacts = {
  categories: SearchSampleCategoryFact[];
  place: string | null;
  currency: string;
  locale: string;
  formatLocale: string;
  parseCategories: ParseCategoryInput[];
  timezone?: string;
};

export function shortenPlaceLabel(place: string): string {
  const first = place.split(",")[0]?.trim() ?? "";
  return first.replace(/\s+/g, " ");
}

export function roundSamplePriceCeiling(median: number): number {
  if (!Number.isFinite(median) || median <= 0) return 50;
  if (median <= 50) return 50;
  return Math.ceil(median / 50) * 50;
}

export function formatSamplePrice(amount: number, currency: string, locale: string): string {
  const code = (currency || "ZAR").trim().toUpperCase() || "ZAR";
  try {
    return new Intl.NumberFormat(locale || "en-ZA", {
      style: "currency",
      currency: code,
      maximumFractionDigits: 0,
      minimumFractionDigits: 0,
      useGrouping: false,
    }).format(amount);
  } catch {
    return `${code} ${Math.round(amount)}`;
  }
}

export function graphemeLength(text: string): number {
  return graphemeSegments(text).length;
}

function fitsSample(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && graphemeLength(trimmed) <= SEARCH_SAMPLE_MAX_GRAPHEMES;
}

function sampleIsFulfillable(
  text: string,
  facts: SearchSampleFacts,
): boolean {
  if (!fitsSample(text) || !shouldInterpret(text)) return false;
  const parsed = parseSearchText(text, {
    categories: facts.parseCategories,
    locale: facts.locale,
    currency: facts.currency,
    timezone: facts.timezone,
  });
  return parsed.interpreted;
}

function pickCategoryLabel(fact: SearchSampleCategoryFact, parseCategories: ParseCategoryInput[]): string {
  const catalog = parseCategories.find((c) => c.slug === fact.slug);
  const name = (fact.name || catalog?.name || fact.slug).trim();
  return name;
}

function uniquePush(out: string[], candidate: string | null | undefined) {
  const text = candidate?.trim();
  if (!text) return;
  if (out.some((s) => s.toLowerCase() === text.toLowerCase())) return;
  out.push(text);
}

/**
 * Build up to 3 NL search samples from nearby catalog facts.
 * Templates stay English-parseable; category and place labels come from live data.
 */
export function buildSearchSamples(facts: SearchSampleFacts): string[] {
  const ranked = [...facts.categories]
    .filter((c) => c.slug && pickCategoryLabel(c, facts.parseCategories).length >= 3)
    .sort((a, b) => b.offeringCount - a.offeringCount || a.name.localeCompare(b.name));

  if (ranked.length === 0) return [];

  const place = facts.place ? shortenPlaceLabel(facts.place) : "";
  const out: string[] = [];

  const tryAdd = (text: string) => {
    if (sampleIsFulfillable(text, facts)) uniquePush(out, text);
  };

  const first = ranked[0]!;
  const firstLabel = pickCategoryLabel(first, facts.parseCategories);
  if (first.medianPrice != null && first.medianPrice > 0) {
    const price = formatSamplePrice(
      roundSamplePriceCeiling(first.medianPrice),
      facts.currency,
      facts.formatLocale,
    );
    if (place) tryAdd(`${firstLabel} in ${place} under ${price}`);
    if (out.length === 0) tryAdd(`${firstLabel} near me under ${price}`);
  } else if (place) {
    tryAdd(`${firstLabel} in ${place}`);
  }

  const second = ranked[1] ?? ranked[0]!;
  const secondLabel = pickCategoryLabel(second, facts.parseCategories);
  tryAdd(`${secondLabel} near me tomorrow morning`);

  const atHome = ranked.find((c) => c.hasAtHome) ?? ranked[2] ?? ranked[0]!;
  const atHomeLabel = pickCategoryLabel(atHome, facts.parseCategories);
  tryAdd(`${atHomeLabel} at home`);
  if (out.length < SEARCH_SAMPLE_COUNT) {
    tryAdd(`${atHomeLabel} near me`);
  }

  for (const cat of ranked) {
    if (out.length >= SEARCH_SAMPLE_COUNT) break;
    const label = pickCategoryLabel(cat, facts.parseCategories);
    tryAdd(`${label} near me tomorrow morning`);
    if (cat.medianPrice != null && cat.medianPrice > 0) {
      const price = formatSamplePrice(
        roundSamplePriceCeiling(cat.medianPrice),
        facts.currency,
        facts.formatLocale,
      );
      tryAdd(`${label} near me under ${price}`);
    }
  }

  return out.slice(0, SEARCH_SAMPLE_COUNT);
}

export function medianNumber(values: number[]): number | null {
  const nums = values.filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  if (nums.length % 2 === 1) return nums[mid]!;
  return (nums[mid - 1]! + nums[mid]!) / 2;
}

export function roundCoord(value: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

export function isUsableSampleCoordinate(latitude?: number | null, longitude?: number | null): boolean {
  if (latitude == null || longitude == null) return false;
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return false;
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) return false;
  return !(latitude === 0 && longitude === 0);
}
