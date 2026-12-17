-- AUDIT-29-011 / F2-06: production booking 36c11ac1-a988-4115-bf8d-549e02d57b4f
-- fully refunded but provider_earnings component nets to -19.22 (refund 65c95375 over-reversed PE).
-- See audit-workspace/09-forensic-AUDIT-29-011.md

DO $$
DECLARE
  v_booking_id UUID := '36c11ac1-a988-4115-bf8d-549e02d57b4f';
  v_marker TEXT := 'AUDIT-29-011 provider_earnings drift correction';
  v_b RECORD;
  v_residual NUMERIC(12, 2);
BEGIN
  SELECT b.tenant_id, b.provider_id INTO v_b
    FROM public.bookings b
   WHERE b.id = v_booking_id;

  IF v_b.tenant_id IS NULL THEN
    RAISE NOTICE '10317: booking % not found — skip', v_booking_id;
    RETURN;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.finance_transactions ft
     WHERE ft.booking_id = v_booking_id
       AND ft.description = v_marker
  ) THEN
    RAISE NOTICE '10317: correction already applied for %', v_booking_id;
    RETURN;
  END IF;

  SELECT COALESCE(SUM(ft.net), 0) INTO v_residual
    FROM public.finance_transactions ft
   WHERE ft.booking_id = v_booking_id
     AND COALESCE(ft.refund_component, ft.transaction_type) = 'provider_earnings';

  IF abs(v_residual) <= 0.004 THEN
    RAISE NOTICE '10317: provider_earnings already balanced (residual %)', v_residual;
    RETURN;
  END IF;

  IF v_residual >= 0 THEN
    RAISE NOTICE '10317: unexpected non-negative residual % — manual review', v_residual;
    RETURN;
  END IF;

  INSERT INTO public.finance_transactions (
    tenant_id,
    booking_id,
    provider_id,
    transaction_type,
    refund_component,
    amount,
    fees,
    commission,
    net,
    description,
    created_at
  ) VALUES (
    v_b.tenant_id,
    v_booking_id,
    v_b.provider_id,
    'refund',
    'provider_earnings',
    abs(v_residual),
    0,
    0,
    abs(v_residual),
    v_marker,
    NOW()
  );

  RAISE NOTICE '10317: posted provider_earnings correction % for booking %', abs(v_residual), v_booking_id;
END $$;