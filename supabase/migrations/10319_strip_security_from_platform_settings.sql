-- ============================================================================
-- 10319: Remove security blob from public platform_settings
-- ============================================================================
-- Version 10122 is already used by security_notification_templates, so this
-- runs under a free version. The private platform_security_settings row must
-- already exist.

UPDATE public.platform_settings
SET settings = settings - 'security',
    updated_at = NOW()
WHERE is_active = true
  AND tenant_id IS NULL
  AND settings ? 'security';
