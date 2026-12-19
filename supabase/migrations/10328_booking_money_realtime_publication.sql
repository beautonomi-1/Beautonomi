-- Booking detail screens (customer web, provider web, provider app) refetch the
-- statement when a refund or payment row changes. Neither table was in the
-- realtime publication, so those listeners never fired. Row delivery still
-- follows the existing SELECT policies (customer own booking, provider own
-- business, superadmin).

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    IF NOT EXISTS (
      SELECT 1
      FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = 'booking_refunds'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.booking_refunds;
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime'
        AND schemaname = 'public'
        AND tablename = 'booking_payments'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.booking_payments;
    END IF;
  END IF;
END $$;
