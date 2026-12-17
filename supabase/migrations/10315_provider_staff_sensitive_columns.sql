-- "Public can view active staff of active providers" exposes every active
-- provider_staff row. Column grants decide what that row reveals, and they still
-- included invite tokens, tax identifiers and internal settings.
--
-- Invite tokens and tax identifiers are only read through the service role.
REVOKE SELECT (invite_token, invite_token_expires_at, tax_identifier_encrypted)
  ON public.provider_staff
  FROM PUBLIC, anon, authenticated;

-- Anonymous visitors only need the public staff card.
REVOKE SELECT (
  invite_sent_at,
  invite_accepted_at,
  statutory_mode,
  employment_start_date,
  employment_end_date,
  permissions,
  notification_settings,
  email_notifications_enabled,
  sms_notifications_enabled,
  desktop_notifications_enabled,
  over_cap_grace_until,
  is_admin,
  role_id,
  can_be_assigned_to_product_sales,
  time_clock_enabled
)
  ON public.provider_staff
  FROM PUBLIC, anon;
