-- Close Security Advisor findings introduced by 10330.
-- CREATE OR REPLACE of validate_booking_total dropped its search_path.
-- settle_additional_charge_on_booking is SECURITY DEFINER; default privileges
-- left EXECUTE on authenticated even after REVOKE FROM PUBLIC.

ALTER FUNCTION public.validate_booking_total()
  SET search_path = public, extensions, pg_temp;

REVOKE ALL ON FUNCTION public.settle_additional_charge_on_booking(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.settle_additional_charge_on_booking(uuid, uuid) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_additional_charge_on_booking(uuid, uuid) TO service_role;
