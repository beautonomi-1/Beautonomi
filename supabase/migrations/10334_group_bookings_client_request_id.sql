-- Client idempotency for provider group booking create (mobile retry after timeout).

ALTER TABLE public.group_bookings
  ADD COLUMN IF NOT EXISTS client_request_id UUID NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_group_bookings_provider_client_request_id
  ON public.group_bookings (provider_id, client_request_id)
  WHERE client_request_id IS NOT NULL;

COMMENT ON COLUMN public.group_bookings.client_request_id IS
  'Optional UUID from the provider app; dedupes create retries per provider.';