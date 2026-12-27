-- Fact-based finance accuracy repairs (26 Dec 2026 live books).
-- 1. recognize_period_revenue prefers payment metadata term_start/term_end.
--    Live provider_subscriptions.billing_period_* are null; metadata holds the paid term.
--    Subscription recognition uses elapsed seconds so a mid-day term still
--    releases the full deferred amount after term_end.
-- 2. Missing-ledger scan treats additional_charge_payment as a posted online add-on.
--    Both the 3-arg reconcile caller and the 4-arg integrity caller are replaced.
-- 3. Shadow payment posting credits cash when gateway fees exceed the payment-row
--    amount, so a Paystack fee on tip/travel-heavy charges can still journal.
-- 4. Idempotent restatement of stranded Paystack booking ledgers and one cash
--    residual shortfall, only when the booking facts still match the live gaps.

CREATE OR REPLACE FUNCTION public.recognize_period_revenue(
  p_tenant_id    uuid,
  p_period_start timestamptz,
  p_period_end   timestamptz
)
RETURNS TABLE(
  recognized_count  int,
  recognized_amount numeric
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count          int     := 0;
  v_amount         numeric := 0;
  v_row            record;
  v_days           int;
  v_amount_per_day numeric;
  v_rec_id         uuid;
  v_recognized     numeric;
  v_rec_amount     numeric;
  v_term_seconds   bigint;
  v_elapsed_seconds bigint;
  v_target         numeric;
BEGIN
  FOR v_row IN
    SELECT
      ft.id                AS payment_id,
      ft.amount            AS payment_amount,
      ft.provider_id,
      ft.tenant_id,
      ft.currency,
      COALESCE(
        CASE
          WHEN COALESCE(ft.metadata->>'term_start', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'
            THEN (ft.metadata->>'term_start')::timestamptz
          ELSE NULL
        END,
        ps.billing_period_start,
        ft.created_at
      ) AS term_start,
      COALESCE(
        CASE
          WHEN COALESCE(ft.metadata->>'term_end', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'
            THEN (ft.metadata->>'term_end')::timestamptz
          ELSE NULL
        END,
        ps.billing_period_end,
        ft.created_at + interval '1 month'
      ) AS term_end
    FROM public.finance_transactions ft
    LEFT JOIN public.provider_subscriptions ps
      ON  ps.tenant_id   = ft.tenant_id
      AND ps.provider_id = ft.provider_id
    WHERE ft.tenant_id        = p_tenant_id
      AND ft.transaction_type = 'provider_subscription_payment'
      AND ft.net              = 0
      AND ft.created_at       < p_period_end
      AND NOT EXISTS (
        SELECT 1 FROM public.finance_transactions r
        WHERE r.transaction_type = 'provider_subscription_refund'
          AND (r.metadata->>'source_payment_id') = ft.id::text
      )
  LOOP
    IF v_row.term_end <= v_row.term_start THEN
      CONTINUE;
    END IF;

    IF EXISTS (
      SELECT 1 FROM public.finance_transactions
      WHERE transaction_type = 'subscription_recognition'
        AND tenant_id         = p_tenant_id
        AND provider_id       = v_row.provider_id
        AND created_at        >= p_period_start
        AND created_at        <  p_period_end
        AND (metadata->>'source_payment_id') = v_row.payment_id::text
    ) THEN
      CONTINUE;
    END IF;

    -- Live terms are timestamps, not UTC midnights. Whole-day truncation would
    -- skip the first and last partial days and leave deferred cash after term_end.
    IF p_period_end <= v_row.term_start THEN
      CONTINUE;
    END IF;

    v_term_seconds := GREATEST(
      EXTRACT(epoch FROM v_row.term_end - v_row.term_start)::bigint,
      1
    );
    v_elapsed_seconds := GREATEST(
      EXTRACT(epoch FROM LEAST(v_row.term_end, p_period_end) - v_row.term_start)::bigint,
      0
    );
    IF v_elapsed_seconds = 0 THEN CONTINUE; END IF;

    SELECT COALESCE(SUM(net), 0)
    INTO v_recognized
    FROM public.finance_transactions
    WHERE transaction_type = 'subscription_recognition'
      AND (metadata->>'source_payment_id') = v_row.payment_id::text;

    IF p_period_end >= v_row.term_end THEN
      v_target := v_row.payment_amount;
    ELSE
      v_target := ROUND(
        v_row.payment_amount * v_elapsed_seconds::numeric / v_term_seconds::numeric,
        2
      );
    END IF;

    v_rec_amount := LEAST(
      GREATEST(v_target - v_recognized, 0),
      GREATEST(v_row.payment_amount - v_recognized, 0)
    );
    IF v_rec_amount <= 0 THEN CONTINUE; END IF;

    v_days := GREATEST(v_elapsed_seconds / 86400, 0)::int;

    INSERT INTO public.finance_transactions (
      tenant_id, provider_id, transaction_type,
      amount, fees, commission, net, currency,
      metadata, created_at
    ) VALUES (
      p_tenant_id,
      v_row.provider_id,
      'subscription_recognition',
      v_rec_amount,
      0, 0,
      v_rec_amount,
      COALESCE(v_row.currency, 'ZAR'),
      jsonb_build_object(
        'source_payment_id', v_row.payment_id,
        'period_start',      p_period_start,
        'period_end',        p_period_end,
        'days',              v_days,
        'elapsed_seconds',   v_elapsed_seconds,
        'recognition_basis', 'term_elapsed'
      ),
      p_period_start
    ) RETURNING id INTO v_rec_id;

    v_count  := v_count + 1;
    v_amount := v_amount + v_rec_amount;
  END LOOP;

  FOR v_row IN
    SELECT
      ft.id         AS payment_id,
      ft.amount     AS payment_amount,
      ft.provider_id,
      ft.currency,
      c.id          AS campaign_id,
      COALESCE(c.start_at, ft.created_at) AS term_start,
      COALESCE(c.end_at,   ft.created_at + interval '7 days') AS term_end
    FROM public.finance_transactions ft
    JOIN public.ads_campaigns c
      ON (ft.metadata->>'campaign_id') = c.id::text
     AND c.provider_id = ft.provider_id
    WHERE ft.tenant_id        = p_tenant_id
      AND ft.transaction_type = 'provider_ads_payment'
      AND ft.net              = 0
      AND c.billing_model     = 'time_based'
      AND ft.created_at       < p_period_end
  LOOP
    IF EXISTS (
      SELECT 1 FROM public.finance_transactions
      WHERE transaction_type = 'ads_recognition'
        AND tenant_id         = p_tenant_id
        AND provider_id       = v_row.provider_id
        AND created_at        >= p_period_start
        AND created_at        <  p_period_end
        AND (metadata->>'source_payment_id') = v_row.payment_id::text
    ) THEN
      CONTINUE;
    END IF;

    v_days := GREATEST(
      EXTRACT(epoch FROM
        LEAST(v_row.term_end, p_period_end) - GREATEST(v_row.term_start, p_period_start)
      )::int / 86400,
      0
    );
    IF v_days = 0 THEN CONTINUE; END IF;

    v_amount_per_day := v_row.payment_amount / GREATEST(
      EXTRACT(epoch FROM v_row.term_end - v_row.term_start)::int / 86400,
      1
    );

    SELECT COALESCE(SUM(net), 0)
    INTO v_recognized
    FROM public.finance_transactions
    WHERE transaction_type = 'ads_recognition'
      AND (metadata->>'source_payment_id') = v_row.payment_id::text;

    v_rec_amount := LEAST(
      v_days * v_amount_per_day,
      GREATEST(v_row.payment_amount - v_recognized, 0)
    );
    IF v_rec_amount <= 0 THEN CONTINUE; END IF;

    INSERT INTO public.finance_transactions (
      tenant_id, provider_id, transaction_type,
      amount, fees, commission, net, currency,
      metadata, created_at
    ) VALUES (
      p_tenant_id,
      v_row.provider_id,
      'ads_recognition',
      v_rec_amount, 0, 0, v_rec_amount,
      COALESCE(v_row.currency, 'ZAR'),
      jsonb_build_object(
        'source_payment_id', v_row.payment_id,
        'campaign_id',       v_row.campaign_id,
        'period_start',      p_period_start,
        'period_end',        p_period_end,
        'days',              v_days,
        'recognition_basis', 'term'
      ),
      p_period_start
    );

    v_count  := v_count + 1;
    v_amount := v_amount + v_rec_amount;
  END LOOP;

  RETURN QUERY SELECT v_count, v_amount;
END;
$$;

REVOKE ALL ON FUNCTION public.recognize_period_revenue(uuid, timestamptz, timestamptz) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.recognize_period_revenue(uuid, timestamptz, timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION public.list_online_booking_payments_missing_ledger(
  p_provider TEXT,
  p_before TIMESTAMPTZ,
  p_limit INT,
  p_tenant_id UUID DEFAULT NULL
)
RETURNS TABLE (
  id UUID,
  booking_id UUID,
  amount NUMERIC,
  payment_provider TEXT,
  payment_provider_id TEXT,
  payment_provider_data JSONB,
  created_at TIMESTAMPTZ,
  booking_status TEXT,
  tenant_id UUID,
  currency TEXT,
  total_amount NUMERIC,
  payment_option TEXT
)
LANGUAGE sql
STABLE
AS $$
  SELECT
    bp.id,
    bp.booking_id,
    bp.amount,
    bp.payment_provider,
    bp.payment_provider_id,
    bp.payment_provider_data,
    bp.created_at,
    b.status AS booking_status,
    b.tenant_id,
    b.currency,
    b.total_amount,
    b.payment_option
  FROM public.booking_payments bp
  INNER JOIN public.bookings b ON b.id = bp.booking_id
  WHERE bp.payment_provider = p_provider
    AND bp.status = 'completed'
    AND bp.created_at < p_before
    AND (p_tenant_id IS NULL OR b.tenant_id = p_tenant_id)
    AND NOT EXISTS (
      SELECT 1
      FROM public.finance_transactions ft
      WHERE ft.booking_id = bp.booking_id
        AND ft.transaction_type IN ('payment', 'additional_charge_payment')
        AND ft.source_payment_id = bp.id
    )
    AND NOT EXISTS (
      SELECT 1
      FROM public.finance_transactions ft
      WHERE ft.booking_id = bp.booking_id
        AND ft.transaction_type = 'payment'
        AND ft.source_payment_id IS NULL
    )
  ORDER BY bp.created_at ASC
  LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 500));
$$;

-- Reconcile calls the 3-arg overload. CREATE OR REPLACE of the 4-arg function
-- does not change this signature, so both must treat add-on ledger rows as posted.
CREATE OR REPLACE FUNCTION public.list_online_booking_payments_missing_ledger(
  p_provider TEXT,
  p_before TIMESTAMPTZ,
  p_limit INT
)
RETURNS TABLE (
  id UUID,
  booking_id UUID,
  amount NUMERIC,
  payment_provider TEXT,
  payment_provider_id TEXT,
  payment_provider_data JSONB,
  created_at TIMESTAMPTZ,
  booking_status TEXT,
  tenant_id UUID,
  currency TEXT,
  total_amount NUMERIC,
  payment_option TEXT
)
LANGUAGE sql
STABLE
AS $$
  SELECT *
  FROM public.list_online_booking_payments_missing_ledger(
    p_provider,
    p_before,
    p_limit,
    NULL::uuid
  );
$$;

CREATE OR REPLACE FUNCTION public.repair_stranded_online_booking_ledgers()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_booking RECORD;
  v_payment RECORD;
  v_refund RECORD;
  v_tenant_id uuid;
  v_currency text;
  v_fee numeric(12, 2);
  v_tip numeric(12, 2);
  v_tax numeric(12, 2);
  v_travel numeric(12, 2);
  v_pf numeric(12, 2);
  v_base numeric(12, 2);
  v_commission_pct numeric;
  v_payment_count int;
  v_refund_count int;
  v_repaired int := 0;
  v_created_at timestamptz;
  v_desc text;
BEGIN
  FOR v_booking IN
    SELECT b.*
    FROM public.bookings b
    WHERE COALESCE(b.total_paid, 0) > 0
      AND NOT EXISTS (
        SELECT 1 FROM public.finance_transactions ft
        WHERE ft.booking_id = b.id
          AND ft.transaction_type IN (
            'payment', 'provider_earnings', 'tip', 'tax', 'travel_fee',
            'platform_fee', 'service_fee', 'additional_charge_payment'
          )
      )
  LOOP
    SELECT count(*) INTO v_payment_count
    FROM public.booking_payments bp
    WHERE bp.booking_id = v_booking.id
      AND bp.status IN ('completed', 'refunded', 'partially_refunded');

    IF v_payment_count <> 1 THEN
      CONTINUE;
    END IF;

    SELECT * INTO v_payment
    FROM public.booking_payments bp
    WHERE bp.booking_id = v_booking.id
      AND bp.status IN ('completed', 'refunded', 'partially_refunded')
    LIMIT 1;

    IF v_payment.payment_provider NOT IN ('paystack', 'stripe', 'flutterwave') THEN
      CONTINUE;
    END IF;

    IF ROUND(COALESCE(v_payment.amount, 0), 2) <> ROUND(COALESCE(v_booking.total_paid, 0), 2) THEN
      CONTINUE;
    END IF;

    IF COALESCE(v_booking.wallet_amount, 0) <> 0
       OR COALESCE(v_booking.gift_card_amount, 0) <> 0
       OR COALESCE(v_booking.promotion_discount_amount, 0) <> 0
       OR COALESCE(v_booking.membership_discount_amount, 0) <> 0
       OR COALESCE(v_booking.loyalty_discount_amount, 0) <> 0
       OR COALESCE(v_booking.additional_charges_amount, 0) <> 0 THEN
      CONTINUE;
    END IF;

    v_tenant_id := COALESCE(
      v_booking.tenant_id,
      (SELECT p.tenant_id FROM public.providers p WHERE p.id = v_booking.provider_id),
      public.tenant_default_za_id()
    );
    v_currency := COALESCE(NULLIF(BTRIM(v_booking.currency), ''), 'ZAR');
    v_tip := ROUND(COALESCE(v_booking.tip_amount, 0), 2);
    v_tax := ROUND(COALESCE(v_booking.tax_amount, 0), 2);
    v_travel := ROUND(COALESCE(v_booking.travel_fee, 0), 2);
    v_pf := ROUND(COALESCE(NULLIF(v_booking.platform_fee_amount, 0), v_booking.service_fee_amount, 0), 2);
    v_base := ROUND(
      COALESCE(v_booking.total_amount, 0) - v_tip - v_tax - v_travel - v_pf,
      2
    );

    IF v_base < 0 THEN
      CONTINUE;
    END IF;
    IF ROUND(v_base + v_tip + v_tax + v_travel + v_pf, 2) <> ROUND(v_payment.amount, 2) THEN
      CONTINUE;
    END IF;

    v_commission_pct := COALESCE(
      v_booking.commission_percentage_snapshot,
      public.resolve_provider_commission_percentage(v_booking.provider_id, v_tenant_id)
    );
    IF COALESCE(v_commission_pct, 0) <> 0 THEN
      CONTINUE;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.financial_period_locks l
      WHERE (l.tenant_id = v_tenant_id OR l.tenant_id IS NULL)
        AND v_payment.created_at::date BETWEEN l.period_start AND l.period_end
    ) THEN
      CONTINUE;
    END IF;

    IF ROUND(COALESCE(v_booking.total_refunded, 0), 2) > 0 THEN
      IF ROUND(v_booking.total_refunded, 2) <> ROUND(v_booking.total_paid, 2) THEN
        CONTINUE;
      END IF;
      SELECT count(*) INTO v_refund_count
      FROM public.booking_refunds br
      WHERE br.booking_id = v_booking.id
        AND br.status = 'completed';
      IF v_refund_count <> 1 THEN
        CONTINUE;
      END IF;
      SELECT * INTO v_refund
      FROM public.booking_refunds br
      WHERE br.booking_id = v_booking.id
        AND br.status = 'completed'
      LIMIT 1;
      IF ROUND(v_refund.amount, 2) <> ROUND(v_booking.total_refunded, 2) THEN
        CONTINUE;
      END IF;
      IF EXISTS (
        SELECT 1 FROM public.finance_transactions ft
        WHERE ft.booking_id = v_booking.id
          AND ft.transaction_type = 'refund'
          AND COALESCE(ft.refund_component, '_legacy') <> '_legacy'
      ) THEN
        CONTINUE;
      END IF;
    END IF;

    SELECT COALESCE(pt.fees, 0) INTO v_fee
    FROM public.payment_transactions pt
    WHERE pt.booking_id = v_booking.id
      AND pt.status IN ('success', 'refunded')
    ORDER BY pt.created_at DESC
    LIMIT 1;
    v_fee := ROUND(COALESCE(v_fee, 0), 2);

    v_created_at := COALESCE(v_payment.created_at, NOW());
    v_desc := COALESCE(v_booking.booking_number, v_booking.id::text);

    INSERT INTO public.finance_transactions (
      tenant_id, booking_id, provider_id, source_payment_id,
      transaction_type, amount, fees, commission, net, currency, description, metadata, created_at
    ) VALUES (
      v_tenant_id, v_booking.id, v_booking.provider_id, v_payment.id,
      'payment', v_base, v_fee, 0, 0, v_currency,
      'Payment for booking ' || v_desc,
      jsonb_build_object('repair', '10335_stranded_online_ledger', 'fee_journaled', v_fee),
      v_created_at
    );

    INSERT INTO public.finance_transactions (
      tenant_id, booking_id, provider_id, source_payment_id,
      transaction_type, amount, fees, commission, net, currency, description, created_at
    ) VALUES (
      v_tenant_id, v_booking.id, v_booking.provider_id, v_payment.id,
      'provider_earnings', v_base, 0, 0, v_base, v_currency,
      'Provider earnings for booking ' || v_desc,
      v_created_at
    );

    IF v_pf > 0 THEN
      INSERT INTO public.finance_transactions (
        tenant_id, booking_id, provider_id, source_payment_id,
        transaction_type, amount, fees, commission, net, currency, description, created_at
      ) VALUES (
        v_tenant_id, v_booking.id, v_booking.provider_id, v_payment.id,
        'platform_fee', v_pf, 0, 0, v_pf, v_currency,
        'Platform fee for booking ' || v_desc,
        v_created_at
      );
    END IF;

    IF v_tip > 0 THEN
      INSERT INTO public.finance_transactions (
        tenant_id, booking_id, provider_id, source_payment_id,
        transaction_type, amount, fees, commission, net, currency, description, created_at
      ) VALUES (
        v_tenant_id, v_booking.id, v_booking.provider_id, v_payment.id,
        'tip', v_tip, 0, 0, v_tip, v_currency,
        'Tip for booking ' || v_desc,
        v_created_at
      );
    END IF;

    IF v_tax > 0 THEN
      INSERT INTO public.finance_transactions (
        tenant_id, booking_id, provider_id, source_payment_id,
        transaction_type, amount, fees, commission, net, currency, description, created_at
      ) VALUES (
        v_tenant_id, v_booking.id, v_booking.provider_id, v_payment.id,
        'tax', v_tax, 0, 0, 0, v_currency,
        'Tax for booking ' || v_desc,
        v_created_at
      );
    END IF;

    IF v_travel > 0 THEN
      INSERT INTO public.finance_transactions (
        tenant_id, booking_id, provider_id, source_payment_id,
        transaction_type, amount, fees, commission, net, currency, description, created_at
      ) VALUES (
        v_tenant_id, v_booking.id, v_booking.provider_id, v_payment.id,
        'travel_fee', v_travel, 0, 0, v_travel, v_currency,
        'Travel fee for booking ' || v_desc,
        v_created_at
      );
    END IF;

    IF ROUND(COALESCE(v_booking.total_refunded, 0), 2) > 0 THEN
      PERFORM public.finance_remove_refund_ledger(v_refund.id);

      v_created_at := COALESCE(v_refund.updated_at, v_refund.created_at, NOW());
      v_desc := format(
        'Refund for booking %s (%s)',
        COALESCE(v_booking.booking_number, v_booking.id::text),
        COALESCE(v_refund.reason, 'no reason supplied')
      );

      INSERT INTO public.finance_transactions (
        tenant_id, booking_id, provider_id, source_payment_id, source_refund_id,
        refund_component, transaction_type, amount, fees, commission, net, currency, description, created_at
      ) VALUES
        (v_tenant_id, v_booking.id, v_booking.provider_id, v_refund.payment_id, v_refund.id,
         'provider_earnings', 'refund', v_base, 0, 0, -v_base, v_currency, v_desc, v_created_at),
        (v_tenant_id, v_booking.id, v_booking.provider_id, v_refund.payment_id, v_refund.id,
         'payment', 'refund', -v_base, 0, 0, 0, v_currency, v_desc, v_created_at);

      IF v_tip > 0 THEN
        INSERT INTO public.finance_transactions (
          tenant_id, booking_id, provider_id, source_payment_id, source_refund_id,
          refund_component, transaction_type, amount, fees, commission, net, currency, description, created_at
        ) VALUES (
          v_tenant_id, v_booking.id, v_booking.provider_id, v_refund.payment_id, v_refund.id,
          'tip', 'refund', v_tip, 0, 0, -v_tip, v_currency, v_desc, v_created_at
        );
      END IF;
      IF v_travel > 0 THEN
        INSERT INTO public.finance_transactions (
          tenant_id, booking_id, provider_id, source_payment_id, source_refund_id,
          refund_component, transaction_type, amount, fees, commission, net, currency, description, created_at
        ) VALUES (
          v_tenant_id, v_booking.id, v_booking.provider_id, v_refund.payment_id, v_refund.id,
          'travel_fee', 'refund', v_travel, 0, 0, -v_travel, v_currency, v_desc, v_created_at
        );
      END IF;
      IF v_pf > 0 THEN
        INSERT INTO public.finance_transactions (
          tenant_id, booking_id, provider_id, source_payment_id, source_refund_id,
          refund_component, transaction_type, amount, fees, commission, net, currency, description, created_at
        ) VALUES (
          v_tenant_id, v_booking.id, v_booking.provider_id, v_refund.payment_id, v_refund.id,
          'platform_fee', 'refund', v_pf, 0, 0, -v_pf, v_currency, v_desc, v_created_at
        );
      END IF;
      IF v_tax > 0 THEN
        INSERT INTO public.finance_transactions (
          tenant_id, booking_id, provider_id, source_payment_id, source_refund_id,
          refund_component, transaction_type, amount, fees, commission, net, currency, description, created_at
        ) VALUES (
          v_tenant_id, v_booking.id, v_booking.provider_id, v_refund.payment_id, v_refund.id,
          'tax', 'refund', -v_tax, 0, 0, 0, v_currency, v_desc, v_created_at
        );
      END IF;
    END IF;

    v_repaired := v_repaired + 1;
  END LOOP;

  RETURN v_repaired;
END;
$$;

REVOKE ALL ON FUNCTION public.repair_stranded_online_booking_ledgers() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.repair_stranded_online_booking_ledgers() TO service_role;

CREATE OR REPLACE FUNCTION public.repair_cash_residual_earnings_shortfall()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row RECORD;
  v_missing numeric(12, 2);
  v_repaired int := 0;
  v_tenant_id uuid;
  v_currency text;
BEGIN
  FOR v_row IN
    SELECT
      bp.id AS payment_id,
      bp.booking_id,
      bp.amount AS payment_amount,
      bp.created_at AS payment_created_at,
      b.provider_id,
      b.tenant_id,
      b.currency,
      b.booking_number,
      b.commission_percentage_snapshot,
      COALESCE((
        SELECT SUM(ft.net)
        FROM public.finance_transactions ft
        WHERE ft.source_payment_id = bp.id
          AND ft.transaction_type = 'provider_earnings'
          AND ft.source_refund_id IS NULL
      ), 0) AS posted_earnings
    FROM public.booking_payments bp
    JOIN public.bookings b ON b.id = bp.booking_id
    WHERE bp.payment_provider IN ('cash', 'manual', 'yoco', 'paycloud', 'bank_transfer', 'other')
      AND bp.status IN ('completed', 'refunded', 'partially_refunded')
      AND EXISTS (
        SELECT 1 FROM public.booking_payments earlier
        WHERE earlier.booking_id = bp.booking_id
          AND earlier.id <> bp.id
          AND earlier.status IN ('completed', 'refunded', 'partially_refunded')
          AND earlier.created_at < bp.created_at
      )
      AND EXISTS (
        SELECT 1 FROM public.finance_transactions ft
        WHERE ft.booking_id = bp.booking_id
          AND ft.transaction_type IN ('tip', 'travel_fee', 'platform_fee', 'service_fee')
          AND ft.source_refund_id IS NULL
          AND ft.created_at <= bp.created_at
      )
  LOOP
    -- Walk-in add-ons post walk_in_additional_charge, often without source_payment_id.
    -- A zero sourced provider_earnings row is not a residual shortfall.
    IF v_row.posted_earnings <= 0 THEN
      CONTINUE;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.finance_transactions ft
      WHERE ft.booking_id = v_row.booking_id
        AND ft.transaction_type = 'walk_in_additional_charge'
        AND ft.source_refund_id IS NULL
        AND ROUND(COALESCE(ft.net, 0), 2) = ROUND(v_row.payment_amount, 2)
    ) THEN
      CONTINUE;
    END IF;

    v_missing := ROUND(v_row.payment_amount - v_row.posted_earnings, 2);
    IF v_missing <= 0.009 THEN
      CONTINUE;
    END IF;

    v_tenant_id := COALESCE(
      v_row.tenant_id,
      (SELECT p.tenant_id FROM public.providers p WHERE p.id = v_row.provider_id),
      public.tenant_default_za_id()
    );
    IF COALESCE(
      v_row.commission_percentage_snapshot,
      public.resolve_provider_commission_percentage(v_row.provider_id, v_tenant_id),
      0
    ) <> 0 THEN
      CONTINUE;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.finance_transactions ft
      WHERE ft.source_payment_id = v_row.payment_id
        AND ft.transaction_type <> 'provider_earnings'
        AND ft.source_refund_id IS NULL
    ) THEN
      CONTINUE;
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.financial_period_locks l
      WHERE (l.tenant_id = v_tenant_id OR l.tenant_id IS NULL)
        AND v_row.payment_created_at::date BETWEEN l.period_start AND l.period_end
    ) THEN
      CONTINUE;
    END IF;

    v_currency := COALESCE(NULLIF(BTRIM(v_row.currency), ''), 'ZAR');

    -- Live unique index ux_finance_transactions_source_payment_per_type allows
    -- only one non-refund provider_earnings row per source_payment_id. The cash
    -- remainder already has that row, so the shortfall is added to it. Keeping
    -- source_payment_id also keeps the cash tender excluded from payout.
    UPDATE public.finance_transactions
    SET
      amount = ROUND(amount + v_missing, 2),
      net = ROUND(net + v_missing, 2),
      metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
        'repair', '10335_cash_residual_earnings',
        'residual_added', v_missing,
        'earnings_before', amount
      )
    WHERE source_payment_id = v_row.payment_id
      AND transaction_type = 'provider_earnings'
      AND source_refund_id IS NULL
      AND COALESCE(metadata->>'repair', '') <> '10335_cash_residual_earnings';

    IF NOT FOUND THEN
      RAISE EXCEPTION '10335 cash residual repair could not update sourced provider_earnings for payment %', v_row.payment_id;
    END IF;

    -- A later AUDIT-29-011 correction restored the same shortfall as a positive
    -- provider_earnings refund component. Offset that correction so cash refund
    -- totals still equal the customer refund and provider net stays unchanged.
    IF EXISTS (
      SELECT 1
      FROM public.finance_transactions ft
      WHERE ft.booking_id = v_row.booking_id
        AND ft.transaction_type = 'refund'
        AND ft.refund_component = 'provider_earnings'
        AND ft.source_refund_id IS NULL
        AND ft.description ILIKE '%AUDIT-29-011%'
        AND ROUND(ft.net, 2) = v_missing
    ) AND NOT EXISTS (
      SELECT 1
      FROM public.finance_transactions ft
      WHERE ft.booking_id = v_row.booking_id
        AND ft.metadata->>'repair' = '10335_cash_residual_refund_offset'
    ) THEN
      INSERT INTO public.finance_transactions (
        tenant_id, booking_id, provider_id, source_payment_id,
        refund_component, transaction_type, amount, fees, commission, net, currency,
        description, metadata, created_at
      ) VALUES (
        v_tenant_id, v_row.booking_id, v_row.provider_id, v_row.payment_id,
        'provider_earnings', 'refund', v_missing, 0, 0, -v_missing, v_currency,
        'Cash residual refund offset for booking ' || COALESCE(v_row.booking_number, v_row.booking_id::text),
        jsonb_build_object('repair', '10335_cash_residual_refund_offset'),
        NOW()
      );
    END IF;

    v_repaired := v_repaired + 1;
  END LOOP;

  RETURN v_repaired;
END;
$$;

REVOKE ALL ON FUNCTION public.repair_cash_residual_earnings_shortfall() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.repair_cash_residual_earnings_shortfall() TO service_role;

CREATE OR REPLACE FUNCTION public.catch_up_period_revenue_recognition()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_tenant RECORD;
  v_start timestamptz;
  v_day timestamptz;
  v_end timestamptz;
  v_rows int := 0;
  v_count int;
BEGIN
  v_end := date_trunc('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';

  FOR v_tenant IN
    SELECT id FROM public.tenants WHERE is_active IS TRUE
  LOOP
    SELECT MIN(
      COALESCE(
        CASE
          WHEN COALESCE(ft.metadata->>'term_start', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}'
            THEN (ft.metadata->>'term_start')::timestamptz
          ELSE NULL
        END,
        ft.created_at
      )
    )
    INTO v_start
    FROM public.finance_transactions ft
    WHERE ft.tenant_id = v_tenant.id
      AND ft.transaction_type = 'provider_subscription_payment'
      AND ft.net = 0;

    IF v_start IS NULL THEN
      CONTINUE;
    END IF;

    v_day := date_trunc('day', v_start AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
    WHILE v_day < v_end LOOP
      SELECT recognized_count INTO v_count
      FROM public.recognize_period_revenue(v_tenant.id, v_day, v_day + interval '1 day');
      v_rows := v_rows + COALESCE(v_count, 0);
      v_day := v_day + interval '1 day';
    END LOOP;
  END LOOP;

  RETURN v_rows;
END;
$$;

REVOKE ALL ON FUNCTION public.catch_up_period_revenue_recognition() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.catch_up_period_revenue_recognition() TO service_role;

CREATE OR REPLACE FUNCTION public._shadow_replay_finance_tx_row(p_row public.finance_transactions)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_entry_id         uuid;
  v_cash_acct        uuid;
  v_cash_hand_acct   uuid;
  v_payable_acct     uuid;
  v_platform_acct    uuid;
  v_refund_acct      uuid;
  v_tax_acct         uuid;
  v_tips_acct        uuid;
  v_cashback_acct    uuid;
  v_wallet_acct      uuid;
  v_gift_acct        uuid;
  v_loyalty_acct     uuid;
  v_membership_acct  uuid;
  v_subs_acct        uuid;
  v_ads_acct         uuid;
  v_marketing_acct   uuid;
  v_promo_contra     uuid;
  v_promo_expense    uuid;
  v_adjust_acct      uuid;
  v_gateway_acct     uuid;
  v_def_subs_acct    uuid;
  v_def_ads_acct     uuid;
  v_def_mkt_acct     uuid;
  v_suspense_acct    uuid;
  v_gross            numeric := COALESCE(p_row.amount, 0);
  v_fees             numeric := COALESCE(p_row.fees,   0);
  v_platform_fee     numeric := COALESCE(p_row.net,    0);
  v_currency         text    := COALESCE(p_row.currency, 'ZAR');
  v_vat_source       text    := p_row.metadata->>'vat_source';
  v_recognized_part  numeric;
  v_deferred_part    numeric;
  v_flag_tenant      uuid;
  v_refund_out       uuid;
  v_commission_amt   numeric;
BEGIN
  IF p_row.transaction_type IS NULL THEN RETURN; END IF;

  IF p_row.transaction_type = 'gift_card_liability_reduction' THEN RETURN; END IF;
  IF p_row.transaction_type = 'provider_earnings' THEN RETURN; END IF;
  IF p_row.transaction_type = 'membership_sale' AND COALESCE(v_gross, 0) = 0 THEN RETURN; END IF;

  -- Terminal commerce rows are posted by migration 762's dedicated function
  -- (the trigger wrapper routes them there; replays that call this function
  -- directly must not land them in suspense).
  IF p_row.transaction_type IN (
    'terminal_sale', 'terminal_rental', 'terminal_bundle_alloc', 'terminal_promotion'
  ) THEN
    PERFORM public._shadow_replay_terminal_commerce_row(p_row);
    RETURN;
  END IF;

  SELECT id INTO v_cash_acct       FROM public.gl_accounts WHERE code = '1000';
  SELECT id INTO v_cash_hand_acct  FROM public.gl_accounts WHERE code = '1100';
  SELECT id INTO v_payable_acct    FROM public.gl_accounts WHERE code = '2000';
  SELECT id INTO v_tax_acct        FROM public.gl_accounts WHERE code = '2100';
  SELECT id INTO v_tips_acct       FROM public.gl_accounts WHERE code = '2200';
  SELECT id INTO v_cashback_acct   FROM public.gl_accounts WHERE code = '2210';
  SELECT id INTO v_wallet_acct     FROM public.gl_accounts WHERE code = '2300';
  SELECT id INTO v_gift_acct       FROM public.gl_accounts WHERE code = '2400';
  SELECT id INTO v_loyalty_acct    FROM public.gl_accounts WHERE code = '2500';
  SELECT id INTO v_membership_acct FROM public.gl_accounts WHERE code = '2600';
  SELECT id INTO v_def_subs_acct   FROM public.gl_accounts WHERE code = '2810';
  SELECT id INTO v_def_ads_acct    FROM public.gl_accounts WHERE code = '2820';
  SELECT id INTO v_def_mkt_acct    FROM public.gl_accounts WHERE code = '2830';
  SELECT id INTO v_platform_acct   FROM public.gl_accounts WHERE code = '3000';
  SELECT id INTO v_subs_acct       FROM public.gl_accounts WHERE code = '3100';
  SELECT id INTO v_ads_acct        FROM public.gl_accounts WHERE code = '3300';
  SELECT id INTO v_marketing_acct  FROM public.gl_accounts WHERE code = '3400';
  SELECT id INTO v_promo_contra    FROM public.gl_accounts WHERE code = '3500';
  SELECT id INTO v_adjust_acct     FROM public.gl_accounts WHERE code = '3900';
  SELECT id INTO v_refund_acct     FROM public.gl_accounts WHERE code = '4100';
  SELECT id INTO v_gateway_acct    FROM public.gl_accounts WHERE code = '4000';
  SELECT id INTO v_promo_expense   FROM public.gl_accounts WHERE code = '5100';
  SELECT id INTO v_suspense_acct   FROM public.gl_accounts WHERE code = '9999';

  INSERT INTO public.journal_entries (
    tenant_id, provider_id, booking_id, payment_id, refund_id,
    source, external_ref, description,
    posted_at, reporting_currency, created_by
  ) VALUES (
    p_row.tenant_id,
    p_row.provider_id,
    p_row.booking_id,
    p_row.source_payment_id,
    p_row.source_refund_id,
    'finance_transactions',
    p_row.id::text,
    p_row.transaction_type,
    COALESCE(p_row.created_at, now()),
    v_currency,
    'shadow-replay'
  ) RETURNING id INTO v_entry_id;

  -- ── Unmapped types: suspense + reconciliation flag (never silently skipped) ──
  IF p_row.transaction_type NOT IN (
    'payment', 'additional_charge_payment', 'platform_fee',
    'refund', 'provider_refund',
    'tip', 'cashback', 'tax', 'travel_fee', 'cancellation_fee', 'service_fee',
    'payout', 'payout_transfer_fee',
    'wallet_payment', 'wallet_topup',
    'gift_card_payment', 'gift_card_sale', 'gift_card_redemption', 'gift_card_breakage',
    'loyalty_redemption',
    'promotion_discount', 'membership_discount', 'manual_adjustment',
    'walk_in_additional_charge',
    'membership_sale', 'membership_recognition', 'membership_provider_earnings',
    'provider_subscription_payment', 'subscription_recognition', 'provider_subscription_refund',
    'provider_ads_payment', 'ads_recognition', 'provider_ads_refund',
    'provider_marketing_credit_topup', 'marketing_credit_recognition', 'provider_marketing_credit_refund'
  ) THEN
    -- Balanced DR/CR on 9999 so the entry exists (reconciliation view sees a
    -- journal for every finance row) and the amount is visible on the suspense
    -- account's activity without guessing which real account it belongs to.
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_suspense_acct, 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
      (v_entry_id, v_suspense_acct, 'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);

    v_flag_tenant := p_row.tenant_id;
    IF v_flag_tenant IS NULL AND p_row.provider_id IS NOT NULL THEN
      SELECT tenant_id INTO v_flag_tenant FROM public.providers WHERE id = p_row.provider_id;
    END IF;

    IF v_flag_tenant IS NOT NULL THEN
      BEGIN
        INSERT INTO public.reconciliation_exceptions (
          tenant_id, currency, psp, source, external_id, internal_id, amount,
          status, mismatch_reason, metadata
        )
        SELECT
          v_flag_tenant, v_currency, 'internal', 'ledger', p_row.id::text, p_row.id, p_row.amount,
          'open', 'unmapped_transaction_type',
          jsonb_build_object(
            'transaction_type', p_row.transaction_type,
            'journal_entry_id', v_entry_id,
            'gl_account', '9999',
            'provider_id', p_row.provider_id,
            'booking_id', p_row.booking_id
          )
        WHERE NOT EXISTS (
          SELECT 1 FROM public.reconciliation_exceptions re
          WHERE re.internal_id = p_row.id
            AND re.mismatch_reason = 'unmapped_transaction_type'
        );
      EXCEPTION WHEN OTHERS THEN
        RAISE WARNING 'shadow_post_finance_transaction: could not flag reconciliation exception for % (%)', p_row.id, SQLERRM;
      END;
    END IF;

    RAISE WARNING 'shadow_post_finance_transaction: unmapped transaction_type % posted to suspense 9999 (finance_tx %)', p_row.transaction_type, p_row.id;
    RETURN;
  END IF;

  IF p_row.transaction_type IN ('payment', 'additional_charge_payment') THEN
    -- Product payment.amount is already the provider gross (order total minus the
    -- platform fee, VAT still inside). The platform fee is its own row. Treating
    -- payment.net as that fee again would book the fee twice and understate payable.
    -- Booking payment.amount is the commission base. Gateway fees are charged on
    -- the full Paystack collection, which can exceed that base when tip and travel
    -- dominate. journal_lines rejects a negative cash debit, so fees above the
    -- payment-row amount credit cash for the excess and stay balanced.
    IF p_row.product_order_id IS NOT NULL AND p_row.transaction_type = 'payment' THEN
      IF v_fees > v_gross THEN
        INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
          (v_entry_id, v_cash_acct,    'credit', v_fees - v_gross, v_currency, v_fees - v_gross, v_currency),
          (v_entry_id, v_payable_acct, 'credit', v_gross,          v_currency, v_gross,          v_currency);
      ELSE
        INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
          (v_entry_id, v_cash_acct,    'debit',  v_gross - v_fees, v_currency, v_gross - v_fees, v_currency),
          (v_entry_id, v_payable_acct, 'credit', v_gross,          v_currency, v_gross,          v_currency);
      END IF;
      IF v_fees > 0 THEN
        INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
          (v_entry_id, v_gateway_acct, 'debit', v_fees, v_currency, v_fees, v_currency);
      END IF;
    ELSE
      IF v_fees > v_gross THEN
        INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
          (v_entry_id, v_cash_acct,     'credit', v_fees - v_gross,           v_currency, v_fees - v_gross,           v_currency),
          (v_entry_id, v_platform_acct, 'credit', v_platform_fee,             v_currency, v_platform_fee,             v_currency),
          (v_entry_id, v_payable_acct,  'credit', v_gross - v_platform_fee,   v_currency, v_gross - v_platform_fee,   v_currency);
      ELSE
        INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
          (v_entry_id, v_cash_acct,     'debit',  v_gross - v_fees,           v_currency, v_gross - v_fees,           v_currency),
          (v_entry_id, v_platform_acct, 'credit', v_platform_fee,             v_currency, v_platform_fee,             v_currency),
          (v_entry_id, v_payable_acct,  'credit', v_gross - v_platform_fee,   v_currency, v_gross - v_platform_fee,   v_currency);
      END IF;
      IF v_fees > 0 THEN
        INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
          (v_entry_id, v_gateway_acct, 'debit', v_fees, v_currency, v_fees, v_currency);
      END IF;
    END IF;

  ELSIF p_row.transaction_type = 'platform_fee' THEN
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_cash_acct,     'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
      (v_entry_id, v_platform_acct, 'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);

  ELSIF p_row.transaction_type IN ('refund', 'provider_refund') THEN
  v_refund_out := public._shadow_refund_outflow_account_id(p_row, v_wallet_acct, v_cash_acct);
    IF p_row.refund_component = 'gift_card_liability_reduction' THEN
      DELETE FROM public.journal_entries WHERE id = v_entry_id;
      RETURN;
    ELSIF p_row.refund_component = 'wallet_payment' THEN
      IF public._booking_payment_includes_wallet_tender(p_row.booking_id) THEN
        INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
          (v_entry_id, v_cash_acct,    'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
          (v_entry_id, v_wallet_acct,  'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);
      ELSE
        INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
          (v_entry_id, v_payable_acct, 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
          (v_entry_id, v_wallet_acct,  'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);
      END IF;
    ELSIF p_row.refund_component = 'gift_card_payment' THEN
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, v_payable_acct, 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
        (v_entry_id, v_gift_acct,    'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);
    ELSIF p_row.refund_component = 'cashback' THEN
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, COALESCE(v_cash_hand_acct, v_cash_acct), 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
        (v_entry_id, COALESCE(v_cashback_acct, v_cash_hand_acct), 'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);
    ELSIF p_row.refund_component IN ('promotion_discount', 'membership_discount', 'loyalty_redemption') THEN
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, v_promo_expense, 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
        (v_entry_id, v_promo_contra,  'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);
    ELSIF p_row.refund_component IN ('platform_fee', 'service_fee') THEN
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, v_platform_acct, 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
        (v_entry_id, v_refund_out,    'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);
    ELSIF p_row.refund_component IN ('payment', 'additional_charge_payment') THEN
      v_commission_amt := abs(COALESCE(p_row.commission, p_row.net, 0));
      IF v_commission_amt > 0 THEN
        INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
          (v_entry_id, v_platform_acct, 'debit',  v_commission_amt, v_currency, v_commission_amt, v_currency),
          (v_entry_id, v_refund_out,    'credit', v_commission_amt, v_currency, v_commission_amt, v_currency);
      END IF;
    ELSIF p_row.refund_component = 'tip' THEN
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, v_tips_acct, 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
        (v_entry_id, v_refund_out, 'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);
    ELSIF p_row.refund_component = 'tax' THEN
      IF COALESCE((p_row.metadata->>'vat_held_for_provider_amount')::numeric, 0) > 0
         OR COALESCE((p_row.metadata->>'vat_held_for_provider')::boolean, false) THEN
        INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
          (v_entry_id, v_payable_acct, 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
          (v_entry_id, v_refund_out,   'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);
      ELSE
        INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
          (v_entry_id, v_tax_acct,  'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
          (v_entry_id, v_refund_out, 'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);
      END IF;
    ELSIF p_row.refund_component IN ('travel_fee', 'cancellation_fee', 'provider_earnings', 'walk_in_additional_charge') THEN
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, v_payable_acct, 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
        (v_entry_id, v_refund_out,   'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);
    ELSE
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, v_payable_acct, 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
        (v_entry_id, v_refund_out,   'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);
    END IF;

  ELSIF p_row.transaction_type = 'cashback' THEN
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, COALESCE(v_cashback_acct, v_cash_hand_acct), 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
      (v_entry_id, COALESCE(v_cash_hand_acct, v_cash_acct), 'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);

  ELSIF p_row.transaction_type = 'tip' THEN
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_cash_acct, 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
      (v_entry_id, v_tips_acct, 'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);

  ELSIF p_row.transaction_type = 'tax' THEN
    -- Subscription VAT leg (provider-subscription-payment.ts): the payment row
    -- credits deferred 2810 for the VAT-inclusive gross and the recognizer
    -- releases that gross into 3100 over the term. The VAT leg therefore
    -- reclasses the VAT portion out of subscription revenue into tax payable
    -- (no cash movement — the cash was already debited by the payment row).
    IF v_vat_source = 'provider_subscription_payment' THEN
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, v_subs_acct, 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
        (v_entry_id, v_tax_acct,  'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);
    ELSIF v_vat_source = 'provider_subscription_refund' THEN
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, v_tax_acct,  'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
        (v_entry_id, v_subs_acct, 'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);
    ELSIF v_vat_source = 'product_order' THEN
      -- Product payment.amount already includes this VAT. The payment shadow
      -- credits provider payable for (amount - platform fee), so a second
      -- payable credit here would pay the VAT twice.
      DELETE FROM public.journal_entries WHERE id = v_entry_id;
      RETURN;
    ELSIF COALESCE((p_row.metadata->>'vat_held_for_provider')::boolean, false) THEN
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, v_cash_acct,    'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
        (v_entry_id, v_payable_acct, 'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);
    ELSE
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, v_cash_acct, 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
        (v_entry_id, v_tax_acct,  'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);
    END IF;

  ELSIF p_row.transaction_type = 'service_fee' THEN
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_cash_acct,     'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
      (v_entry_id, v_platform_acct, 'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);

  ELSIF p_row.transaction_type IN ('travel_fee', 'cancellation_fee') THEN
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_cash_acct,    'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
      (v_entry_id, v_payable_acct, 'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);

  ELSIF p_row.transaction_type = 'payout' THEN
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_payable_acct, 'debit',  abs(v_gross),          v_currency, abs(v_gross),          v_currency),
      (v_entry_id, v_cash_acct,    'credit', abs(v_gross) - v_fees, v_currency, abs(v_gross) - v_fees, v_currency);
    IF v_fees > 0 THEN
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, v_gateway_acct, 'credit', v_fees, v_currency, v_fees, v_currency);
    END IF;

  ELSIF p_row.transaction_type = 'payout_transfer_fee' THEN
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_gateway_acct, 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
      (v_entry_id, v_cash_acct,    'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);

  ELSIF p_row.transaction_type = 'wallet_topup' THEN
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_cash_acct,   'debit',  abs(v_gross) - v_fees, v_currency, abs(v_gross) - v_fees, v_currency),
      (v_entry_id, v_wallet_acct, 'credit', abs(v_gross),          v_currency, abs(v_gross),          v_currency);
    IF v_fees > 0 THEN
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, v_gateway_acct, 'debit', v_fees, v_currency, v_fees, v_currency);
    END IF;

  ELSIF p_row.transaction_type = 'wallet_payment' THEN
    IF public._booking_payment_includes_wallet_tender(p_row.booking_id) THEN
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, v_wallet_acct, 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
        (v_entry_id, v_cash_acct,   'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);
    ELSE
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, v_wallet_acct,  'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
        (v_entry_id, v_payable_acct, 'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);
    END IF;

  ELSIF p_row.transaction_type = 'gift_card_payment' THEN
    IF public._booking_payment_includes_wallet_tender(p_row.booking_id) THEN
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, v_gift_acct, 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
        (v_entry_id, v_cash_acct, 'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);
    ELSE
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, v_gift_acct,    'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
        (v_entry_id, v_payable_acct, 'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);
    END IF;

  ELSIF p_row.transaction_type IN ('promotion_discount', 'membership_discount') THEN
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_promo_expense, 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
      (v_entry_id, v_promo_contra,  'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);

  ELSIF p_row.transaction_type = 'loyalty_redemption' THEN
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_loyalty_acct, 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
      (v_entry_id, v_promo_contra, 'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);

  ELSIF p_row.transaction_type = 'manual_adjustment' THEN
    IF v_gross >= 0 THEN
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, v_cash_acct,   'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
        (v_entry_id, v_adjust_acct, 'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);
    ELSE
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, v_adjust_acct, 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
        (v_entry_id, v_cash_acct,   'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);
    END IF;

  ELSIF p_row.transaction_type = 'walk_in_additional_charge' THEN
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_cash_hand_acct, 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
      (v_entry_id, v_payable_acct,   'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);

  ELSIF p_row.transaction_type = 'gift_card_sale' THEN
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_cash_acct, 'debit',  abs(v_gross) - v_fees, v_currency, abs(v_gross) - v_fees, v_currency),
      (v_entry_id, v_gift_acct, 'credit', abs(v_gross),          v_currency, abs(v_gross),          v_currency);
    IF v_fees > 0 THEN
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, v_gateway_acct, 'debit', v_fees, v_currency, v_fees, v_currency);
    END IF;

  ELSIF p_row.transaction_type = 'gift_card_redemption' THEN
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_gift_acct,    'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
      (v_entry_id, v_payable_acct, 'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);

  ELSIF p_row.transaction_type = 'gift_card_breakage' THEN
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_gift_acct,     'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
      (v_entry_id, v_platform_acct, 'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);

  ELSIF p_row.transaction_type = 'membership_sale' THEN
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_cash_acct,       'debit',  abs(v_gross) - v_fees, v_currency, abs(v_gross) - v_fees, v_currency),
      (v_entry_id, v_membership_acct, 'credit', abs(v_gross),          v_currency, abs(v_gross),          v_currency);
    IF v_fees > 0 THEN
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, v_gateway_acct, 'debit', v_fees, v_currency, v_fees, v_currency);
    END IF;

  ELSIF p_row.transaction_type = 'membership_recognition' THEN
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_membership_acct, 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
      (v_entry_id, v_payable_acct,    'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);

  ELSIF p_row.transaction_type = 'membership_provider_earnings' THEN
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_membership_acct, 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
      (v_entry_id, v_payable_acct,    'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);

  ELSIF p_row.transaction_type = 'provider_subscription_payment' THEN
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_cash_acct,     'debit',  abs(v_gross) - v_fees, v_currency, abs(v_gross) - v_fees, v_currency),
      (v_entry_id, v_def_subs_acct, 'credit', abs(v_gross),          v_currency, abs(v_gross),          v_currency);
    IF v_fees > 0 THEN
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, v_gateway_acct, 'debit', v_fees, v_currency, v_fees, v_currency);
    END IF;

  ELSIF p_row.transaction_type = 'subscription_recognition' THEN
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_def_subs_acct, 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
      (v_entry_id, v_subs_acct,     'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);

  ELSIF p_row.transaction_type = 'provider_subscription_refund' THEN
    -- Component split (provider-subscription-payment.ts writes
    -- metadata.deferred_reversed / metadata.recognized_reversed):
    --   DR 2810 deferred   for the not-yet-recognized remainder
    --   DR 3100 revenue    for the portion already released by the recognizer
    --   CR 1000 cash       for the full refund
    -- Legacy rows without the split metadata reverse everything from deferred.
    v_recognized_part := LEAST(
      abs(v_gross),
      GREATEST(COALESCE(public._ledger_meta_numeric(p_row.metadata, 'recognized_reversed'), 0), 0)
    );
    v_deferred_part := abs(v_gross) - v_recognized_part;
    IF v_deferred_part > 0 THEN
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, v_def_subs_acct, 'debit', v_deferred_part, v_currency, v_deferred_part, v_currency);
    END IF;
    IF v_recognized_part > 0 THEN
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, v_subs_acct, 'debit', v_recognized_part, v_currency, v_recognized_part, v_currency);
    END IF;
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_cash_acct, 'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);

  ELSIF p_row.transaction_type = 'provider_ads_payment' THEN
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_cash_acct,    'debit',  abs(v_gross) - v_fees, v_currency, abs(v_gross) - v_fees, v_currency),
      (v_entry_id, v_def_ads_acct, 'credit', abs(v_gross),          v_currency, abs(v_gross),          v_currency);
    IF v_fees > 0 THEN
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, v_gateway_acct, 'debit', v_fees, v_currency, v_fees, v_currency);
    END IF;

  ELSIF p_row.transaction_type = 'ads_recognition' THEN
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_def_ads_acct, 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
      (v_entry_id, v_ads_acct,     'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);

  ELSIF p_row.transaction_type = 'provider_ads_refund' THEN
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_def_ads_acct, 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
      (v_entry_id, v_cash_acct,    'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);

  ELSIF p_row.transaction_type = 'provider_marketing_credit_topup' THEN
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_cash_acct,    'debit',  abs(v_gross) - v_fees, v_currency, abs(v_gross) - v_fees, v_currency),
      (v_entry_id, v_def_mkt_acct, 'credit', abs(v_gross),          v_currency, abs(v_gross),          v_currency);
    IF v_fees > 0 THEN
      INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
        (v_entry_id, v_gateway_acct, 'debit', v_fees, v_currency, v_fees, v_currency);
    END IF;

  ELSIF p_row.transaction_type = 'marketing_credit_recognition' THEN
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_def_mkt_acct,   'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
      (v_entry_id, v_marketing_acct, 'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);

  ELSIF p_row.transaction_type = 'provider_marketing_credit_refund' THEN
    INSERT INTO public.journal_lines (entry_id, account_id, side, raw_amount, raw_currency, reporting_amount, reporting_currency) VALUES
      (v_entry_id, v_def_mkt_acct, 'debit',  abs(v_gross), v_currency, abs(v_gross), v_currency),
      (v_entry_id, v_cash_acct,    'credit', abs(v_gross), v_currency, abs(v_gross), v_currency);
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public._shadow_replay_finance_tx_row(public.finance_transactions) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public._shadow_replay_finance_tx_row(public.finance_transactions) TO service_role;

SELECT public.repair_stranded_online_booking_ledgers();
SELECT public.repair_cash_residual_earnings_shortfall();
SELECT public.catch_up_period_revenue_recognition();
