export const INTENT_OWNED_KEYS = [
  "category",
  "subcategory",
  "service",
  "lat",
  "lng",
  "radius_km",
  "place",
  "price_min",
  "price_max",
  "at_home",
  "date",
  "time_preference",
  "custom_time_start",
  "custom_time_end",
  "rating_min",
  "sort_by",
  "nl",
  "nlq",
] as const;

export type IntentOwnedKey = (typeof INTENT_OWNED_KEYS)[number];

export type SearchIntentChipKind =
  | "category"
  | "subcategory"
  | "place"
  | "near_me"
  | "price"
  | "at_home"
  | "when"
  | "rating"
  | "sort"
  | "text";

export interface SearchIntentChip {
  kind: SearchIntentChipKind;
  label: string;
  value?: string;
}

export interface ParseCategoryInput {
  id: string;
  slug: string;
  name: string;
  name_i18n?: Record<string, string> | null;
  subcategories?: Array<{ id: string; slug: string; name: string }>;
}

export interface ParsedSearchParts {
  categorySlug?: string;
  subcategorySlug?: string;
  serviceText?: string;
  placeText?: string;
  nearMe?: boolean;
  priceMin?: number;
  priceMax?: number;
  assumedForeignCurrency?: boolean;
  atHome?: boolean;
  date?: string;
  timePreference?: "any" | "morning" | "afternoon" | "evening" | "custom";
  customTimeStart?: string;
  customTimeEnd?: string;
  ratingMin?: number;
  sortBy?: "relevance" | "price_low" | "price_high" | "rating" | "distance" | "soonest" | "newest";
  residualQ?: string;
  coverage: number;
  interpreted: boolean;
  categoryChoices?: Array<{ slug: string; label: string }>;
}

export interface InterpretResponse {
  interpreted: boolean;
  source?: "rules" | "ai" | "cache" | "none";
  search_id?: string;
  params?: Record<string, string>;
  chips?: SearchIntentChip[];
  summary?: string;
  place_not_found?: boolean;
  assumed_currency?: boolean;
  needs_location?: boolean;
  place_alternatives?: Array<{ label: string; lat: number; lng: number }>;
  category_choices?: Array<{ slug: string; label: string }>;
  fallback_reason?: string;
  coverage?: number;
}

export type SearchParamsRecord = Record<string, string | undefined>;