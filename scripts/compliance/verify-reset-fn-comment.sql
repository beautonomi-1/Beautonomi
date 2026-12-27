SELECT obj_description(p.oid, 'pg_proc') AS fn_comment,
       length(pg_get_functiondef(p.oid)) AS body_len,
       md5(pg_get_functiondef(p.oid)) AS body_md5
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname = 'compliance_reset_tenant_transactions';