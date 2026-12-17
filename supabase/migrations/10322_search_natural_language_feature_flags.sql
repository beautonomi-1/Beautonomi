INSERT INTO public.feature_flags (feature_key, feature_name, description, enabled, category)
SELECT
    'search.natural_language',
    'Natural language search',
    'Interpret customer search sentences into structured filters (category, place, price). Disabled by default.',
    false,
    'search'
WHERE NOT EXISTS (
    SELECT 1 FROM public.feature_flags
    WHERE feature_key = 'search.natural_language' AND tenant_id IS NULL
);

INSERT INTO public.feature_flags (feature_key, feature_name, description, enabled, category)
SELECT
    'search.natural_language_ai',
    'Natural language search (AI fallback)',
    'Use AI when rule-based search interpretation has low coverage. Requires search.natural_language.',
    false,
    'search'
WHERE NOT EXISTS (
    SELECT 1 FROM public.feature_flags
    WHERE feature_key = 'search.natural_language_ai' AND tenant_id IS NULL
);