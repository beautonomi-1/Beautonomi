-- Apply additional-charge refund state in one transaction so the charge,
-- linked payments, and refund link cannot diverge.

CREATE OR REPLACE FUNCTION public.apply_additional_charge_refund_state(
  p_charge_id uuid,
  p_booking_id uuid,
  p_refund_id uuid DEFAULT NULL,
  p_refund_amount numeric DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_amount numeric;
  v_sum numeric;
  v_refunded numeric;
  v_status text;
BEGIN
  SELECT amount INTO v_amount
  FROM public.additional_charges
  WHERE id = p_charge_id
  FOR UPDATE;

  IF v_amount IS NULL THEN
    RETURN jsonb_build_object('status', 'paid', 'refunded_amount', 0);
  END IF;

  IF p_refund_id IS NOT NULL THEN
    UPDATE public.booking_refunds
    SET additional_charge_id = p_charge_id
    WHERE id = p_refund_id;
  END IF;

  SELECT COALESCE(SUM(amount), 0) INTO v_sum
  FROM public.booking_refunds
  WHERE booking_id = p_booking_id
    AND additional_charge_id = p_charge_id
    AND status = 'completed';

  v_refunded := LEAST(v_amount, GREATEST(v_sum, COALESCE(p_refund_amount, 0)));
  v_status := CASE
    WHEN v_refunded + 0.01 >= v_amount THEN 'refunded'
    ELSE 'partially_refunded'
  END;

  UPDATE public.additional_charges
  SET refunded_amount = v_refunded,
      status = v_status,
      updated_at = now()
  WHERE id = p_charge_id;

  UPDATE public.booking_payments
  SET status = v_status,
      updated_at = now()
  WHERE booking_id = p_booking_id
    AND status IN ('completed', 'partially_refunded', 'refunded')
    AND (
      payment_provider_data->>'additional_charge_id' = p_charge_id::text
      OR COALESCE(payment_provider_id, '') LIKE '%:additional:' || p_charge_id::text || '%'
    )
    AND status IS DISTINCT FROM v_status;

  RETURN jsonb_build_object('status', v_status, 'refunded_amount', v_refunded);
END;
$$;

REVOKE ALL ON FUNCTION public.apply_additional_charge_refund_state(uuid, uuid, uuid, numeric) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.apply_additional_charge_refund_state(uuid, uuid, uuid, numeric) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.apply_additional_charge_refund_state(uuid, uuid, uuid, numeric) TO service_role;
