-- Link booking refunds to additional charges; track per-charge refunded amounts.

ALTER TABLE public.booking_refunds
  ADD COLUMN IF NOT EXISTS additional_charge_id UUID REFERENCES public.additional_charges(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_booking_refunds_additional_charge
  ON public.booking_refunds(additional_charge_id)
  WHERE additional_charge_id IS NOT NULL;

ALTER TABLE public.additional_charges
  ADD COLUMN IF NOT EXISTS refunded_amount NUMERIC(10, 2) NOT NULL DEFAULT 0
    CHECK (refunded_amount >= 0);

-- Allow refunded / partially_refunded on additional_charges (drop legacy check if present).
ALTER TABLE public.additional_charges
  DROP CONSTRAINT IF EXISTS additional_charges_status_check;

ALTER TABLE public.additional_charges
  ADD CONSTRAINT additional_charges_status_check
  CHECK (status IN (
    'pending',
    'approved',
    'rejected',
    'paid',
    'partially_refunded',
    'refunded'
  ));