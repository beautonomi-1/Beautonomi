-- Settled additional charges live in bookings.additional_charges_amount and bookings.total_amount.
-- Unpaid charges stay only on additional_charges rows until settlement.

ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS additional_charges_amount numeric(18,2) NOT NULL DEFAULT 0;

COMMENT ON COLUMN public.bookings.additional_charges_amount IS
  'Sum of additional charge amounts in paid, refunded, or partially_refunded status. Included in total_amount validation.';

CREATE OR REPLACE FUNCTION public.validate_booking_total()
RETURNS TRIGGER AS $$
DECLARE
  net_all NUMERIC(18, 4);
  expected NUMERIC(18, 4);
  v_inclusive BOOLEAN;
  component_breakdown TEXT;
BEGIN
  v_inclusive := COALESCE(NEW.tax_inclusive, true);

  net_all :=
    COALESCE(NEW.subtotal, 0)
    - COALESCE(NEW.discount_amount, 0)
    - COALESCE(NEW.promotion_discount_amount, 0)
    - COALESCE(NEW.membership_discount_amount, 0)
    - COALESCE(NEW.loyalty_discount_amount, 0);

  expected :=
    net_all
    + CASE WHEN v_inclusive THEN 0 ELSE COALESCE(NEW.tax_amount, 0) END
    + COALESCE(NEW.service_fee_amount, 0)
    + COALESCE(NEW.travel_fee, 0)
    + COALESCE(NEW.tip_amount, 0)
  - COALESCE(NEW.cancellation_fee, 0)
  + COALESCE(NEW.additional_charges_amount, 0);

  IF ABS(NEW.total_amount - expected) <= 0.01 THEN
    RETURN NEW;
  END IF;

  component_breakdown := format(
    'Subtotal: %s, Discount: %s, Promo: %s, Membership: %s, Loyalty: %s, Tax: %s, Service Fee: %s, Travel: %s, Tip: %s, Cancellation Fee: %s, Additional charges: %s, tax_inclusive: %s — expected total %s, but total_amount is %s',
    COALESCE(NEW.subtotal, 0),
    COALESCE(NEW.discount_amount, 0),
    COALESCE(NEW.promotion_discount_amount, 0),
    COALESCE(NEW.membership_discount_amount, 0),
    COALESCE(NEW.loyalty_discount_amount, 0),
    COALESCE(NEW.tax_amount, 0),
    COALESCE(NEW.service_fee_amount, 0),
    COALESCE(NEW.travel_fee, 0),
    COALESCE(NEW.tip_amount, 0),
    COALESCE(NEW.cancellation_fee, 0),
    COALESCE(NEW.additional_charges_amount, 0),
    v_inclusive,
    expected,
    NEW.total_amount
  );

  RAISE EXCEPTION 'Total amount validation failed. %', component_breakdown
    USING ERRCODE = '23514',
          HINT = 'total_amount must equal line items plus additional_charges_amount; add tax_amount only when tax_inclusive is false.';
END;
$$ LANGUAGE plpgsql
SET search_path = public, extensions, pg_temp;

DROP TRIGGER IF EXISTS validate_booking_total_trigger ON public.bookings;
CREATE TRIGGER validate_booking_total_trigger
  BEFORE INSERT OR UPDATE OF
    subtotal,
    discount_amount,
    promotion_discount_amount,
    membership_discount_amount,
    loyalty_discount_amount,
    tax_amount,
    service_fee_amount,
    travel_fee,
    tip_amount,
    cancellation_fee,
    additional_charges_amount,
    total_amount,
    tax_inclusive
  ON public.bookings
  FOR EACH ROW
  WHEN (
    NEW.subtotal IS NOT NULL
    AND NEW.total_amount IS NOT NULL
  )
  EXECUTE FUNCTION public.validate_booking_total();

-- Marks charge paid and bumps additional_charges_amount + total_amount atomically.
CREATE OR REPLACE FUNCTION public.settle_additional_charge_on_booking(
  p_booking_id uuid,
  p_charge_id uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_charge record;
  v_booking record;
  v_amount numeric(18,2);
  v_settled_sum numeric(18,2);
  v_delta numeric(18,2);
BEGIN
  -- Lock order booking -> charge matches record_walk_in_additional_charge_payment.
  SELECT id, additional_charges_amount, total_amount
    INTO v_booking
  FROM public.bookings
  WHERE id = p_booking_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Booking not found';
  END IF;

  SELECT id, booking_id, amount, status
    INTO v_charge
  FROM public.additional_charges
  WHERE id = p_charge_id
    AND booking_id = p_booking_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Additional charge not found';
  END IF;

  v_amount := COALESCE(v_charge.amount, 0);

  IF v_charge.status IN ('rejected', 'cancelled') THEN
    RAISE EXCEPTION 'Charge cannot be settled in status %', v_charge.status;
  END IF;

  SELECT COALESCE(SUM(ac.amount), 0)
    INTO v_settled_sum
  FROM public.additional_charges ac
  WHERE ac.booking_id = p_booking_id
    AND ac.status IN ('paid', 'refunded', 'partially_refunded');

  IF v_charge.status IN ('paid', 'refunded', 'partially_refunded') THEN
    v_delta := GREATEST(v_settled_sum - COALESCE(v_booking.additional_charges_amount, 0), 0);
    IF v_delta > 0.01 THEN
      UPDATE public.bookings
      SET additional_charges_amount = v_settled_sum,
          total_amount = COALESCE(total_amount, 0) + v_delta,
          updated_at = now()
      WHERE id = p_booking_id;
    END IF;
    RETURN jsonb_build_object(
      'already_settled', true,
      'charge_status', v_charge.status,
      'amount', v_amount,
      'repaired_delta', v_delta
    );
  END IF;

  IF v_charge.status NOT IN ('pending', 'approved') THEN
    RAISE EXCEPTION 'Charge cannot be settled in status %', v_charge.status;
  END IF;

  UPDATE public.additional_charges
  SET status = 'paid',
      paid_at = COALESCE(paid_at, now()),
      updated_at = now()
  WHERE id = p_charge_id;

  UPDATE public.bookings
  SET additional_charges_amount = COALESCE(additional_charges_amount, 0) + v_amount,
      total_amount = COALESCE(total_amount, 0) + v_amount,
      updated_at = now()
  WHERE id = p_booking_id;

  RETURN jsonb_build_object(
    'already_settled', false,
    'amount', v_amount
  );
END;
$$;

REVOKE ALL ON FUNCTION public.settle_additional_charge_on_booking(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.settle_additional_charge_on_booking(uuid, uuid) FROM anon, authenticated;
GRANT EXECUTE ON FUNCTION public.settle_additional_charge_on_booking(uuid, uuid) TO service_role;

-- Backfill. Only two shapes are written, both of which pass validate_booking_total():
--   already_included: total_amount = components + settled charges  -> set additional_charges_amount only
--   missing:          total_amount = components, and every settled charge has a linked payment row
--                     -> raise additional_charges_amount and total_amount together
-- Every other booking with settled charges is left unchanged and listed for review.
DO $$
DECLARE
  v_review_ids text;
  v_review_count integer;
BEGIN
  CREATE TEMP TABLE _acm_backfill ON COMMIT DROP AS
  WITH settled AS (
    SELECT
      ac.booking_id,
      SUM(ac.amount) AS settled_sum,
      bool_and(
        EXISTS (
          SELECT 1 FROM public.booking_payments bp
          WHERE bp.booking_id = ac.booking_id
            AND (
              bp.payment_provider_data ->> 'additional_charge_id' = ac.id::text
              OR bp.payment_provider_id LIKE '%:additional:' || ac.id::text
            )
        )
        OR EXISTS (
          SELECT 1 FROM public.payment_transactions pt
          WHERE pt.booking_id = ac.booking_id
            AND pt.metadata ->> 'additional_charge_id' = ac.id::text
        )
      ) AS all_linked
    FROM public.additional_charges ac
    WHERE ac.status IN ('paid', 'refunded', 'partially_refunded')
    GROUP BY ac.booking_id
  )
  SELECT
    bk.id,
    bk.total_amount,
    s.settled_sum,
    s.all_linked,
    (
      COALESCE(bk.subtotal, 0)
      - COALESCE(bk.discount_amount, 0)
      - COALESCE(bk.promotion_discount_amount, 0)
      - COALESCE(bk.membership_discount_amount, 0)
      - COALESCE(bk.loyalty_discount_amount, 0)
      + CASE WHEN COALESCE(bk.tax_inclusive, true) THEN 0 ELSE COALESCE(bk.tax_amount, 0) END
      + COALESCE(bk.service_fee_amount, 0)
      + COALESCE(bk.travel_fee, 0)
      + COALESCE(bk.tip_amount, 0)
      - COALESCE(bk.cancellation_fee, 0)
    ) AS components
  FROM public.bookings bk
  JOIN settled s ON s.booking_id = bk.id
  WHERE s.settled_sum > 0
    AND ABS(COALESCE(bk.additional_charges_amount, 0) - s.settled_sum) > 0.01;

  UPDATE public.bookings b
  SET additional_charges_amount = f.settled_sum,
      updated_at = now()
  FROM _acm_backfill f
  WHERE b.id = f.id
    AND b.subtotal IS NOT NULL
    AND ABS(f.total_amount - (f.components + f.settled_sum)) <= 0.01;

  UPDATE public.bookings b
  SET additional_charges_amount = f.settled_sum,
      total_amount = f.total_amount + f.settled_sum,
      updated_at = now()
  FROM _acm_backfill f
  WHERE b.id = f.id
    AND b.subtotal IS NOT NULL
    AND f.all_linked
    AND ABS(f.total_amount - f.components) <= 0.01
    AND ABS(f.total_amount - (f.components + f.settled_sum)) > 0.01;

  SELECT count(*), string_agg(f.id::text, ', ' ORDER BY f.id)
    INTO v_review_count, v_review_ids
  FROM _acm_backfill f
  JOIN public.bookings b ON b.id = f.id
  WHERE ABS(COALESCE(b.additional_charges_amount, 0) - f.settled_sum) > 0.01;

  IF v_review_count > 0 THEN
    RAISE WARNING '10330: % booking(s) with settled additional charges left unchanged for review: %',
      v_review_count, v_review_ids;
  END IF;
END $$;

-- Walk-in settlement uses settle_additional_charge_on_booking for totals (10330).
CREATE OR REPLACE FUNCTION public.record_walk_in_additional_charge_payment(
  p_booking_id uuid,
  p_charge_id uuid,
  p_provider_id uuid,
  p_tenant_id uuid,
  p_payment_provider text,
  p_payment_method text,
  p_reference text,
  p_created_by uuid
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_booking record;
  v_charge record;
  v_ledger_description text;
  v_payment_tx_id uuid;
  v_existing_payment record;
  v_existing_charge_payment_id uuid;
  v_charge_was_paid boolean;
  v_booking_payment_id uuid;
  v_walk_in_commission numeric(10,2);
  v_walk_in_net numeric(10,2);
BEGIN
  SELECT id, provider_id, tenant_id, total_amount, total_paid
    INTO v_booking
  FROM public.bookings
  WHERE id = p_booking_id
    AND provider_id = p_provider_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Booking not found for provider';
  END IF;

  SELECT id, booking_id, description, amount, status
    INTO v_charge
  FROM public.additional_charges
  WHERE id = p_charge_id
    AND booking_id = p_booking_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Additional charge not found';
  END IF;

  IF v_charge.status IN ('refunded', 'partially_refunded') THEN
    RAISE EXCEPTION 'Additional charge has been refunded and cannot be collected again';
  END IF;
  IF v_charge.status NOT IN ('pending', 'approved', 'paid') THEN
    RAISE EXCEPTION 'Additional charge cannot be collected in status %', v_charge.status;
  END IF;

  v_charge_was_paid := v_charge.status = 'paid';
  v_ledger_description := 'Walk-in additional charge ' || p_charge_id::text || ': ' || COALESCE(v_charge.description, 'Add-on');

  IF v_charge_was_paid THEN
    PERFORM public.settle_additional_charge_on_booking(p_booking_id, p_charge_id);
  END IF;

  IF v_charge_was_paid THEN
    SELECT id
      INTO v_existing_charge_payment_id
    FROM public.payment_transactions
    WHERE booking_id = p_booking_id
      AND metadata ->> 'additional_charge_id' = p_charge_id::text
      AND metadata ->> 'kind' = 'walk_in_additional_charge'
    ORDER BY created_at ASC
    LIMIT 1;
  END IF;

  IF v_existing_charge_payment_id IS NULL THEN
    INSERT INTO public.payment_transactions (
      booking_id,
      reference,
      amount,
      fees,
      net_amount,
      status,
      provider,
      transaction_type,
      metadata,
      created_at
    ) VALUES (
      p_booking_id,
      p_reference,
      COALESCE(v_charge.amount, 0),
      0,
      COALESCE(v_charge.amount, 0),
      'success',
      p_payment_provider,
      'charge',
      jsonb_build_object(
        'kind', 'walk_in_additional_charge',
        'additional_charge_id', p_charge_id::text,
        'payment_method', p_payment_method,
        'source', 'provider_mark_paid',
        'created_by', p_created_by::text
      ),
      now()
    )
    ON CONFLICT (provider, reference) DO NOTHING
    RETURNING id INTO v_payment_tx_id;
  END IF;

  IF v_payment_tx_id IS NULL AND v_existing_charge_payment_id IS NULL THEN
    SELECT id, booking_id, metadata
      INTO v_existing_payment
    FROM public.payment_transactions
    WHERE provider = p_payment_provider
      AND reference = p_reference;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Payment reference conflict could not be resolved';
    END IF;

    IF v_existing_payment.booking_id IS DISTINCT FROM p_booking_id
       OR COALESCE(v_existing_payment.metadata ->> 'additional_charge_id', '') <> p_charge_id::text THEN
      RAISE EXCEPTION 'Payment reference already belongs to a different transaction';
    END IF;
  END IF;

  IF NOT v_charge_was_paid THEN
  PERFORM public.settle_additional_charge_on_booking(p_booking_id, p_charge_id);

    INSERT INTO public.booking_payments (
      booking_id,
      tenant_id,
      amount,
      payment_method,
      payment_provider,
      payment_provider_id,
      payment_provider_data,
      status,
      notes,
      created_by
    ) VALUES (
      p_booking_id,
      COALESCE(v_booking.tenant_id, p_tenant_id),
      COALESCE(v_charge.amount, 0),
      p_payment_method,
      p_payment_provider,
      p_reference,
      jsonb_build_object(
        'additional_charge_id', p_charge_id::text,
        'source', 'walk_in'
      ),
      'completed',
      'Walk-in additional charge payment',
      p_created_by
    )
    RETURNING id INTO v_booking_payment_id;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.finance_transactions
    WHERE booking_id = p_booking_id
      AND transaction_type = 'walk_in_additional_charge'
      AND description = v_ledger_description
  ) THEN
    v_walk_in_commission := 0;
    IF v_booking_payment_id IS NOT NULL THEN
      SELECT COALESCE(ft.commission, 0)
        INTO v_walk_in_commission
      FROM public.finance_transactions ft
      WHERE ft.source_payment_id = v_booking_payment_id
        AND ft.transaction_type = 'payment'
      ORDER BY ft.created_at DESC
      LIMIT 1;
    END IF;
    IF v_walk_in_commission IS NULL THEN
      v_walk_in_commission := 0;
    END IF;

    v_walk_in_net := GREATEST(COALESCE(v_charge.amount, 0) - v_walk_in_commission, 0);

    INSERT INTO public.finance_transactions (
      booking_id,
      provider_id,
      tenant_id,
      transaction_type,
      amount,
      fees,
      commission,
      net,
      description,
      created_at
    ) VALUES (
      p_booking_id,
      p_provider_id,
      COALESCE(v_booking.tenant_id, p_tenant_id),
      'walk_in_additional_charge',
      COALESCE(v_charge.amount, 0),
      0,
      0,
      v_walk_in_net,
      v_ledger_description,
      now()
    );
  END IF;

  RETURN jsonb_build_object(
    'charge_id', p_charge_id,
    'charge_was_paid', v_charge_was_paid,
    'payment_reference', p_reference,
    'payment_transaction_id', v_payment_tx_id,
    'amount', COALESCE(v_charge.amount, 0)
  );
END;
$$;