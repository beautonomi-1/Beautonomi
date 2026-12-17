-- =============================================================================
-- 10312_booking_holds_overlap_when_double_booking.sql
-- Active holds exclude each other so two checkouts cannot take one stylist.
-- A salon that allows a second client must be able to hold that same time.
-- Holds for that salon set blocks_staff = false and are left out of the
-- exclusion. Every other hold still blocks, which is the default.
-- =============================================================================

ALTER TABLE public.booking_holds
  ADD COLUMN IF NOT EXISTS blocks_staff boolean NOT NULL DEFAULT true;

COMMENT ON COLUMN public.booking_holds.blocks_staff IS
  'When true, this active hold keeps the stylist exclusive. False only when the salon allows a second client.';

ALTER TABLE public.booking_holds DROP CONSTRAINT IF EXISTS booking_holds_no_overlap_staff;
ALTER TABLE public.booking_holds DROP CONSTRAINT IF EXISTS booking_holds_no_overlap_provider_anyone;

ALTER TABLE public.booking_holds
  ADD CONSTRAINT booking_holds_no_overlap_staff
  EXCLUDE USING gist (
    staff_id WITH =,
    tstzrange(start_at, end_at) WITH &&
  )
  WHERE (hold_status = 'active' AND staff_id IS NOT NULL AND blocks_staff);

ALTER TABLE public.booking_holds
  ADD CONSTRAINT booking_holds_no_overlap_provider_anyone
  EXCLUDE USING gist (
    provider_id WITH =,
    tstzrange(start_at, end_at) WITH &&
  )
  WHERE (hold_status = 'active' AND staff_id IS NULL AND blocks_staff);
