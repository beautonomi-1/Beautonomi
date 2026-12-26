-- Pin search_path on functions rewritten by 10333 and 10335.
-- CREATE OR REPLACE dropped the advisor-required search_path setting.

ALTER FUNCTION public.update_booking_payment_status()
  SET search_path = public, pg_temp;

ALTER FUNCTION public.list_online_booking_payments_missing_ledger(TEXT, TIMESTAMPTZ, INT, UUID)
  SET search_path = public, pg_temp;

ALTER FUNCTION public.list_online_booking_payments_missing_ledger(TEXT, TIMESTAMPTZ, INT)
  SET search_path = public, pg_temp;
