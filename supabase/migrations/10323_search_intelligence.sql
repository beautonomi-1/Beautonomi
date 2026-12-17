CREATE TABLE IF NOT EXISTS public.search_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  platform TEXT NOT NULL CHECK (platform IN ('web', 'customer')),
  locale TEXT NOT NULL DEFAULT 'en',
  session_key TEXT,
  user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  query_kind TEXT NOT NULL DEFAULT 'keyword',
  source TEXT,
  fallback_reason TEXT,
  coverage NUMERIC(5,4),
  latency_ms INTEGER,
  cache_hit BOOLEAN DEFAULT false,
  category_slug TEXT,
  subcategory_slug TEXT,
  place_label TEXT,
  place_type TEXT,
  lat_r NUMERIC(5,2),
  lng_r NUMERIC(6,2),
  radius_km NUMERIC(6,2),
  price_min NUMERIC(12,2),
  price_max NUMERIC(12,2),
  currency TEXT,
  at_home BOOLEAN,
  date_offset_days INTEGER,
  time_preference TEXT,
  rating_min NUMERIC(3,1),
  sort_by TEXT,
  result_count INTEGER,
  zero_result BOOLEAN DEFAULT false,
  unmatched_terms TEXT[],
  query_text_redacted TEXT,
  ai_cost_usd NUMERIC(12,6)
);

CREATE INDEX IF NOT EXISTS idx_search_events_tenant_created ON public.search_events(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_search_events_zero ON public.search_events(tenant_id, zero_result, created_at DESC);

CREATE TABLE IF NOT EXISTS public.search_event_actions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  search_id UUID NOT NULL REFERENCES public.search_events(id) ON DELETE CASCADE,
  action TEXT NOT NULL,
  position INTEGER,
  provider_id UUID,
  chip_kind TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_search_event_actions_search ON public.search_event_actions(search_id);

CREATE TABLE IF NOT EXISTS public.search_daily_stats (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  stat_date DATE NOT NULL,
  tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  platform TEXT,
  locale TEXT,
  query_kind TEXT,
  source TEXT,
  category_slug TEXT,
  place_label TEXT,
  price_band TEXT,
  at_home BOOLEAN,
  zero_result BOOLEAN,
  searches BIGINT NOT NULL DEFAULT 0,
  clicks BIGINT NOT NULL DEFAULT 0,
  unique_sessions BIGINT NOT NULL DEFAULT 0,
  attributed_bookings BIGINT NOT NULL DEFAULT 0,
  attributed_gmv NUMERIC(14,2) NOT NULL DEFAULT 0,
  p50_latency_ms INTEGER,
  p95_latency_ms INTEGER,
  ai_calls BIGINT NOT NULL DEFAULT 0,
  ai_cost_usd NUMERIC(12,6) NOT NULL DEFAULT 0,
  chip_corrections BIGINT NOT NULL DEFAULT 0,
  UNIQUE (stat_date, tenant_id, platform, locale, query_kind, source, category_slug, place_label, price_band, at_home, zero_result)
);

CREATE TABLE IF NOT EXISTS public.search_synonyms (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID REFERENCES public.tenants(id) ON DELETE CASCADE,
  locale TEXT NOT NULL DEFAULT 'en',
  term TEXT NOT NULL,
  category_slug TEXT NOT NULL,
  subcategory_slug TEXT,
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE NULLS NOT DISTINCT (tenant_id, locale, term)
);

ALTER TABLE public.search_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.search_event_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.search_daily_stats ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.search_synonyms ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Superadmins read search_events"
  ON public.search_events FOR SELECT
  USING (EXISTS (SELECT 1 FROM public.users u WHERE u.id = auth.uid() AND u.role = 'superadmin'));

CREATE POLICY "Superadmins read search_event_actions"
  ON public.search_event_actions FOR SELECT
  USING (EXISTS (SELECT 1 FROM public.users u WHERE u.id = auth.uid() AND u.role = 'superadmin'));

CREATE POLICY "Superadmins read search_daily_stats"
  ON public.search_daily_stats FOR SELECT
  USING (EXISTS (SELECT 1 FROM public.users u WHERE u.id = auth.uid() AND u.role = 'superadmin'));

CREATE POLICY "Superadmins manage search_synonyms"
  ON public.search_synonyms FOR ALL
  USING (EXISTS (SELECT 1 FROM public.users u WHERE u.id = auth.uid() AND u.role = 'superadmin'))
  WITH CHECK (EXISTS (SELECT 1 FROM public.users u WHERE u.id = auth.uid() AND u.role = 'superadmin'));