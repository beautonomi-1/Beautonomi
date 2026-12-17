-- Close confirmed Security Advisor exposures.
-- Anon execute stays on helpers that RLS policies evaluate (is_superadmin and
-- the public booking/explore RPCs). Revoking those previously blanked the
-- logged-out site.

ALTER TABLE public.finance_integrity_repairs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_deleted_booking_services ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.currencies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_definition_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.apple_iap_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payroll_jurisdictions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payroll_rule_sets ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.finance_integrity_repairs FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.audit_deleted_booking_services FROM PUBLIC, anon, authenticated;
GRANT ALL ON TABLE public.finance_integrity_repairs TO service_role;
GRANT ALL ON TABLE public.audit_deleted_booking_services TO service_role;

-- Platform charges have no booking, so the booking-scoped finance policy does
-- not show them. The billing screen reads this view as the signed-in provider.
DROP POLICY IF EXISTS "Providers can view own platform billing" ON public.finance_transactions;
CREATE POLICY "Providers can view own platform billing"
  ON public.finance_transactions
  FOR SELECT
  TO authenticated
  USING (
    transaction_type IN (
      'provider_subscription_payment',
      'provider_ads_payment',
      'provider_marketing_credit_topup',
      'provider_marketing_credit_refund'
    )
    AND provider_id IS NOT NULL
    AND (
      public.auth_user_owns_provider(provider_id)
      OR EXISTS (
        SELECT 1
        FROM public.provider_staff ps
        WHERE ps.provider_id = finance_transactions.provider_id
          AND public.auth_user_is_staff_row(ps.id)
      )
    )
  );

ALTER VIEW public.provider_billing_activity SET (security_invoker = true);
REVOKE ALL ON TABLE public.provider_billing_activity FROM PUBLIC, anon;
GRANT SELECT ON TABLE public.provider_billing_activity TO authenticated, service_role;

-- Booking counts on the hottest list are not a public catalogue.
-- The home route reads these with the service role and falls back to a live query.
REVOKE ALL ON TABLE public.public_home_hottest FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.public_home_top_rated FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.public_home_hottest TO service_role;
GRANT SELECT ON TABLE public.public_home_top_rated TO service_role;

DO $$
DECLARE
  fn record;
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure AS ident
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'explore_saved_list'
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', fn.ident);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', fn.ident);
  END LOOP;
END $$;

DO $$
DECLARE
  fn record;
  names text[] := ARRAY[
    'is_qualifying_booking_status',
    'calculate_time_card_hours',
    'sync_provider_staff_legacy_commission_rates',
    'booking_status_transition_allowed',
    'lock_staff_schedule',
    'grc_activity_log_deny_mutate',
    'grc_document_version_approve_sod',
    'grc_evidence_review_sod',
    'grc_evidence_deny_update',
    'grc_deny_delete',
    'grc_append_only',
    'brand_prevent_mutation',
    'brand_touch_updated_at',
    'increment_booking_version',
    'get_default_permissions_for_role',
    'update_invoice_amount_paid',
    'update_provider_courier_credentials_updated_at',
    'validate_service_fee_calculation',
    'signup_metadata_role',
    'validate_booking_total',
    'list_online_booking_payments_missing_ledger',
    'list_integrity_deposit_tax_leak',
    'list_booking_payments_missing_provider_earnings',
    'list_integrity_overcharged_inclusive_bookings',
    'list_integrity_vat_debited_on_refunds',
    'list_integrity_orphan_payout_ledger_rows',
    'list_integrity_completed_payouts_without_ledger',
    'list_integrity_vat_settings_violations',
    'list_integrity_charged_vat_without_registration',
    'list_integrity_tax_rate_display_defects',
    'list_integrity_tax_rate_data_quality',
    'update_provider_client_last_visit',
    'trg_provider_client_last_visit_from_booking',
    'trg_provider_client_last_visit_from_booking_service',
    'get_receptionist_role_permissions',
    'create_staff_earnings_lines_on_finance_tx',
    '_ledger_meta_numeric',
    'wallet_credit_admin',
    'list_integrity_paid_wallet_topups_missing_ledger',
    'stamp_booking_completed_at',
    '_shadow_refund_outflow_account_id'
  ];
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure AS ident
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = ANY (names)
      AND (
        p.proconfig IS NULL
        OR NOT EXISTS (
          SELECT 1 FROM unnest(p.proconfig) cfg WHERE cfg LIKE 'search_path=%'
        )
      )
  LOOP
    EXECUTE format(
      'ALTER FUNCTION %s SET search_path = public, extensions, pg_temp',
      fn.ident
    );
  END LOOP;
END $$;

-- Anon must not call internal security-definer functions over the REST RPC
-- endpoint. Keep helpers that RLS policies and the public site actually run.
DO $$
DECLARE
  fn record;
  keep text[] := ARRAY[
    'is_superadmin',
    'reserve_gift_card_redemption',
    'check_point_in_platform_zones',
    'provider_slug_should_noindex',
    'explore_search_posts',
    'explore_match_posts'
  ];
BEGIN
  FOR fn IN
    SELECT p.oid::regprocedure AS ident, p.proname
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.prosecdef
      AND p.proname <> ALL (keep)
      AND p.proname NOT LIKE 'st\_%'
      AND NOT EXISTS (
        SELECT 1 FROM pg_trigger t WHERE t.tgfoid = p.oid
      )
      AND NOT EXISTS (
        SELECT 1
        FROM pg_policy pol
        WHERE coalesce(pg_get_expr(pol.polqual, pol.polrelid), '') ILIKE '%' || p.proname || '%'
           OR coalesce(pg_get_expr(pol.polwithcheck, pol.polrelid), '') ILIKE '%' || p.proname || '%'
      )
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM anon', fn.ident);
  END LOOP;
END $$;

DO $$
BEGIN
  IF to_regclass('public.spatial_ref_sys') IS NULL THEN
    RETURN;
  END IF;
  BEGIN
    EXECUTE 'ALTER TABLE public.spatial_ref_sys ENABLE ROW LEVEL SECURITY';
    EXECUTE 'DROP POLICY IF EXISTS spatial_ref_sys_public_read ON public.spatial_ref_sys';
    EXECUTE $policy$
      CREATE POLICY spatial_ref_sys_public_read
        ON public.spatial_ref_sys
        FOR SELECT
        TO anon, authenticated, service_role
        USING (true)
    $policy$;
  EXCEPTION
    WHEN OTHERS THEN
      RAISE NOTICE 'spatial_ref_sys stays owned by the platform: %', SQLERRM;
  END;
END $$;
