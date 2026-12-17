-- Saved addresses written by the customer account are locked from provider edits.
-- The app already reads and writes this flag; the column was missing on staging,
-- so POST /api/me/addresses failed while creating a house-call address.

ALTER TABLE public.user_addresses
  ADD COLUMN IF NOT EXISTS customer_managed_home boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.user_addresses.customer_managed_home IS
  'True when the customer saved this home from their own account. Providers must not overwrite it.';
