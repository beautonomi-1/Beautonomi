-- apply_additional_charge_refund_state is SECURITY DEFINER and is called only
-- with the service role. Default privileges left EXECUTE on authenticated.

REVOKE ALL ON FUNCTION public.apply_additional_charge_refund_state(uuid, uuid, uuid, numeric) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.apply_additional_charge_refund_state(uuid, uuid, uuid, numeric) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_additional_charge_refund_state(uuid, uuid, uuid, numeric) TO service_role;
