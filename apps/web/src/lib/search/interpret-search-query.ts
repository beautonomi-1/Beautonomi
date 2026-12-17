import "server-only";
import {
  chipsFromParams,
  parseSearchText,
  parsedPartsToSearchParams,
  type InterpretResponse,
  type ParsedSearchParts,
} from "@beautonomi/utils";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { loadPublicCategoriesForParse } from "./load-public-categories";
import { geocodePlaceText } from "./geocode-place";
import { interpretWithAi } from "./interpret-search-ai";
import { isFeatureEnabledServer } from "@/lib/server/feature-flags";
import { normalizeLanguageCode } from "@beautonomi/i18n";

const parseCache = new Map<string, ParsedSearchParts>();
const geocodeCache = new Map<string, Awaited<ReturnType<typeof geocodePlaceText>>>();

function parseCacheKey(tenantId: string, locale: string, q: string) {
  return `${tenantId}:${locale}:${q.trim().toLowerCase()}`;
}

function geoCacheKey(tenantId: string, lang: string, place: string) {
  return `${tenantId}:${lang}:${place.trim().toLowerCase()}`;
}

export async function interpretSearchQuery(args: {
  tenantId: string;
  q: string;
  locale?: string;
  lat?: number;
  lng?: number;
  categoryContext?: string;
}): Promise<InterpretResponse> {
  const started = Date.now();
  const locale = normalizeLanguageCode(args.locale ?? "en");
  const region = await getTenantRegionConfig(args.tenantId);
  const timezone = region?.defaultTimezone ?? "Africa/Johannesburg";
  const currency = region?.defaultCurrency ?? "ZAR";
  const countryCode = region?.regionCode ?? "ZA";
  const categories = await loadPublicCategoriesForParse();

  const pKey = parseCacheKey(args.tenantId, locale, args.q);
  let parts = parseCache.get(pKey);
  let source: InterpretResponse["source"] = parts ? "cache" : "rules";
  let aiCost = 0;

  if (!parts) {
    parts = parseSearchText(args.q, {
      categories,
      locale,
      timezone,
      currency,
      tenantDefaultLang: region?.defaultLanguage ?? "en",
    });
    parseCache.set(pKey, parts);
  }

  if (
    (!parts.interpreted || parts.coverage < 0.6) &&
    args.q.trim().split(/\s+/).length >= 3 &&
    (await isFeatureEnabledServer("search.natural_language_ai", args.tenantId))
  ) {
    const ai = await interpretWithAi({
      text: args.q,
      locale,
      categories,
      tenantId: args.tenantId,
    });
    if (ai?.parts.interpreted) {
      parts = { ...parts, ...ai.parts };
      source = "ai";
      aiCost = ai.costUsd;
    }
  }

  if (parts.categoryChoices?.length) {
    return {
      interpreted: false,
      source: "rules",
      category_choices: parts.categoryChoices,
      coverage: parts.coverage,
    };
  }

  if (parts.nearMe && (args.lat == null || args.lng == null)) {
    return {
      interpreted: false,
      needs_location: true,
      source,
      coverage: parts.coverage,
    };
  }

  let placeLabel: string | undefined;
  let lat = args.lat;
  let lng = args.lng;
  let radiusKm = 6;
  let placeNotFound = false;
  let placeAlternatives: InterpretResponse["place_alternatives"];

  if (parts.nearMe && lat != null && lng != null) {
    placeLabel = "Near you";
    radiusKm = 8;
  } else if (parts.placeText) {
    const gKey = geoCacheKey(args.tenantId, locale.split("-")[0]!, parts.placeText);
    let geo = geocodeCache.get(gKey);
    if (!geo) {
      geo = await geocodePlaceText({
        placeText: parts.placeText,
        countryCode,
        language: locale,
        proximity: lat != null && lng != null ? { lat, lng } : undefined,
      });
      geocodeCache.set(gKey, geo);
    }
    if (geo.primary) {
      placeLabel = geo.primary.label;
      lat = geo.primary.lat;
      lng = geo.primary.lng;
      radiusKm = geo.primary.radiusKm;
      if (geo.alternatives.length) {
        placeAlternatives = geo.alternatives.map((a) => ({
          label: a.label,
          lat: a.lat,
          lng: a.lng,
        }));
      }
    } else {
      placeNotFound = true;
    }
  }

  if (!parts.interpreted && !parts.nearMe && !parts.placeText && parts.priceMax == null) {
    return { interpreted: false, source: "none", coverage: parts.coverage };
  }

  if (args.categoryContext && !parts.categorySlug) {
    parts.categorySlug = args.categoryContext;
  }

  const params = parsedPartsToSearchParams(
    {
      ...parts,
      place: placeLabel,
      lat,
      lng,
      radius_km: lat != null && lng != null ? radiusKm : undefined,
    },
    args.q.trim(),
  );
  if (placeLabel) params.place = placeLabel;

  const chips = chipsFromParams(params, {
    categoryLabel: (slug) => slug,
    placeLabel,
  });

  const summaryParts = [
    parts.categorySlug,
    placeLabel,
    parts.priceMax != null ? `Under ${parts.priceMax}` : undefined,
  ].filter(Boolean);

  return {
    interpreted: true,
    source,
    params,
    chips,
    summary: summaryParts.length ? `Showing ${summaryParts.join(" · ")}` : undefined,
    place_not_found: placeNotFound,
    assumed_currency: parts.assumedForeignCurrency,
    place_alternatives: placeAlternatives,
    coverage: parts.coverage,
    fallback_reason: undefined,
    ...(aiCost > 0 ? { ai_cost_usd: aiCost } : {}),
    latency_ms: Date.now() - started,
  } as InterpretResponse & { latency_ms?: number; ai_cost_usd?: number };
}