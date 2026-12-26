import "server-only";
import {
  buildSearchSamples,
  isUsableSampleCoordinate,
  medianNumber,
  roundCoord,
  type ParseCategoryInput,
  type SearchSampleCategoryFact,
} from "@beautonomi/utils";
import { pickCategoryNameI18n, normalizeLanguageCode, buildFormatLocale } from "@beautonomi/i18n";
import { getServerT } from "@/lib/i18n/server";
import { getTenantRegionConfig } from "@/lib/regions/config";
import { LAST_RESORT_CURRENCY } from "@/lib/regions/last-resort-currency";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { loadPublicCategoriesForParse } from "./load-public-categories";
import { getProviderIdsWithinRadius } from "./public-search-filters";
import { reverseGeocodeLocality } from "./geocode-place";

const CACHE_TTL_MS = 60 * 60 * 1000;
const NEARBY_RADIUS_KM = 10;
const OFFERING_LIMIT = 1500;
const NEARBY_PROVIDER_CAP = 300;

type CacheEntry = { at: number; samples: string[]; source: "facts" | "fallback" };

const cache = new Map<string, CacheEntry>();

type OfferingRow = {
  provider_id?: string | null;
  category_id?: string | null;
  price?: number | string | null;
  supports_at_home?: boolean | null;
};

function cacheKey(
  tenantId: string,
  locale: string,
  surface: "web" | "customer",
  lat?: number,
  lng?: number,
): string {
  const loc =
    lat != null && lng != null ? `${roundCoord(lat)},${roundCoord(lng)}` : "none";
  return `${tenantId}:${locale}:${surface}:${loc}`;
}

function categoryLabel(cat: ParseCategoryInput, locale: string): string {
  return pickCategoryNameI18n(cat.name_i18n, locale) || cat.name;
}

async function fallbackSamples(locale: string, surface: "web" | "customer"): Promise<string[]> {
  const t = await getServerT(locale);
  if (surface === "customer") {
    return [
      t("customer.searchScreen.nl.sample1"),
      t("customer.searchScreen.nl.sample2"),
      t("customer.searchScreen.nl.sample3"),
    ];
  }
  return [t("web.search.nl.sample1"), t("web.search.nl.sample2"), t("web.search.nl.sample3")];
}

async function loadOfferings(args: {
  tenantId: string;
  providerIds: string[] | null;
}): Promise<OfferingRow[]> {
  const supabase = getSupabaseAdmin();
  let query = supabase
    .from("offerings")
    .select("provider_id, category_id, price, supports_at_home, providers!inner(tenant_id, status, deleted_at)")
    .eq("is_active", true)
    .eq("providers.tenant_id", args.tenantId)
    .eq("providers.status", "active")
    .is("providers.deleted_at", null)
    .limit(OFFERING_LIMIT);

  if (args.providerIds && args.providerIds.length > 0) {
    query = query.in("provider_id", args.providerIds.slice(0, NEARBY_PROVIDER_CAP));
  }

  const { data, error } = await query;
  if (error) {
    console.error("loadSearchSamples: offerings query failed", error);
    return [];
  }
  return (data ?? []) as OfferingRow[];
}

function factsFromOfferings(
  offerings: OfferingRow[],
  categories: ParseCategoryInput[],
  locale: string,
): SearchSampleCategoryFact[] {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const grouped = new Map<
    string,
    { cat: ParseCategoryInput; prices: number[]; hasAtHome: boolean; count: number }
  >();

  for (const row of offerings) {
    const cat = row.category_id ? byId.get(row.category_id) : undefined;
    if (!cat) continue;
    const price = Number(row.price);
    const current = grouped.get(cat.id) ?? { cat, prices: [], hasAtHome: false, count: 0 };
    current.count += 1;
    if (Number.isFinite(price) && price > 0) current.prices.push(price);
    if (row.supports_at_home) current.hasAtHome = true;
    grouped.set(cat.id, current);
  }

  return [...grouped.values()].map((g) => ({
    slug: g.cat.slug,
    name: categoryLabel(g.cat, locale),
    offeringCount: g.count,
    medianPrice: medianNumber(g.prices),
    hasAtHome: g.hasAtHome,
  }));
}

export async function loadSearchSamples(args: {
  tenantId: string;
  locale?: string;
  lat?: number;
  lng?: number;
  surface?: "web" | "customer";
}): Promise<{ samples: string[]; source: "facts" | "fallback" }> {
  const locale = normalizeLanguageCode(args.locale ?? "en");
  const surface = args.surface ?? "web";
  const usable = isUsableSampleCoordinate(args.lat, args.lng);
  const key = cacheKey(
    args.tenantId,
    locale,
    surface,
    usable ? args.lat : undefined,
    usable ? args.lng : undefined,
  );
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
    return { samples: hit.samples, source: hit.source };
  }

  const fallback = await fallbackSamples(locale, surface);

  try {
    const region = await getTenantRegionConfig(args.tenantId);
    const currency = region?.defaultCurrency ?? LAST_RESORT_CURRENCY;
    const timezone = region?.defaultTimezone ?? "Africa/Johannesburg";
    const formatLocale = buildFormatLocale(locale, region?.regionCode);
    const categories = await loadPublicCategoriesForParse();

    let providerIds: string[] | null = null;
    let place: string | null = null;
    if (usable) {
      const supabase = getSupabaseAdmin();
      providerIds = await getProviderIdsWithinRadius({
        supabase,
        tenantId: args.tenantId,
        latitude: args.lat!,
        longitude: args.lng!,
        radiusKm: NEARBY_RADIUS_KM,
      });
      place = await reverseGeocodeLocality({
        lat: args.lat!,
        lng: args.lng!,
        language: locale,
      });
    }

    const offerings = await loadOfferings({
      tenantId: args.tenantId,
      providerIds: providerIds && providerIds.length > 0 ? providerIds : null,
    });
    const facts = factsFromOfferings(offerings, categories, locale);
    const built = buildSearchSamples({
      categories: facts,
      place,
      currency,
      locale,
      formatLocale,
      parseCategories: categories,
      timezone,
    });

    const result =
      built.length > 0
        ? { samples: built, source: "facts" as const }
        : { samples: fallback, source: "fallback" as const };
    cache.set(key, { at: Date.now(), ...result });
    return result;
  } catch (error) {
    console.error("loadSearchSamples failed", error);
    const result = { samples: fallback, source: "fallback" as const };
    cache.set(key, { at: Date.now(), ...result });
    return result;
  }
}
