-- Provider deposit holds (pending until deposit paid) and travel-fee override audit columns.

ALTER TABLE public.providers
  ADD COLUMN IF NOT EXISTS deposit_hold_hours integer NOT NULL DEFAULT 24
    CHECK (deposit_hold_hours BETWEEN 1 AND 168);

ALTER TABLE public.bookings
  ADD COLUMN IF NOT EXISTS deposit_due_at timestamptz,
  ADD COLUMN IF NOT EXISTS deposit_reminder_sent_at timestamptz,
  ADD COLUMN IF NOT EXISTS deposit_confirmed_at timestamptz,
  ADD COLUMN IF NOT EXISTS deposit_confirm_notified_at timestamptz,
  ADD COLUMN IF NOT EXISTS travel_fee_quoted numeric(10,2),
  ADD COLUMN IF NOT EXISTS travel_fee_override_reason text,
  ADD COLUMN IF NOT EXISTS service_area_override boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS service_area_override_reason text;

CREATE INDEX IF NOT EXISTS idx_bookings_deposit_hold_due
  ON public.bookings (deposit_due_at)
  WHERE status = 'pending' AND deposit_due_at IS NOT NULL;

ALTER TYPE public.notification_type ADD VALUE IF NOT EXISTS 'deposit_requested';
ALTER TYPE public.notification_type ADD VALUE IF NOT EXISTS 'deposit_reminder';

INSERT INTO public.notification_templates (
  tenant_id,
  key,
  title,
  body,
  channels,
  email_subject,
  email_body,
  variables,
  url,
  enabled,
  description
)
VALUES
  (
    NULL,
    'deposit_requested',
    'Deposit requested',
    'Pay {{deposit_amount}} by {{deposit_due_at}} to secure your appointment with {{provider_name}} on {{booking_date}} at {{booking_time}}. {{balance_after_deposit}} is due at the visit.',
    ARRAY['push', 'email']::TEXT[],
    'Deposit requested — {{booking_number}}',
    '<p>Please pay <strong>{{deposit_amount}}</strong> by {{deposit_due_at}} to secure your appointment with <strong>{{provider_name}}</strong> on {{booking_date}} at {{booking_time}}.</p><p>{{balance_after_deposit}} is due at the visit.</p>',
    ARRAY[
      'provider_name',
      'booking_date',
      'booking_time',
      'booking_number',
      'booking_id',
      'deposit_amount',
      'deposit_due_at',
      'balance_after_deposit'
    ]::TEXT[],
    '/bookings/{{booking_id}}/pay',
    true,
    'Customer deposit hold — payment requested before confirmation'
  ),
  (
    NULL,
    'deposit_reminder',
    'Deposit reminder',
    'Reminder: pay {{deposit_amount}} by {{deposit_due_at}} to keep your appointment with {{provider_name}}.',
    ARRAY['push', 'email']::TEXT[],
    'Deposit reminder — {{booking_number}}',
    '<p>Reminder: pay <strong>{{deposit_amount}}</strong> by {{deposit_due_at}} to keep your appointment with <strong>{{provider_name}}</strong>.</p>',
    ARRAY[
      'provider_name',
      'booking_date',
      'booking_time',
      'booking_number',
      'booking_id',
      'deposit_amount',
      'deposit_due_at'
    ]::TEXT[],
    '/bookings/{{booking_id}}/pay',
    true,
    'Customer deposit hold — reminder before deadline'
  )
ON CONFLICT (key) WHERE (tenant_id IS NULL) DO UPDATE SET
  enabled = true,
  channels = EXCLUDED.channels,
  title = COALESCE(NULLIF(EXCLUDED.title, ''), notification_templates.title),
  body = COALESCE(NULLIF(EXCLUDED.body, ''), notification_templates.body),
  email_subject = COALESCE(NULLIF(EXCLUDED.email_subject, ''), notification_templates.email_subject),
  email_body = COALESCE(NULLIF(EXCLUDED.email_body, ''), notification_templates.email_body),
  variables = EXCLUDED.variables,
  url = COALESCE(NULLIF(EXCLUDED.url, ''), notification_templates.url),
  updated_at = NOW();

-- Extend payment-status trigger: auto-confirm pending deposit holds when deposit is covered.
CREATE OR REPLACE FUNCTION update_booking_payment_status()
RETURNS TRIGGER AS $$
DECLARE
    v_booking_id UUID;
    v_total_paid NUMERIC;
    v_total_refunded NUMERIC;
    v_booking_total NUMERIC;
    v_deposit_amount NUMERIC;
    v_new_status TEXT;
    v_current_lifecycle_status TEXT;
BEGIN
    v_booking_id := COALESCE(NEW.booking_id, OLD.booking_id);

    SELECT total_amount, status::TEXT, COALESCE(deposit_amount, 0)
      INTO v_booking_total, v_current_lifecycle_status, v_deposit_amount
    FROM bookings
    WHERE id = v_booking_id;

    SELECT COALESCE(SUM(amount), 0) INTO v_total_paid
    FROM booking_payments
    WHERE booking_id = v_booking_id
      AND status::TEXT IN ('completed', 'partially_refunded');

    SELECT COALESCE(SUM(amount), 0) INTO v_total_refunded
    FROM booking_refunds
    WHERE booking_id = v_booking_id
      AND status::TEXT = 'completed';

    IF v_total_paid = 0 THEN
        v_new_status := 'pending';
    ELSIF v_total_refunded >= v_total_paid THEN
        v_new_status := 'refunded';
    ELSIF v_booking_total IS NOT NULL AND v_total_paid + 0.01 >= v_booking_total THEN
        IF v_total_refunded > 0 THEN
            v_new_status := 'partially_refunded';
        ELSE
            v_new_status := 'paid';
        END IF;
    ELSIF v_total_paid > 0 THEN
        v_new_status := 'partially_paid';
    ELSE
        v_new_status := 'pending';
    END IF;

    UPDATE bookings
    SET payment_status = v_new_status::payment_status,
        total_paid = v_total_paid,
        total_refunded = v_total_refunded
    WHERE id = v_booking_id;

    IF v_current_lifecycle_status = 'pending_payment'
       AND v_new_status IN ('paid', 'partially_paid', 'partially_refunded')
    THEN
        UPDATE bookings
           SET status = 'pending'::booking_status
         WHERE id = v_booking_id
           AND status = 'pending_payment'::booking_status;
    END IF;

  -- Deposit hold: when enough is paid to cover the deposit, confirm the booking.
    UPDATE bookings
       SET status = 'confirmed'::booking_status,
           confirmed_at = COALESCE(confirmed_at, now()),
           deposit_confirmed_at = now()
     WHERE id = v_booking_id
       AND status = 'pending'::booking_status
       AND deposit_due_at IS NOT NULL
       AND v_deposit_amount > 0
       AND (v_total_paid - v_total_refunded) + 0.01 >= v_deposit_amount;

    RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION update_booking_payment_status IS
  'Updates bookings.payment_status from booking_payments and refunds. Advances pending_payment to pending when payment clears; confirms pending deposit holds when deposit_amount is covered.';