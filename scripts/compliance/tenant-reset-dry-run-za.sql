SELECT public.compliance_reset_tenant_transactions(
  (SELECT id FROM public.tenants WHERE slug = 'za'),
  true,
  true
) AS result;