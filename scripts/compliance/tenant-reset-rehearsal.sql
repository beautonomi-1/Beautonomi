DO $rehearsal$
DECLARE r jsonb;
BEGIN
  r := public.compliance_reset_tenant_transactions(
    (SELECT id FROM public.tenants WHERE slug = 'za'), false, true);
  SET CONSTRAINTS ALL IMMEDIATE;
  RAISE EXCEPTION 'REHEARSAL OK, ROLLED BACK: %', r->'counts';
END
$rehearsal$;