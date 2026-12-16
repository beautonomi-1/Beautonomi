# Owner actions (not automatable from repo)

- [ ] Enable leaked-password protection on **staging** and **production** ([HIBP_ENABLE.md](./HIBP_ENABLE.md)); keep min length **6**.
- [ ] Add `SUPABASE_ACCESS_TOKEN` to GitHub repository secrets for CI advisor gate.
- [ ] Enable 2FA on all accounts in [ACCESS_REVIEW.md](./ACCESS_REVIEW.md).
- [ ] Branch protection on `main`.
- [ ] Rotate service-role and payment/webhook secrets once (staging first).
- [ ] Confirm PITR and run test restore ([BACKUP_RESTORE.md](./BACKUP_RESTORE.md)).
- [ ] Book external penetration test after deploying Phase 2 (web, APIs, customer + provider apps).
- [ ] **Admin IP allowlist / origin lockdown:** Production puts Cloudflare in front of the origin (`cf-connecting-ip` is trusted). Requests that hit `*.vercel.app` or a custom domain **not** proxied through Cloudflare can spoof `x-forwarded-for`. Mitigate operationally (pick at least one): enable **Vercel Deployment Protection** on Preview and default `*.vercel.app` URLs; and/or add a **Vercel Firewall** rule allowing only [Cloudflare IP ranges](https://www.cloudflare.com/ips/) on production hostnames. Record the chosen approach here once applied.
- [ ] After 7 days of CSP reports, set `CSP_ENFORCE_NONCE=true` on staging, smoke-test, then production.
- [ ] **Turnstile (auth CAPTCHA):** Create Cloudflare Turnstile sites for `www` and the admin host. Set `TURNSTILE_SECRET_KEY` and `NEXT_PUBLIC_TURNSTILE_SITE_KEY` on Vercel (admin SPA build maps `NEXT_PUBLIC_*` → `VITE_*` via `apps/admin-web/vite.config.ts`).
- [ ] **Supabase Auth (direct anon-key sign-in):** In Dashboard → Auth → Rate limits / Attack protection: tighten password sign-in limits, enable CAPTCHA with the same Turnstile secret, and enable leaked-password protection ([HIBP_ENABLE.md](./HIBP_ENABLE.md)).
- [ ] **Production MFA / settings row check** (run in SQL editor before enabling IP allowlist):
  ```sql
  select id, tenant_id, is_active, updated_at, settings->'security'->'two_factor' tf
  from platform_settings where is_active order by updated_at desc;
  ```
  Expect exactly **one** active row with `tenant_id is null` and `tf.enabled = true`. After migration `10121`, sensitive security policy lives in `platform_security_settings` (service-role only).
- [ ] **Optional env hardening:** Set `ADMIN_MFA_ALWAYS=true` on production to ignore a DB toggle that disables MFA. Set `TRUST_CF_CONNECTING_IP=true` only after the Vercel firewall → Cloudflare IPs rule is live. Set `ADMIN_CSP_ENFORCE=true` on staging/production only after 7 days of admin CSP reports with no breakages.
- [ ] **Cloudflare Access (admin reachability):** Protect `admin.<domain>/*` and, on `www`, `/admin*` and `/api/admin*` with an email allowlist or IdP group. **Do not** put these behind Access (customers need them): `/api/auth/*`, `/auth/callback`, `/forgot-password`, `/account-settings/login-and-security/reset-password`. For automation (`scripts/audit/*`, CI), create an Access **service token** and send headers `CF-Access-Client-Id` and `CF-Access-Client-Secret` on requests to protected paths.
- [ ] **Admin IP allowlist:** After Phase 4 (`TRUST_CF_CONNECTING_IP`) and origin lockdown, populate `admin_ip_allowlist` on Admin → Security (or `ADMIN_IP_ALLOWLIST` env as break-glass). Ensure your current IP is in the list before saving.
- [ ] **Admin session TTL:** Set `admin_session_max_age` to **240** minutes on the Security page after validating staff workflows.
- [ ] Apply migration **`10121_platform_security_settings`** (and later **`10122`** to strip `security` from public `platform_settings` once the private table is verified in production).