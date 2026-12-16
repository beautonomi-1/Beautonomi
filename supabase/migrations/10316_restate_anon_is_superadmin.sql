-- 10313 revokes EXECUTE on SECURITY DEFINER functions from anon. is_superadmin
-- is kept there, but restate the grant explicitly: the superadmin policies on
-- public.users call it, and without it every logged-out read fails with 42501
-- (see 844).

DO $$
DECLARE
  rpc_name text;
  fn       record;
BEGIN
  FOREACH rpc_name IN ARRAY ARRAY['is_superadmin']
  LOOP
    FOR fn IN
      SELECT p.oid::regprocedure AS ident
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname = rpc_name
    LOOP
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO anon, authenticated', fn.ident);
    END LOOP;
  END LOOP;
END $$;

DO $$
BEGIN
  IF NOT (
    SELECT bool_or(has_function_privilege('anon', p.oid, 'EXECUTE'))
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'is_superadmin'
  ) THEN
    RAISE EXCEPTION 'anon lacks EXECUTE on public.is_superadmin';
  END IF;
END $$;
