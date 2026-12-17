/**
 * API response types for customer app - aligned with Next.js backend
 */

/** Gamification badge (from provider_points). */
export interface ProviderBadge {
  id: string;
  name: string;
  slug?: string;
  description?: string | null;
  color?: string | null;
  icon_url?: string | null;
}

export interface PublicProviderCard {
  id: string;
  slug: string;
  business_name: string;
  business_type: "freelancer" | "salon";
  rating: number;
  review_count: number;
  thumbnail_url: string | null;
  /** Business "face" for the small circle on the card; falls back to thumbnail if not set. */
  avatar_url?: string | null;
  city: string;
  country: string;
  is_featured: boolean;
  is_verified: boolean;
  starting_price?: number;
  currency: string;
  description?: string | null;
  distance_km?: number | null;
  matched_price?: number;
  supports_house_calls?: boolean;
  supports_salon?: boolean;
  /** Points/gamification badge (aligned with web). */
  current_badge?: ProviderBadge | null;
  /** True when provider is in a sponsored slot (aligned with web). */
  is_sponsored?: boolean;
  /** Campaign id for ad attribution (click/book events). */
  campaign_id?: string | null;
}

export interface ProviderLocation {
  id: string;
  name: string;
  is_primary?: boolean;
  address_line1?: string;
  address_line2?: string | null;
  city: string;
  state?: string | null;
  country: string;
  postal_code?: string | null;
  latitude?: number | null;
  longitude?: number | null;
  phone?: string | null;
  /** 'salon' = clients can visit; 'base' = distance/travel only (mobile-only) */
  location_type?: "salon" | "base";
  /** JSON object or string; keys like monday..sunday with { open, close, is_closed? } */
  working_hours?: unknown;
}

export interface PublicProfilePromotion {
  code: string;
  title: string;
  description: string | null;
  savings_label: string;
}

export interface PublicProviderDetail {
  id: string;
  slug: string;
  business_name: string;
  business_type: "freelancer" | "salon";
  rating: number;
  review_count: number;
  thumbnail_url: string | null;
  avatar_url?: string | null;
  city: string;
  country: string;
  is_featured: boolean;
  is_verified: boolean;
  starting_price?: number;
  currency: string;
  description: string;
  gallery: ({ src: string; alt?: string } | string)[];
  categories: string[];
  supports_house_calls: boolean;
  supports_salon: boolean;
  /** IANA timezone used by booking slots, e.g. Africa/Johannesburg. */
  timezone?: string | null;
  distance_km?: number | null;
  locations: ProviderLocation[];
  staff_count?: number;
  years_in_business?: number | null;
  accepts_custom_requests?: boolean;
  website?: string | null;
  response_rate?: number;
  response_time_hours?: number;
  languages_spoken?: string[];
  /** Gamification / points badge (same as listing cards when API includes it). */
  current_badge?: ProviderBadge | null;
  policies?: {
    cancellation_window_hours?: number;
    grace_window_minutes?: number;
    late_refund_percentage?: number;
    policy_text?: string | null;
    requires_deposit?: boolean;
    deposit_percentage?: number;
    no_show_fee_enabled?: boolean;
    no_show_fee_amount?: number;
    currency?: string;
  };
  profile_promotions?: PublicProfilePromotion[];
  /** Disclosure tier applied to this payload (anon / authed / booked). */
  disclosure_tier?: "anon" | "authed" | "booked";
}

/** Authenticated contact disclosure from GET /api/providers/[slug]/contact */
export interface ProviderContactDisclosure {
  disclosure_tier: "authed" | "booked";
  description: string | null;
  website: string | null;
  social_media_links?: {
    facebook?: string | null;
    instagram?: string | null;
    twitter?: string | null;
    linkedin?: string | null;
  };
  operating_hours?: unknown;
  locations: ProviderLocation[];
}

export interface ProviderService {
  id: string;
  title: string;
  description?: string | null;
  price: number;
  duration_minutes: number;
  /** Turn-down / cleanup buffer after service (public availability + holds). */
  buffer_minutes?: number;
  currency: string;
  supports_at_home: boolean;
  supports_at_salon: boolean;
  /** Extra amount added to base price for at-home bookings (may be 0). */
  at_home_price_adjustment?: number;
  has_variants: boolean;
  variants?: {
    id: string;
    title: string;
    variant_name?: string;
    price: number;
    duration_minutes: number;
    buffer_minutes?: number;
  }[];
}

export interface ProviderServicesResponse {
  provider: { id: string; business_name: string; slug: string };
  categories: {
    id: string;
    name: string;
    color?: string | null;
    services: ProviderService[];
  }[];
  total_services: number;
}

export interface StaffMember {
  id: string;
  name: string;
  role?: string | null;
  avatar_url?: string | null;
  bio?: string | null;
  specialties?: string[];
}

export interface AvailabilitySlot {
  start: string;
  end: string;
  /** Set when `staff_id=any` — which professional this slot was assigned to. */
  staff_id?: string;
  is_available?: boolean;
  /**
   * Final-audit 2026-04: when the engine returned this slot from an
   * any-staff union, `available_staff_ids` carries the exact set of
   * professionals who were free. Forward this to the hold endpoint so
   * the server resolves to one of the same candidates the client saw —
   * avoids "that staff just got booked" surprises.
   */
  available_staff_ids?: string[];
}

export type ExploreMediaKind = "image" | "video";

export interface ExploreTextOverlay {
  text: string;
  x: number;
  y: number;
  font_size: number;
  color: string;
  align?: "left" | "center" | "right";
  start_ms?: number;
  end_ms?: number;
}

export interface ExploreMediaSlideMeta {
  kind: ExploreMediaKind;
  display_path?: string | null;
  width?: number | null;
  height?: number | null;
  duration_ms?: number | null;
  trim_start_ms?: number | null;
  trim_end_ms?: number | null;
  source_duration_ms?: number | null;
  playback_path?: string | null;
  probe_job_id?: string | null;
  encode_job_id?: string | null;
  status?: string | null;
  error_code?: string | null;
  text_overlays?: ExploreTextOverlay[] | null;
}

export interface ExplorePost {
  id: string;
  provider_id?: string;
  provider: {
    business_name: string;
    slug?: string;
    avatar_url?: string | null;
  };
  caption: string | null;
  media_urls: string[];
  like_count: number;
  comment_count?: number;
  published_at?: string;
  is_saved?: boolean;
  is_liked?: boolean;
  tags?: string[];
  /** When set, "Book this look" links to this offering */
  offering_id?: string | null;
  offering?: { id: string; name: string; price?: number; duration_minutes?: number } | null;
  /** Public URL for grid / OG (display JPEG or video cover). */
  display_url?: string | null;
  media_width?: number | null;
  media_height?: number | null;
  duration_ms?: number | null;
  playback_path?: string | null;
  media_meta?: ExploreMediaSlideMeta[] | null;
  sound_id?: string | null;
  sound_url?: string | null;
}

export interface ExploreComment {
  id: string;
  post_id: string;
  user_id: string;
  parent_id?: string | null;
  body: string;
  created_at: string;
  author?: { full_name?: string | null; avatar_url?: string | null };
  replies?: ExploreComment[];
}

export interface BookingServiceDetail {
  id: string;
  offering_id: string;
  offering_name: string;
  staff_id: string | null;
  staff_name: string | null;
  duration_minutes: number;
  price: number;
  guest_name?: string;
}

export interface Booking {
  id: string;
  booking_number: string;
  status: string;
  location_type: "at_home" | "at_salon";
  scheduled_at: string;
  services?: BookingServiceDetail[];
  total_amount: number;
  currency: string;
  provider_name?: string;
  /** When true, this booking is part of a group; group_booking_ref is the shared ref (e.g. GB-xxx). */
  is_group_booking?: boolean;
  group_booking_id?: string | null;
  group_booking_ref?: string | null;
  /** Booking channel: "online" | "walk_in" | "provider" | "group_booking" | null */
  booking_source?: string | null;
  special_requests?: string | null;
}

export interface HomeApiResponse {
  topRated: PublicProviderCard[];
  /** Sponsored/boosted listings (when ads module enabled). Aligned with web. */
  sponsored?: PublicProviderCard[];
  nearest: PublicProviderCard[];
  hottest: PublicProviderCard[];
  upcoming: PublicProviderCard[];
  /** Section + card badge label from Control Plane → Ads (`disclosure_label`). */
  ads_disclosure_label?: string;
}

export interface SearchResult {
  providers: PublicProviderCard[];
  total: number;
  page: number;
  limit: number;
  has_more: boolean;
}

export interface Category {
  id: string;
  slug: string;
  name: string;
  name_i18n?: Record<string, string> | null;
  subcategories?: { id: string; slug: string; name: string }[];
}

export interface SavedPaymentMethod {
  id: string;
  type: string;
  provider?: string;
  /** Card network label when returned by Paystack / PSP (e.g. visa, mastercard). */
  brand?: string;
  card_type?: string;
  last4?: string;
  expiry_month?: number;
  expiry_year?: number;
  expiry_label?: string;
  is_expired?: boolean;
  cardholder_name?: string;
  is_default: boolean;
  is_active: boolean;
  created_at: string;
}

/** Product variant from GET /api/public/providers/[slug]/products or /api/public/products/[id] */
export interface PublicProductVariant {
  id: string;
  option_values?: Record<string, string>;
  retail_price: number;
  quantity: number;
  sku?: string | null;
  image_url?: string | null;
}

/** Product from GET /api/public/providers/[slug]/products (list) */
export interface PublicProviderProduct {
  id: string;
  name: string;
  description?: string;
  /** Product shelf category from provider catalogue (grouping on profile / booking) */
  category?: string | null;
  price: number;
  currency: string;
  imageUrl: string | null;
  inStock: boolean;
  quantity: number;
  track_stock_quantity?: boolean;
  hasVariants: boolean;
  variantOptionTypes?: { name: string; values: string[] }[];
  variants: PublicProductVariant[];
}

/** Cart item from GET /api/me/cart */
export interface CartItem {
  id: string;
  quantity: number;
  /** Server may omit; fall back to variant or product retail_price in UI. */
  effective_price?: number;
  in_stock: boolean;
  stock_available: number;
  product_variant_id?: string | null;
  product_variant?: {
    id: string;
    retail_price: number;
    quantity: number;
    option_values?: Record<string, string>;
  } | null;
  product: {
    id: string;
    name: string;
    retail_price: number;
    image_urls?: string[] | null;
    brand?: string | null;
    quantity: number;
    has_variants?: boolean;
    tax_rate?: string | number | null;
  };
  provider: { id: string; business_name: string; slug: string };
}
