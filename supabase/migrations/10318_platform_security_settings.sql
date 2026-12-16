-- ============================================================================
-- 10318: Private platform security policy (service-role only)
-- ============================================================================
-- 10121_platform_security_settings.sql never ran: version 10121 was already
-- recorded for revoke_user_sessions_fn. This is the same change under a free
-- version. 10122_strip_security_from_platform_settings.sql stays unapplied
-- until this table is verified in production.

CREATE TABLE IF NOT EXISTS public.platform_security_settings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NULL UNIQUE,
  security jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid NULL REFERENCES public.users(id) ON DELETE SET NULL
);

CREATE INDEX IF NOT EXISTS idx_platform_security_settings_tenant
  ON public.platform_security_settings(tenant_id);

-- UNIQUE(tenant_id) allows many NULLs in Postgres. One global row only.
CREATE UNIQUE INDEX IF NOT EXISTS platform_security_settings_one_global
  ON public.platform_security_settings ((1))
  WHERE tenant_id IS NULL;

ALTER TABLE public.platform_security_settings ENABLE ROW LEVEL SECURITY;
-- No policies: only service role may read/write.
-- Default privileges in this project grant the table to anon and authenticated.
REVOKE ALL ON TABLE public.platform_security_settings FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.platform_security_settings TO service_role;

INSERT INTO public.platform_security_settings (tenant_id, security, updated_at)
SELECT
  NULL,
  COALESCE(
    (
      SELECT (ps.settings->'security')
      FROM public.platform_settings ps
      WHERE ps.is_active = true
        AND ps.tenant_id IS NULL
      ORDER BY ps.updated_at DESC
      LIMIT 1
    ),
    '{}'::jsonb
  ),
  now()
WHERE NOT EXISTS (
  SELECT 1 FROM public.platform_security_settings WHERE tenant_id IS NULL
);
