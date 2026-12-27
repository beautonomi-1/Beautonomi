-- Tests for 10333_booking_deposit_hold_and_travel_override.sql (deposit-hold auto-confirm trigger)
\set ON_ERROR_STOP on
BEGIN;
\ir 00_fixture.sql

-- Held booking: deposit only — partial payment should stay pending
SELECT pg_temp.audit_booking('60000000-0000-4000-8000-000000000060');
UPDATE public.bookings
   SET status = 'pending',
       deposit_due_at = now() + interval '24 hours',
       deposit_amount = 100,
       deposit_required = true,
       payment_option = 'deposit',
       total_amount = 333.33
 WHERE id = '60000000-0000-4000-8000-000000000060';

INSERT INTO public.booking_payments (id, booking_id, amount, payment_method, payment_provider, status, tenant_id)
VALUES ('70000000-0000-4000-8000-000000000060', '60000000-0000-4000-8000-000000000060', 50, 'card', 'paystack', 'completed', '10000000-0000-4000-8000-000000000001');

SELECT pg_temp.audit_assert(
  EXISTS (
    SELECT 1 FROM public.bookings
    WHERE id = '60000000-0000-4000-8000-000000000060'
      AND status = 'pending'
      AND deposit_confirmed_at IS NULL
  ),
  'F-deposit-hold underpayment stays pending'
);

-- Second payment reaches deposit — should confirm
INSERT INTO public.booking_payments (id, booking_id, amount, payment_method, payment_provider, status, tenant_id)
VALUES ('70000000-0000-4000-8000-000000000061', '60000000-0000-4000-8000-000000000060', 50, 'card', 'paystack', 'completed', '10000000-0000-4000-8000-000000000001');

SELECT pg_temp.audit_assert(
  EXISTS (
    SELECT 1 FROM public.bookings
    WHERE id = '60000000-0000-4000-8000-000000000060'
      AND status = 'confirmed'
      AND deposit_confirmed_at IS NOT NULL
  ),
  'F-deposit-hold exact deposit confirms booking'
);

-- Booking without deposit_due_at: partial payment must not auto-confirm from pending
SELECT pg_temp.audit_booking('60000000-0000-4000-8000-000000000062');
UPDATE public.bookings
   SET status = 'pending',
       deposit_due_at = NULL,
       deposit_amount = 100,
       total_amount = 333.33
 WHERE id = '60000000-0000-4000-8000-000000000062';

INSERT INTO public.booking_payments (id, booking_id, amount, payment_method, payment_provider, status, tenant_id)
VALUES ('70000000-0000-4000-8000-000000000062', '60000000-0000-4000-8000-000000000062', 100, 'card', 'paystack', 'completed', '10000000-0000-4000-8000-000000000001');

SELECT pg_temp.audit_assert(
  EXISTS (
    SELECT 1 FROM public.bookings
    WHERE id = '60000000-0000-4000-8000-000000000062'
      AND status = 'pending'
      AND deposit_confirmed_at IS NULL
  ),
  'F-deposit-hold no deposit_due_at does not auto-confirm on partial pay'
);

ROLLBACK;