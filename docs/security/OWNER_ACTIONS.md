# Owner actions (not automatable from repo)

- [x] Leaked-password protection and password floor. Production `GET /api/public/config-bundle` on 2026-12-17 returned `prevent_leaked_passwords: true` and `minimum_password_length: 8` (not 6). Operator confirms the Supabase Auth dashboard toggle is on. Local `supabase/config.toml` still has minimum **6** for local dev only.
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

## Live check 2026-12-17

Checked from outside the repo. Operator states admin MFA, the admin IP allowlist, Upstash, Turnstile, and Cloudflare Access are already on. What the requests showed:

- `www.beautonomi.co.za` resolves to Vercel (`216.150.16.129`). Responses are `Server: Vercel` with no `cf-ray`. Cloudflare Access is not in front of that host.
- `https://admin.beautonomi.co.za/admin` is Vercel `DEPLOYMENT_NOT_FOUND`, not a Cloudflare Access login.
- `/admin`, `/admin/login`, and `/api/admin/security` returned **429 Vercel Security Checkpoint** before the app ran, so the admin IP allowlist (`IP_NOT_ALLOWED`) could not be observed.
- The CSP on the production config-bundle response does **not** allow `https://challenges.cloudflare.com`, so a Turnstile widget would be blocked on that deployment. The repo's `next.config.mjs` does allow that host; production has not picked that header up.
- Upstash and `ADMIN_MFA_ALWAYS` are server env. They are not visible on a public response.

### Staging (same day)

- `staging.beautonomi.com` resolves through Vercel DNS (`216.150.1.1`). Responses are `Server: Vercel` with no `cf-ray`. Cloudflare Access is not in front of it.
- Config-bundle auth policy matches production: `prevent_leaked_passwords: true`, `minimum_password_length: 8`.
- Staging CSP **does** allow `https://challenges.cloudflare.com` in `script-src` and `frame-src`. Production's CSP does not. That is the gap for the Turnstile widget.
- `/admin/login` and `/api/admin/security` returned **429 Vercel Security Checkpoint** before the app, so the IP allowlist was not observed. `admin.staging.beautonomi.com` does not resolve.
- `staging.beautonomi.co.za` was on Vercel Deployment Protection (302 to `vercel.com/sso-api`) while `staging.beautonomi.com` was already a Deployment Protection Exception. On 2026-12-17 `staging.beautonomi.co.za` was added to that exception list (still the `develop` preview alias, not Production). An unauthenticated `GET /api/public/config-bundle` then returned 200 JSON for tenant `za`. The homepage can still return 429 Vercel Security Checkpoint to non-browser clients. `staging-uk.beautonomi.com` is still protected.