"use client";
import React, { useEffect, useState, useMemo, useRef, useCallback } from "react";
import { useTranslation } from "@beautonomi/i18n";
import { useSearchParams, useRouter } from "next/navigation";
import { fetcher, FetchError, FetchTimeoutError } from "@/lib/http/fetcher";
import LoadingTimeout from "@/components/ui/loading-timeout";
import EmptyState from "@/components/ui/empty-state";
import Pagination from "@/components/ui/pagination";
import FilterBar from "@/components/ui/filter-bar";
import ProviderCard from "@/app/home/components/provider-card-dynamic";
import type { SearchResult, Category } from "@/types/beautonomi";
import { Map, List } from "lucide-react";
import { Button } from "@/components/ui/button";
import type mapboxgl from "mapbox-gl";
import { fetchMapboxPublicMapConfig } from "@/lib/mapbox/fetch-public-map-config";
import { attachMapResize } from "@/lib/mapbox/attach-map-resize";
import { useUserLocation } from "@/hooks/useUserLocation";
import { SearchQueryBarWithSuggestions } from "./search-query-bar";
import { translatePublicCategory } from "@/lib/i18n/translate-public-category";
import { useFeatureFlag } from "@/providers/ConfigBundleProvider";
import { useSearchInterpret } from "@/hooks/useSearchInterpret";
import { SearchIntentBar } from "@/components/search/search-intent-bar";
import { shouldInterpret, type SearchParamsRecord } from "@beautonomi/utils";

function priceRangeOptions(t: (key: string) => string) {
  return [
    { label: t("web.search.filters.any"), value: "" },
    { label: t("web.search.filters.under100"), value: "under-100" },
    { label: t("web.search.filters.range100to500"), value: "100-500" },
    { label: t("web.search.filters.plus500"), value: "500-plus" },
  ] as const;
}

const PRICE_RANGE_TO_BOUNDS: Record<
  string,
  { price_min?: string; price_max?: string }
> = {
  "": {},
  "under-100": { price_min: "0", price_max: "100" },
  "100-500": { price_min: "100", price_max: "500" },
  "500-plus": { price_min: "500" },
};

function derivePriceRangeValue(priceMin?: string, priceMax?: string): string {
  if (!priceMin && !priceMax) return "";
  if (priceMin === "0" && priceMax === "100") return "under-100";
  if (priceMin === "100" && priceMax === "500") return "100-500";
  if (priceMin === "500" && !priceMax) return "500-plus";
  if (priceMax && !priceMin) return `custom-max-${priceMax}`;
  return "";
}

function searchFilterGroups(t: (key: string) => string) {
  return [
    {
      label: t("web.search.filters.category"),
      key: "category",
      options: [] as { label: string; value: string }[],
    },
    {
      label: t("web.search.filters.priceRange"),
      key: "price_range",
      options: priceRangeOptions(t).map((option) => ({ ...option })),
    },
    {
      label: t("web.search.filters.rating"),
      key: "rating_min",
      options: [
        { label: t("web.search.filters.any"), value: "" },
        { label: t("web.search.filters.stars4"), value: "4" },
        { label: t("web.search.filters.stars3"), value: "3" },
      ],
    },
  ];
}

interface SearchResultsProps {
  initialResults?: SearchResult;
  /** When set, skips client fetch for categories (same as /api/public/categories). */
  initialCategories?: Category[];
}

export default function SearchResults({
  initialResults,
  initialCategories,
}: SearchResultsProps) {
  const { t, i18n } = useTranslation();
  const searchParams = useSearchParams();
  const router = useRouter();
  const [results, setResults] = useState<SearchResult | null>(initialResults || null);
  const [isLoading, setIsLoading] = useState(!initialResults);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"list" | "map">("list");
  const [selectedFilters, setSelectedFilters] = useState<Record<string, string | string[]>>({});
  const [categories, setCategories] = useState<Category[]>(initialCategories ?? []);
  const [_categoriesLoading, setCategoriesLoading] = useState(
    initialCategories === undefined
  );
  const mapContainerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<mapboxgl.Map | null>(null);
  const { location: userLocation } = useUserLocation();
  const qFromUrl =
    searchParams.get("nlq") || searchParams.get("q") || searchParams.get("query") || "";
  const [queryInput, setQueryInput] = useState(qFromUrl);
  const nlEnabled = useFeatureFlag("search.natural_language");
  const { interpret } = useSearchInterpret();
  const [interpreting, setInterpreting] = useState(false);

  const buildSearchApiQuery = useCallback(() => {
    const params = new URLSearchParams(searchParams.toString());
    if (
      !params.has("lat") &&
      userLocation?.latitude != null &&
      userLocation?.longitude != null
    ) {
      params.set("lat", String(userLocation.latitude));
      params.set("lng", String(userLocation.longitude));
    }
    return params.toString();
  }, [searchParams, userLocation?.latitude, userLocation?.longitude]);

  useEffect(() => {
    setQueryInput(qFromUrl);
  }, [qFromUrl]);

  const applySearchQuery = () => {
    const params = new URLSearchParams(searchParams.toString());
    const trimmed = queryInput.trim();
    if (nlEnabled && trimmed && shouldInterpret(trimmed)) {
      params.delete("page");
      if (searchParams.get("nl") === "1") {
        for (const k of [
          "category",
          "subcategory",
          "lat",
          "lng",
          "radius_km",
          "place",
          "price_min",
          "price_max",
          "at_home",
          "date",
          "time_preference",
          "rating_min",
          "sort_by",
          "nl",
          "nlq",
        ]) {
          params.delete(k);
        }
      }
      params.set("q", trimmed);
      params.delete("query");
      params.set("interpret", "1");
      router.push(`/search?${params.toString()}`);
      return;
    }
    if (trimmed) {
      params.set("q", trimmed);
      params.delete("query");
      params.delete("nl");
      params.delete("nlq");
      params.delete("interpret");
    } else {
      params.delete("q");
      params.delete("query");
    }
    params.delete("page");
    router.push(`/search?${params.toString()}`);
  };

  useEffect(() => {
    if (!nlEnabled || searchParams.get("interpret") !== "1") return;
    const q = (searchParams.get("q") ?? "").trim();
    if (!q) return;
    let cancelled = false;
    setInterpreting(true);
    void (async () => {
      const lat = searchParams.get("lat");
      const lng = searchParams.get("lng");
      const data = await interpret({
        q,
        locale: i18n.language,
        lat: lat ? Number(lat) : userLocation?.latitude,
        lng: lng ? Number(lng) : userLocation?.longitude,
        category: searchParams.get("category") ?? undefined,
      });
      if (cancelled) return;
      setInterpreting(false);
      const base = new URLSearchParams(searchParams.toString());
      base.delete("interpret");
      base.delete("q");
      base.delete("query");
      if (data.interpreted && data.params) {
        for (const [k, v] of Object.entries(data.params)) {
          if (v) base.set(k, String(v));
        }
      } else {
        base.set("q", q);
      }
      base.delete("page");
      router.replace(`/search?${base.toString()}`);
    })();
    return () => {
      cancelled = true;
    };
  }, [searchParams, nlEnabled, interpret, i18n.language, userLocation, router]);

  const intentParams = useMemo((): SearchParamsRecord => {
    const p: SearchParamsRecord = {};
    searchParams.forEach((v, k) => {
      p[k] = v;
    });
    return p;
  }, [searchParams]);

  const pushIntentParams = (next: SearchParamsRecord) => {
    const base = new URLSearchParams();
    Object.entries(next).forEach(([k, v]) => {
      if (v) base.set(k, String(v));
    });
    base.delete("page");
    base.delete("interpret");
    router.push(`/search?${base.toString()}`);
  };

  const intentBar =
    searchParams.get("nl") === "1" ? (
      <SearchIntentBar
        params={intentParams}
        total={results?.total}
        onParamsChange={pushIntentParams}
        showRelaxations={Boolean(results && results.providers.length === 0)}
        onRelaxation={pushIntentParams}
      />
    ) : null;

  // Load categories on mount only when not provided by the server
  useEffect(() => {
    if (initialCategories !== undefined) {
      setCategoriesLoading(false);
      return;
    }
    const loadCategories = async () => {
      try {
        const response = await fetcher.get<{ data: Category[]; error: null }>("/api/public/categories");
        setCategories(response.data || []);
      } catch (err) {
        console.error("Error loading categories:", err);
        setCategories([]);
      } finally {
        setCategoriesLoading(false);
      }
    };
    loadCategories();
  }, [initialCategories]);

  // Build category filter options dynamically
  const categoryFilterOptions = useMemo(() => {
    const options = [{ label: t("web.search.filters.all"), value: "" }];
    categories.forEach((cat) => {
      options.push({
        label: translatePublicCategory(t, cat.slug, cat.name, {
          language: i18n.language,
          nameI18n: cat.name_i18n,
        }),
        value: cat.slug,
      });
    });
    return options;
  }, [categories, t, i18n.language]);

  const filterGroups = useMemo(() => {
    const customMax = searchParams.get("price_max");
    const customKey =
      customMax && derivePriceRangeValue(undefined, customMax).startsWith("custom-max-")
        ? derivePriceRangeValue(undefined, customMax)
        : null;
    return searchFilterGroups(t).map((group) => {
      if (group.key === "category") return { ...group, options: categoryFilterOptions };
      if (group.key === "price_range" && customKey) {
        return {
          ...group,
          options: [
            ...group.options,
            {
              label: t("web.search.nl.customPrice", { defaultValue: `Under R${customMax}` }),
              value: customKey,
            },
          ],
        };
      }
      return group;
    });
  }, [categoryFilterOptions, t, searchParams]);

  // Initialize filters from URL params
  useEffect(() => {
    const filters: Record<string, string | string[]> = {};
    searchParams.forEach((value, key) => {
      if (key === "category" || key === "subcategory" || key === "service") {
        filters[key] = value;
      } else if (key === "price_min" || key === "price_max" || key === "rating_min") {
        filters[key] = value;
      } else if (key === "at_home") {
        filters[key] = value === "true" ? "true" : "";
      }
    });
    const priceRange = derivePriceRangeValue(
      filters.price_min as string | undefined,
      filters.price_max as string | undefined,
    );
    if (priceRange) {
      filters.price_range = priceRange;
    }
    setSelectedFilters(filters);
  }, [searchParams]);

  // Fetch results when filters change; merge saved user location for distance_km on cards
  useEffect(() => {
    const fetchResults = async () => {
      try {
        setIsLoading(true);
        setError(null);

        const queryString = buildSearchApiQuery();
        const response = await fetcher.get<{
          data: SearchResult;
          error: null;
        }>(`/api/public/search?${queryString}`);

        setResults(response.data);
      } catch (err) {
        const errorMessage =
          err instanceof FetchTimeoutError
            ? t("web.search.timedOut")
            : err instanceof FetchError
            ? err.message
            : t("web.search.failedProviders");
        setError(errorMessage);
        console.error("Error searching:", err);
      } finally {
        setIsLoading(false);
      }
    };

    if (searchParams.get("interpret") === "1") return;
    if (!initialResults) {
      fetchResults();
    }
  }, [searchParams, initialResults, buildSearchApiQuery, t]);

  const distanceFromPlace = searchParams.get("place") ?? undefined;

  // Initialize Mapbox map when switching to map view (token from /api/public/directions-config)
  useEffect(() => {
    if (viewMode !== "map" || !mapContainerRef.current) return;

    if (mapRef.current) {
      mapRef.current.remove();
      mapRef.current = null;
    }

    let cancelled = false;
    let detachResize: (() => void) | undefined;

    (async () => {
      const [{ accessToken, styleUrl }, mapboxModule] = await Promise.all([
        fetchMapboxPublicMapConfig(),
        import("mapbox-gl"),
      ]);
      await import("mapbox-gl/dist/mapbox-gl.css");
      const mb = mapboxModule.default;
      if (cancelled || !mapContainerRef.current || !accessToken) return;

      const el = mapContainerRef.current;
      const map = new mb.Map({
        container: el,
        accessToken,
        style: styleUrl?.trim() || "mapbox://styles/mapbox/light-v11",
        center: [28.0473, -26.2041],
        zoom: 11,
      });

      map.addControl(new mb.NavigationControl(), "top-right");
      detachResize = attachMapResize(map, el);

      const bounds = new mb.LngLatBounds();
      let hasMarkers = false;

      results?.providers?.forEach((provider: any) => {
        if (provider.latitude && provider.longitude) {
          hasMarkers = true;
          const lngLat: [number, number] = [provider.longitude, provider.latitude];
          bounds.extend(lngLat);

          new mb.Marker({ color: "#FF0077" })
            .setLngLat(lngLat)
            .setPopup(new mb.Popup({ offset: 25 }).setText(provider.business_name || provider.name || "Provider"))
            .addTo(map);
        }
      });

      if (hasMarkers) {
        map.once("load", () => {
          map.fitBounds(bounds, { padding: 60, maxZoom: 14 });
        });
      }

      if (cancelled) {
        map.remove();
        return;
      }
      mapRef.current = map;
    })();

    return () => {
      cancelled = true;
      detachResize?.();
      mapRef.current?.remove();
      mapRef.current = null;
    };
  }, [viewMode, results]);

  const handleFilterChange = (key: string, value: string | string[]) => {
    const normalizedValue = Array.isArray(value) ? value[0] ?? "" : value;

    if (key === "price_range") {
      let bounds = PRICE_RANGE_TO_BOUNDS[normalizedValue] ?? {};
      if (normalizedValue.startsWith("custom-max-")) {
        bounds = { price_max: normalizedValue.replace("custom-max-", "") };
      }
      const newFilters = { ...selectedFilters };
      delete newFilters.price_min;
      delete newFilters.price_max;
      if (bounds.price_min) newFilters.price_min = bounds.price_min;
      if (bounds.price_max) newFilters.price_max = bounds.price_max;
      if (normalizedValue) newFilters.price_range = normalizedValue;
      else delete newFilters.price_range;
      setSelectedFilters(newFilters);

      const params = new URLSearchParams(searchParams.toString());
      params.delete("price_min");
      params.delete("price_max");
      params.delete("page");
      if (bounds.price_min) params.set("price_min", bounds.price_min);
      if (bounds.price_max) params.set("price_max", bounds.price_max);
      router.push(`/search?${params.toString()}`);
      return;
    }

    const newFilters = { ...selectedFilters, [key]: value };
    setSelectedFilters(newFilters);

    // Update URL params
    const params = new URLSearchParams(searchParams.toString());
    params.delete("page");
    if (normalizedValue === "" || (Array.isArray(value) && value.length === 0)) {
      params.delete(key);
    } else if (Array.isArray(value)) {
      params.delete(key);
      value.forEach((v) => params.append(key, v));
    } else {
      params.set(key, value);
    }

    router.push(`/search?${params.toString()}`);
  };

  const handleClearFilters = () => {
    setSelectedFilters({});
    router.push("/search");
  };

  const handlePageChange = (page: number) => {
    const params = new URLSearchParams(searchParams.toString());
    params.set("page", page.toString());
    router.push(`/search?${params.toString()}`);
  };

  const handleSortChange = (sortBy: string) => {
    const params = new URLSearchParams(searchParams.toString());
    params.set("sort_by", sortBy);
    router.push(`/search?${params.toString()}`);
  };

  if (interpreting || isLoading) {
    return (
      <div className="container mx-auto px-4 py-8">
        <SearchQueryBarWithSuggestions
          queryInput={queryInput}
          onQueryChange={setQueryInput}
          onApply={applySearchQuery}
        />
        {intentBar}
        <LoadingTimeout
          loadingMessage={
            interpreting
              ? t("web.search.nl.interpreting", { defaultValue: "Understanding your search…" })
              : t("web.search.searching")
          }
        />
      </div>
    );
  }

  if (error) {
    return (
      <div className="container mx-auto px-4 py-8">
        <SearchQueryBarWithSuggestions
          queryInput={queryInput}
          onQueryChange={setQueryInput}
          onApply={applySearchQuery}
        />
        {intentBar}
        <EmptyState
          title={t("web.search.failedTitle")}
          description={error}
          action={{
            label: t("common.retry"),
            onClick: () => window.location.reload(),
          }}
        />
      </div>
    );
  }

  if (!results || results.providers.length === 0) {
    return (
      <div className="container mx-auto px-4 py-8">
        <SearchQueryBarWithSuggestions
          queryInput={queryInput}
          onQueryChange={setQueryInput}
          onApply={applySearchQuery}
        />
        {intentBar}
        <FilterBar
          filters={filterGroups}
          selectedFilters={selectedFilters}
          onFilterChange={handleFilterChange}
          onClearFilters={handleClearFilters}
        />
        <EmptyState
          title={t("web.search.noProvidersTitle")}
          description={t("web.search.noProvidersDescription")}
        />
      </div>
    );
  }

  return (
    <div className="container mx-auto px-4 py-8">
      <SearchQueryBarWithSuggestions
        queryInput={queryInput}
        onQueryChange={setQueryInput}
        onApply={applySearchQuery}
      />
      {intentBar}
      {/* Filters and View Toggle */}
      <div className="mb-6 flex flex-col md:flex-row md:items-center md:justify-between gap-4">
        <div className="flex-1">
          <FilterBar
            filters={filterGroups}
            selectedFilters={selectedFilters}
            onFilterChange={handleFilterChange}
            onClearFilters={handleClearFilters}
          />
        </div>

        {/* Sort and View Toggle */}
        <div className="flex items-center gap-4">
          <select
            value={searchParams.get("sort_by") || "relevance"}
            onChange={(e) => handleSortChange(e.target.value)}
            className="rounded-md border border-gray-300 px-3 py-2 text-sm"
          >
            <option value="relevance">{t("web.search.sort.relevance")}</option>
            <option value="price_low">{t("web.search.sort.priceLow")}</option>
            <option value="price_high">{t("web.search.sort.priceHigh")}</option>
            <option value="rating">{t("web.search.sort.rating")}</option>
            <option value="soonest">{t("web.search.sort.soonest")}</option>
          </select>

          <div className="flex border border-gray-300 rounded-md overflow-hidden">
            <Button
              variant={viewMode === "list" ? "default" : "outline"}
              size="sm"
              onClick={() => setViewMode("list")}
              className="rounded-none"
            >
              <List className="h-4 w-4" />
            </Button>
            <Button
              variant={viewMode === "map" ? "default" : "outline"}
              size="sm"
              onClick={() => setViewMode("map")}
              className="rounded-none"
            >
              <Map className="h-4 w-4" />
            </Button>
          </div>
        </div>
      </div>

      {/* Results Count */}
      <div className="mb-4 text-sm text-gray-600">
        {results.total === 1 ? t("web.search.providersFound_one", { count: results.total }) : t("web.search.providersFound_other", { count: results.total })}
      </div>

      {/* Results Grid */}
      {viewMode === "list" ? (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-6 mb-8">
            {results.providers.map((provider) => (
              <ProviderCard key={provider.id} provider={provider} distanceFromPlace={distanceFromPlace} />
            ))}
          </div>

          {/* Pagination */}
          {results.total > results.limit && (
            <Pagination
              currentPage={results.page}
              totalPages={Math.ceil(results.total / results.limit)}
              onPageChange={handlePageChange}
            />
          )}
        </>
      ) : (
        <div className="h-[600px] rounded-lg overflow-hidden border">
          <div ref={mapContainerRef} className="w-full h-full" />
        </div>
      )}
    </div>
  );
}
