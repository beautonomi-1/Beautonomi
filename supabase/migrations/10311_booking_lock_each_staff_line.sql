-- =============================================================================
-- 10311_booking_lock_each_staff_line.sql
-- The insert transaction locked only the first service's stylist, and it
-- locked that person until the appointment end. A later stylist on the same
-- booking was not locked, and a stylist with two services was marked busy
-- through the gap between them. Lock each assigned line for that line plus
-- its offering buffer. Lines on the same visit may overlap: one stylist can
-- process color, move between braids, or take a group. A longer hold locks
-- only the tail after a sole stylist's last service. When the booking payload
-- sets allow_double_booking, an existing appointment does not reject the insert.
-- =============================================================================

CREATE OR REPLACE FUNCTION public.create_booking_with_locking(
  p_booking_data JSONB,
  p_booking_services JSONB[],
  p_staff_id UUID DEFAULT NULL,
  p_start_at TIMESTAMP WITH TIME ZONE DEFAULT NULL,
  p_end_at TIMESTAMP WITH TIME ZONE DEFAULT NULL,
  p_entitlement_id UUID DEFAULT NULL,
  p_entitlement_customer_id UUID DEFAULT NULL,
  p_resource_ids UUID[] DEFAULT NULL,
  p_resource_start_at TIMESTAMP WITH TIME ZONE DEFAULT NULL,
  p_resource_end_at TIMESTAMP WITH TIME ZONE DEFAULT NULL
)
RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, extensions, pg_temp
AS $booking_rpc$
DECLARE
  v_booking_id      UUID;
  v_provider_id     UUID;
  v_active_staff    INTEGER;
  v_service         JSONB;
  v_conflict_count  INTEGER;
  v_redeemed        BOOLEAN;
  v_resource_id     UUID;
  v_res_overlap     INTEGER;
  v_res_capacity    INTEGER;
  v_line_staff      UUID;
  v_line_start      TIMESTAMP WITH TIME ZONE;
  v_line_end        TIMESTAMP WITH TIME ZONE;
  v_line_buffer     INTEGER;
  v_line_processing INTEGER := 0;
  v_line_finishing  INTEGER := 0;
  v_other_staff     BOOLEAN := false;
  v_primary_latest_end TIMESTAMP WITH TIME ZONE;
  v_allow_overlap   BOOLEAN := false;
BEGIN
  v_provider_id := (p_booking_data->>'provider_id')::UUID;
  v_allow_overlap := lower(COALESCE(p_booking_data->>'allow_double_booking', '')) IN ('true', 't', '1');

  IF p_start_at IS NOT NULL AND p_end_at IS NOT NULL THEN
    PERFORM public.lock_staff_schedule(p_staff_id, v_provider_id);

    IF p_booking_services IS NOT NULL THEN
      FOREACH v_service IN ARRAY p_booking_services
      LOOP
        v_line_staff := NULLIF(v_service->>'staff_id', 'null')::UUID;
        v_line_start := NULLIF(v_service->>'scheduled_start_at', 'null')::TIMESTAMP WITH TIME ZONE;
        v_line_end := NULLIF(v_service->>'scheduled_end_at', 'null')::TIMESTAMP WITH TIME ZONE;
        IF v_line_staff IS NULL OR v_line_start IS NULL OR v_line_end IS NULL THEN
          CONTINUE;
        END IF;
        IF p_staff_id IS NULL OR v_line_staff IS DISTINCT FROM p_staff_id THEN
          v_other_staff := true;
        END IF;
        PERFORM public.lock_staff_schedule(v_line_staff, v_provider_id);
        SELECT
          COALESCE(ps.buffer_minutes_override, o.buffer_minutes, 0),
          COALESCE(ps.processing_minutes_override, o.processing_minutes, 0),
          COALESCE(ps.finishing_minutes_override, o.finishing_minutes, 0)
        INTO v_line_buffer, v_line_processing, v_line_finishing
        FROM public.offerings o
        LEFT JOIN public.provider_staff ps ON ps.id = v_line_staff
        WHERE o.id = NULLIF(v_service->>'offering_id', 'null')::UUID;
        v_line_buffer := COALESCE(v_line_buffer, 0);
        v_line_processing := COALESCE(v_line_processing, 0);
        v_line_finishing := COALESCE(v_line_finishing, 0);
        v_line_end := v_line_end + make_interval(mins => v_line_buffer);
        IF p_staff_id IS NOT NULL AND v_line_staff = p_staff_id
           AND (v_primary_latest_end IS NULL OR v_line_end > v_primary_latest_end) THEN
          v_primary_latest_end := v_line_end;
        END IF;
        -- Hands-on and buffer are busy. Processing is free. Finishing is busy again.
        SELECT COUNT(*) INTO v_conflict_count
        FROM (
          SELECT bs.id
          FROM public.booking_services bs
          INNER JOIN public.bookings b ON b.id = bs.booking_id
          INNER JOIN public.offerings o ON o.id = bs.offering_id
          LEFT JOIN public.provider_staff ps ON ps.id = bs.staff_id
          WHERE bs.staff_id = v_line_staff
            AND b.status NOT IN ('cancelled', 'no_show')
            AND bs.scheduled_start_at < v_line_end + make_interval(mins => v_line_processing + v_line_finishing)
            AND bs.scheduled_end_at > v_line_start - interval '24 hours'
            AND (
              (
                bs.scheduled_start_at < v_line_end
                AND bs.scheduled_end_at + make_interval(mins => COALESCE(ps.buffer_minutes_override, o.buffer_minutes, 0)) > v_line_start
              )
              OR (
                COALESCE(ps.finishing_minutes_override, o.finishing_minutes, 0) > 0
                AND bs.scheduled_end_at + make_interval(mins =>
                      COALESCE(ps.buffer_minutes_override, o.buffer_minutes, 0)
                      + COALESCE(ps.processing_minutes_override, o.processing_minutes, 0)) < v_line_end
                AND bs.scheduled_end_at + make_interval(mins =>
                      COALESCE(ps.buffer_minutes_override, o.buffer_minutes, 0)
                      + COALESCE(ps.processing_minutes_override, o.processing_minutes, 0)
                      + COALESCE(ps.finishing_minutes_override, o.finishing_minutes, 0)) > v_line_start
              )
              OR (
                v_line_finishing > 0
                AND bs.scheduled_start_at < v_line_end + make_interval(mins => v_line_processing + v_line_finishing)
                AND bs.scheduled_end_at + make_interval(mins => COALESCE(ps.buffer_minutes_override, o.buffer_minutes, 0))
                    > v_line_end + make_interval(mins => v_line_processing)
              )
              OR (
                v_line_finishing > 0
                AND COALESCE(ps.finishing_minutes_override, o.finishing_minutes, 0) > 0
                AND bs.scheduled_end_at + make_interval(mins =>
                      COALESCE(ps.buffer_minutes_override, o.buffer_minutes, 0)
                      + COALESCE(ps.processing_minutes_override, o.processing_minutes, 0))
                    < v_line_end + make_interval(mins => v_line_processing + v_line_finishing)
                AND bs.scheduled_end_at + make_interval(mins =>
                      COALESCE(ps.buffer_minutes_override, o.buffer_minutes, 0)
                      + COALESCE(ps.processing_minutes_override, o.processing_minutes, 0)
                      + COALESCE(ps.finishing_minutes_override, o.finishing_minutes, 0))
                    > v_line_end + make_interval(mins => v_line_processing)
              )
            )
          FOR UPDATE OF bs
        ) locked_lines;
        IF v_conflict_count > 0 AND NOT v_allow_overlap THEN
          RAISE EXCEPTION 'BOOKING_SLOT_CONFLICT: This time slot is no longer available. Please select another time.'
            USING ERRCODE = 'P0001';
        END IF;
      END LOOP;
    END IF;

    IF p_staff_id IS NOT NULL AND NOT v_other_staff AND v_primary_latest_end IS NOT NULL AND p_end_at > v_primary_latest_end THEN
      SELECT COUNT(*) INTO v_conflict_count
      FROM lock_booking_services_for_update(p_staff_id, v_primary_latest_end, p_end_at);

      IF v_conflict_count > 0 AND NOT v_allow_overlap THEN
        RAISE EXCEPTION 'BOOKING_SLOT_CONFLICT: This time slot is no longer available. Please select another time.'
          USING ERRCODE = 'P0001';
      END IF;
    ELSIF p_staff_id IS NOT NULL AND NOT v_other_staff AND v_primary_latest_end IS NULL THEN
      SELECT COUNT(*) INTO v_conflict_count
      FROM lock_booking_services_for_update(p_staff_id, p_start_at, p_end_at);

      IF v_conflict_count > 0 AND NOT v_allow_overlap THEN
        RAISE EXCEPTION 'BOOKING_SLOT_CONFLICT: This time slot is no longer available. Please select another time.'
          USING ERRCODE = 'P0001';
      END IF;
    ELSIF p_staff_id IS NULL AND NOT v_other_staff THEN
      SELECT COUNT(*)::INTEGER INTO v_active_staff
      FROM public.provider_staff ps
      WHERE ps.provider_id = v_provider_id
        AND COALESCE(ps.is_active, true) = true
        AND ps.deleted_at IS NULL;

      IF COALESCE(v_active_staff, 0) = 0 THEN
        SELECT COUNT(*) INTO v_conflict_count
        FROM public.booking_services bs
        INNER JOIN public.bookings b ON b.id = bs.booking_id
        WHERE b.provider_id = v_provider_id
          AND bs.staff_id IS NULL
          AND b.status NOT IN ('cancelled', 'no_show')
          AND bs.scheduled_start_at < p_end_at
          AND bs.scheduled_end_at > p_start_at;

        IF v_conflict_count > 0 AND NOT v_allow_overlap THEN
          RAISE EXCEPTION 'BOOKING_SLOT_CONFLICT: This time slot is no longer available. Please select another time.'
            USING ERRCODE = 'P0001';
        END IF;
      END IF;
    END IF;
  END IF;

  IF p_resource_ids IS NOT NULL AND p_resource_start_at IS NOT NULL AND p_resource_end_at IS NOT NULL THEN
    FOREACH v_resource_id IN ARRAY p_resource_ids
    LOOP
      SELECT COALESCE(capacity, 1) INTO v_res_capacity
      FROM resources
      WHERE id = v_resource_id;

      IF NOT FOUND THEN
        RAISE EXCEPTION 'RESOURCE_NOT_FOUND: Resource % does not exist.', v_resource_id
          USING ERRCODE = 'P0001';
      END IF;

      SELECT COUNT(*) INTO v_res_overlap
      FROM lock_booking_resources_for_update(v_resource_id, p_resource_start_at, p_resource_end_at);

      IF v_res_overlap >= v_res_capacity THEN
        RAISE EXCEPTION 'RESOURCE_CONFLICT: Required resource % is not available at this time (at capacity).', v_resource_id
          USING ERRCODE = 'P0001';
      END IF;
    END LOOP;
  END IF;

  INSERT INTO bookings (
    booking_number,
    customer_id,
    provider_id,
    status,
    location_type,
    location_id,
    scheduled_at,
    package_id,
    subtotal,
    travel_fee,
    service_fee_config_id,
    service_fee_percentage,
    service_fee_amount,
    service_fee_paid_by,
    tip_amount,
    tax_amount,
    tax_rate,
    tax_inclusive,
    provider_vat_number_snapshot,
    loyalty_discount_amount,
    platform_fee_percentage,
    platform_fee_amount,
    platform_fee_paid_by,
    tenant_id,
    booking_source,
    discount_amount,
    promotion_discount_amount,
    membership_discount_amount,
    total_amount,
    currency,
    payment_status,
    special_requests,
    loyalty_points_earned,
    promotion_id,
    membership_plan_id,
    address_line1,
    address_line2,
    address_city,
    address_state,
    address_country,
    address_postal_code,
    address_latitude,
    address_longitude,
    is_group_booking,
    gift_card_id,
    gift_card_amount,
    wallet_amount,
    customer_package_entitlement_id,
    deposit_required,
    deposit_percentage,
    deposit_amount,
    payment_option,
    hold_id,
    recurring_series_id
  )
  SELECT
    '',
    (p_booking_data->>'customer_id')::UUID,
    (p_booking_data->>'provider_id')::UUID,
    (p_booking_data->>'status')::booking_status,
    (p_booking_data->>'location_type')::location_type,
    NULLIF(p_booking_data->>'location_id', 'null')::UUID,
    (p_booking_data->>'scheduled_at')::TIMESTAMP WITH TIME ZONE,
    NULLIF(p_booking_data->>'package_id', 'null')::UUID,
    (p_booking_data->>'subtotal')::NUMERIC,
    COALESCE((p_booking_data->>'travel_fee')::NUMERIC, 0),
    NULLIF(p_booking_data->>'service_fee_config_id', 'null')::UUID,
    COALESCE((p_booking_data->>'service_fee_percentage')::NUMERIC, 0),
    COALESCE((p_booking_data->>'service_fee_amount')::NUMERIC, 0),
    COALESCE(p_booking_data->>'service_fee_paid_by', 'customer'),
    COALESCE((p_booking_data->>'tip_amount')::NUMERIC, 0),
    COALESCE((p_booking_data->>'tax_amount')::NUMERIC, 0),
    NULLIF(p_booking_data->>'tax_rate', 'null')::NUMERIC,
    COALESCE((p_booking_data->>'tax_inclusive')::BOOLEAN, true),
    NULLIF(p_booking_data->>'provider_vat_number_snapshot', 'null'),
    COALESCE((p_booking_data->>'loyalty_discount_amount')::NUMERIC, 0),
    COALESCE((p_booking_data->>'platform_fee_percentage')::NUMERIC, 0),
    COALESCE((p_booking_data->>'platform_fee_amount')::NUMERIC, 0),
    COALESCE(NULLIF(p_booking_data->>'platform_fee_paid_by', 'null'), 'customer'),
    COALESCE(
      NULLIF(p_booking_data->>'tenant_id', 'null')::UUID,
      (SELECT p.tenant_id FROM public.providers p WHERE p.id = v_provider_id)
    ),
    COALESCE(NULLIF(p_booking_data->>'booking_source', 'null'), 'online'),
    COALESCE((p_booking_data->>'discount_amount')::NUMERIC, 0),
    COALESCE((p_booking_data->>'promotion_discount_amount')::NUMERIC, 0),
    COALESCE((p_booking_data->>'membership_discount_amount')::NUMERIC, 0),
    (p_booking_data->>'total_amount')::NUMERIC,
    COALESCE(p_booking_data->>'currency', 'ZAR'),
    COALESCE(p_booking_data->>'payment_status', 'pending')::payment_status,
    NULLIF(p_booking_data->>'special_requests', 'null'),
    COALESCE((p_booking_data->>'loyalty_points_earned')::INTEGER, 0),
    NULLIF(p_booking_data->>'promotion_id', 'null')::UUID,
    NULLIF(p_booking_data->>'membership_plan_id', 'null')::UUID,
    NULLIF(p_booking_data->>'address_line1', 'null'),
    NULLIF(p_booking_data->>'address_line2', 'null'),
    NULLIF(p_booking_data->>'address_city', 'null'),
    NULLIF(p_booking_data->>'address_state', 'null'),
    NULLIF(p_booking_data->>'address_country', 'null'),
    NULLIF(p_booking_data->>'address_postal_code', 'null'),
    NULLIF(p_booking_data->>'address_latitude', 'null')::NUMERIC,
    NULLIF(p_booking_data->>'address_longitude', 'null')::NUMERIC,
    COALESCE((p_booking_data->>'is_group_booking')::BOOLEAN, false),
    NULLIF(p_booking_data->>'gift_card_id', 'null')::UUID,
    COALESCE((p_booking_data->>'gift_card_amount')::NUMERIC, 0),
    COALESCE((p_booking_data->>'wallet_amount')::NUMERIC, 0),
    p_entitlement_id,
    COALESCE((p_booking_data->>'deposit_required')::BOOLEAN, false),
    NULLIF(p_booking_data->>'deposit_percentage', 'null')::NUMERIC,
    NULLIF(p_booking_data->>'deposit_amount', 'null')::NUMERIC,
    COALESCE(p_booking_data->>'payment_option', 'full'),
    NULLIF(p_booking_data->>'hold_id', 'null')::UUID,
    NULLIF(p_booking_data->>'recurring_series_id', 'null')::UUID
  RETURNING id INTO v_booking_id;

  FOREACH v_service IN ARRAY p_booking_services
  LOOP
    INSERT INTO booking_services (
      booking_id,
      offering_id,
      staff_id,
      duration_minutes,
      price,
      currency,
      scheduled_start_at,
      scheduled_end_at,
      guest_name,
      group_participant_id
    )
    VALUES (
      v_booking_id,
      (v_service->>'offering_id')::UUID,
      NULLIF(v_service->>'staff_id', 'null')::UUID,
      (v_service->>'duration_minutes')::INTEGER,
      (v_service->>'price')::NUMERIC,
      v_service->>'currency',
      (v_service->>'scheduled_start_at')::TIMESTAMP WITH TIME ZONE,
      (v_service->>'scheduled_end_at')::TIMESTAMP WITH TIME ZONE,
      NULLIF(v_service->>'guest_name', 'null'),
      NULLIF(v_service->>'group_participant_id', 'null')::UUID
    );
  END LOOP;

  IF p_resource_ids IS NOT NULL AND p_resource_start_at IS NOT NULL AND p_resource_end_at IS NOT NULL THEN
    FOREACH v_resource_id IN ARRAY p_resource_ids
    LOOP
      INSERT INTO booking_resources (booking_id, resource_id, scheduled_start_at, scheduled_end_at)
      VALUES (v_booking_id, v_resource_id, p_resource_start_at, p_resource_end_at);
    END LOOP;
  END IF;

  IF p_entitlement_id IS NOT NULL THEN
    IF p_entitlement_customer_id IS NULL THEN
      RAISE EXCEPTION 'ENTITLEMENT_REDEEM_FAILED: Missing customer for entitlement redeem'
        USING ERRCODE = 'P0001';
    END IF;
    v_redeemed := public.redeem_customer_package_entitlement(p_entitlement_id, p_entitlement_customer_id);
    IF v_redeemed IS NOT TRUE THEN
      RAISE EXCEPTION 'ENTITLEMENT_REDEEM_FAILED: Could not redeem package session (no balance or invalid entitlement)'
        USING ERRCODE = 'P0001';
    END IF;
  END IF;

  RETURN v_booking_id;
END;
$booking_rpc$;


REVOKE ALL ON FUNCTION public.create_booking_with_locking(JSONB, JSONB[], UUID, TIMESTAMP WITH TIME ZONE, TIMESTAMP WITH TIME ZONE, UUID, UUID, UUID[], TIMESTAMP WITH TIME ZONE, TIMESTAMP WITH TIME ZONE) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_booking_with_locking(JSONB, JSONB[], UUID, TIMESTAMP WITH TIME ZONE, TIMESTAMP WITH TIME ZONE, UUID, UUID, UUID[], TIMESTAMP WITH TIME ZONE, TIMESTAMP WITH TIME ZONE) TO authenticated, service_role;
