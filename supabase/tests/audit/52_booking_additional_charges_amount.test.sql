-- Tests for 10330_booking_additional_charges_amount.sql
-- Fixture booking: subtotal 318.33 (VAT-inclusive) + service fee 15.00 = 333.33.
\set ON_ERROR_STOP on
BEGIN;
\ir 00_fixture.sql

SELECT pg_temp.audit_booking('60000000-0000-4000-8000-000000000060');
SELECT pg_temp.audit_booking('60000000-0000-4000-8000-000000000061');
SELECT pg_temp.audit_booking('60000000-0000-4000-8000-000000000062');

-- 1. Online settle: pending -> paid, totals bump once ----------------------------
INSERT INTO public.additional_charges (id, booking_id, description, amount, currency, status, requested_by)
VALUES ('70000000-0000-4000-8000-000000000001', '60000000-0000-4000-8000-000000000060',
        'Audit add-on', 1.00, 'ZAR', 'pending', '20000000-0000-4000-8000-000000000001');

SELECT pg_temp.audit_assert(
  (public.settle_additional_charge_on_booking(
     '60000000-0000-4000-8000-000000000060', '70000000-0000-4000-8000-000000000001'
   ) ->> 'already_settled')::boolean = false,
  '10330 first settle flips the charge (already_settled=false)'
);

SELECT pg_temp.audit_assert(
  EXISTS (SELECT 1 FROM public.bookings
          WHERE id = '60000000-0000-4000-8000-000000000060'
            AND total_amount = 334.33 AND additional_charges_amount = 1.00),
  '10330 settle bumps total_amount and additional_charges_amount'
);

SELECT pg_temp.audit_assert(
  (public.settle_additional_charge_on_booking(
     '60000000-0000-4000-8000-000000000060', '70000000-0000-4000-8000-000000000001'
   ) ->> 'already_settled')::boolean = true,
  '10330 second settle reports already_settled'
);

SELECT pg_temp.audit_assert(
  EXISTS (SELECT 1 FROM public.bookings
          WHERE id = '60000000-0000-4000-8000-000000000060'
            AND total_amount = 334.33 AND additional_charges_amount = 1.00),
  '10330 repeated settle does not double-count'
);

-- 2. Walk-in collection: pending charge, then retry -------------------------------
INSERT INTO public.additional_charges (id, booking_id, description, amount, currency, status, requested_by)
VALUES ('70000000-0000-4000-8000-000000000003', '60000000-0000-4000-8000-000000000061',
        'Walk-in add-on', 5.00, 'ZAR', 'pending', '20000000-0000-4000-8000-000000000001');

SELECT public.record_walk_in_additional_charge_payment(
  '60000000-0000-4000-8000-000000000061', '70000000-0000-4000-8000-000000000003',
  '30000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001',
  'cash', 'cash', 'AUD-walkin-1', '20000000-0000-4000-8000-000000000001'
);
SELECT public.record_walk_in_additional_charge_payment(
  '60000000-0000-4000-8000-000000000061', '70000000-0000-4000-8000-000000000003',
  '30000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001',
  'cash', 'cash', 'AUD-walkin-1', '20000000-0000-4000-8000-000000000001'
);

SELECT pg_temp.audit_assert(
  EXISTS (SELECT 1 FROM public.bookings
          WHERE id = '60000000-0000-4000-8000-000000000061'
            AND total_amount = 338.33 AND additional_charges_amount = 5.00),
  '10330 walk-in collection bumps totals exactly once across retries'
);

SELECT pg_temp.audit_assert(
  (SELECT count(*) FROM public.booking_payments
   WHERE booking_id = '60000000-0000-4000-8000-000000000061'
     AND payment_provider_data ->> 'additional_charge_id' = '70000000-0000-4000-8000-000000000003') = 1,
  '10330 walk-in retry writes one linked booking_payments row'
);

-- 3. Refunded charge cannot be collected again ------------------------------------
UPDATE public.additional_charges
SET status = 'refunded', refunded_amount = 5.00
WHERE id = '70000000-0000-4000-8000-000000000003';

DO $$
BEGIN
  PERFORM public.record_walk_in_additional_charge_payment(
    '60000000-0000-4000-8000-000000000061', '70000000-0000-4000-8000-000000000003',
    '30000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001',
    'cash', 'cash', 'AUD-walkin-2', '20000000-0000-4000-8000-000000000001'
  );
  RAISE EXCEPTION 'AUDIT FAIL: 10330 refunded charge was collected again';
EXCEPTION WHEN raise_exception THEN
  IF SQLERRM LIKE 'AUDIT FAIL:%' THEN RAISE; END IF;
END $$;

SELECT pg_temp.audit_assert(
  EXISTS (SELECT 1 FROM public.bookings
          WHERE id = '60000000-0000-4000-8000-000000000061'
            AND total_amount = 338.33 AND additional_charges_amount = 5.00),
  '10330 refund does not reduce totals'
);

-- 4. Repair: paid charge missing from additional_charges_amount -------------------
INSERT INTO public.additional_charges (id, booking_id, description, amount, currency, status, paid_at, requested_by)
VALUES ('70000000-0000-4000-8000-000000000002', '60000000-0000-4000-8000-000000000062',
        'Orphan paid add-on', 2.50, 'ZAR', 'paid', now(), '20000000-0000-4000-8000-000000000001');

SELECT public.settle_additional_charge_on_booking(
  '60000000-0000-4000-8000-000000000062', '70000000-0000-4000-8000-000000000002'
);

SELECT pg_temp.audit_assert(
  EXISTS (SELECT 1 FROM public.bookings
          WHERE id = '60000000-0000-4000-8000-000000000062'
            AND total_amount = 335.83 AND additional_charges_amount = 2.50),
  '10330 repair restores paid charge into booking totals'
);

-- 5. Validator ------------------------------------------------------------------
UPDATE public.bookings
SET tip_amount = 10.00, total_amount = 345.83
WHERE id = '60000000-0000-4000-8000-000000000062';

SELECT pg_temp.audit_assert(
  EXISTS (SELECT 1 FROM public.bookings
          WHERE id = '60000000-0000-4000-8000-000000000062' AND total_amount = 345.83),
  '10330 validator accepts components plus additional_charges_amount'
);

DO $$
BEGIN
  UPDATE public.bookings
  SET tip_amount = 20.00, total_amount = 353.33
  WHERE id = '60000000-0000-4000-8000-000000000062';
  RAISE EXCEPTION 'AUDIT FAIL: 10330 validator accepted a total that drops additional charges';
EXCEPTION WHEN check_violation THEN
  NULL;
END $$;

ROLLBACK;
