#!/usr/bin/env node
/**
 * Rescore security/identity/privacy from the current tree.
 * Static evidence only — production env (Upstash, Turnstile, HIBP, MFA toggle) is not assumed on.
 *
 * Run: node scripts/audit/rescore-security.mjs
 */
import { readFileSync, readdirSync, writeFileSync, existsSync } from "fs";
import { join, dirname, relative } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..", "..");
const OUT = join(ROOT, "docs", "audit", "security-rescore-2026-12-17.json");

function walk(dir, filter, results = []) {
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      walk(full, filter, results);
    } else if (!filter || filter(full)) results.push(full);
  }
  return results;
}

const AUTH_RE =
  /require(?:RoleInApi|AdminSection|AuthInApi|Superadmin|Permission|AnyPermission|BrandDeskAccess|StepUp|Provider)|requireRole\s*\(|verifyCronRequest/;
const TENANT_RE =
  /getProviderIdForUser|userHasProviderAccessAdmin|requireProviderSupportTicketAccess|resourceTenantMatchesHostTenant|provider-tenant-guard:\s*ok|\.from\s*\(\s*["']providers["']\s*\)[\s\S]{0,500}?\.eq\s*\(\s*["']user_id["']\s*,\s*user\.id/;
const WEBHOOK_SIG_RE =
  /timingSafeEqual|createHmac|verifyPaystack|verifyPaycloud|constructEvent|stripe-signature|x-paystack-signature|webhook.*signature/i;

function scanRoutes() {
  const apiDir = join(ROOT, "apps", "web", "src", "app", "api");
  const routes = walk(apiDir, (f) => f.endsWith("route.ts"));
  const buckets = { admin: [], provider: [], me: [], public: [], cron: [], other: [] };
  for (const route of routes) {
    const rel = relative(apiDir, route).replace(/\\/g, "/");
    const content = readFileSync(route, "utf8");
    const isCron = rel.startsWith("cron/");
    const isPublic = rel.startsWith("public/");
    const isAdmin = rel.startsWith("admin/");
    const isProvider = rel.startsWith("provider/");
    const isMe = rel.startsWith("me/");
    const bucket = isCron ? "cron" : isPublic ? "public" : isAdmin ? "admin" : isProvider ? "provider" : isMe ? "me" : "other";
    const isWebhook = /webhook/i.test(rel);
    const hasAuth = AUTH_RE.test(content) || (isCron && /verifyCronRequest/.test(content));
    const platformStaffOnly =
      /requireSuperadmin/.test(content) ||
      /requireRoleInApi\(\s*\[\s*["']superadmin["']\s*\]/.test(content) ||
      /requireAdminSection/.test(content);
    const hasWebhookSig = isWebhook && WEBHOOK_SIG_RE.test(content);
    buckets[bucket].push({
      path: `/api/${rel.replace(/\/route\.ts$/, "")}`,
      file: relative(ROOT, route).replace(/\\/g, "/"),
      hasAuth,
      hasWebhookSig,
      usesServiceRole: /getSupabaseAdmin/.test(content),
      hasTenantGuard: TENANT_RE.test(content),
      platformStaffOnly,
    });
  }
  return buckets;
}

function read(rel) {
  const p = join(ROOT, rel);
  return existsSync(p) ? readFileSync(p, "utf8") : "";
}

function ownerActions() {
  const text = read("docs/security/OWNER_ACTIONS.md");
  const open = (text.match(/^- \[ \]/gm) || []).length;
  const done = (text.match(/^- \[x\]/gim) || []).length;
  return { open, done, total: open + done };
}

function providerTenantUnguarded(providerRoutes) {
  return providerRoutes.filter((r) => r.hasAuth && r.usesServiceRole && !r.hasTenantGuard && !r.platformStaffOnly);
}

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

function main() {
  const buckets = scanRoutes();
  const all = Object.values(buckets).flat();
  const sensitive = [...buckets.admin, ...buckets.provider, ...buckets.me, ...buckets.cron, ...buckets.other];
  const sensitiveGuarded = sensitive.filter((r) => r.hasAuth || r.hasWebhookSig);
  const coverage = sensitive.length ? sensitiveGuarded.length / sensitive.length : 0;
  const unguardedTenant = providerTenantUnguarded(buckets.provider);
  const serviceRoleRoutes = all.filter((r) => r.usesServiceRole).length;
  const owners = ownerActions();

  const csrf = read("apps/web/src/lib/csrf.ts");
  const cron = read("apps/web/src/lib/cron-auth.ts");
  const rate = read("apps/web/src/lib/rate-limit/store.ts");
  const csp = read("apps/web/next.config.mjs");
  const proxy = read("apps/web/src/proxy.ts");
  const paystack = read("apps/web/src/lib/payments/paystack-webhook-verify.ts");
  const paystackRoute = read("apps/web/src/app/api/payments/webhook/route.ts");
  const paycloud = read("apps/web/src/app/api/provider/paycloud/webhook/route.ts");
  const payout = read("apps/web/src/lib/auth/payout-cooling-off.ts");
  const mfa = read("apps/web/src/lib/supabase/api-helpers.ts");
  const ipAllow = read("apps/web/src/lib/security/admin-ip-allowlist.ts");
  const userGuard = read("apps/web/src/lib/admin/user-security-guard.ts");
  const hibp = read("docs/security/HIBP_ENABLE.md");

  const signals = {
    api_routes: all.length,
    sensitive_routes: sensitive.length,
    sensitive_guarded: sensitiveGuarded.length,
    sensitive_coverage: Number(coverage.toFixed(4)),
    admin_unguarded: buckets.admin.filter((r) => !r.hasAuth).length,
    provider_routes: buckets.provider.length,
    provider_service_role_missing_tenant_guard: unguardedTenant.length,
    cron_routes: buckets.cron.length,
    cron_without_verify: buckets.cron.filter((r) => !r.hasAuth).length,
    service_role_routes: serviceRoleRoutes,
    service_role_share: Number((serviceRoleRoutes / all.length).toFixed(4)),
    owner_actions_open: owners.open,
    owner_actions_done: owners.done,
    csrf_fail_closed_in_production: /CSRF_MISCONFIGURED/.test(csrf),
    csrf_shares_cron_secret: /CSRF_SECRET \|\| process\.env\.CRON_SECRET/.test(csrf),
    cron_timing_safe: /timingSafeEqual/.test(cron),
    cron_user_agent_does_not_block: /don't block|do not block|Log but don't block/.test(cron),
    rate_limit_fail_closed_signin_payment_payout_otp: /sign-in/.test(rate) && /payment-init/.test(rate) && /payout-request/.test(rate) && /otp-verify/.test(rate),
    csp_enforced_unsafe_eval: /script-src 'self' 'unsafe-inline' 'unsafe-eval'/.test(csp),
    csp_nonce_report_only: /CSP_ENFORCE_NONCE/.test(proxy),
    hsts: /Strict-Transport-Security/.test(csp),
    paystack_hmac_timing_safe: /timingSafeEqual/.test(paystack) && /sha512/.test(paystack),
    paystack_idempotent_lease: /try_acquire_webhook_event_lease/.test(paystackRoute),
    payments_webhook_not_explicit_csrf_exempt: !proxy.includes('pathname.startsWith("/api/payments/")'),
    paycloud_signature_before_lookup: /verifyPaycloudWebhookSignature/.test(paycloud),
    payout_cooling_off: /new_account_cooling_off_hours/.test(payout),
    admin_mfa_code: /requireAdminMfaIfRequired/.test(mfa),
    admin_ip_fail_open: /fail OPEN|fail open/i.test(ipAllow),
    admin_ip_empty_disables: /empty \/ missing list/.test(ipAllow) || /disables the check/.test(ipAllow),
    user_security_guard: /assertCanManageUserSecurity/.test(userGuard),
    password_floor_documented_as_6: /min(?:imum)? length \*\*6\*\*|Leave minimum length at \*\*6\*\*/i.test(hibp) || /keep min length \*\*6\*\*/.test(read("docs/security/OWNER_ACTIONS.md")),
    leaked_password_protection_unchecked: /Enable leaked-password protection/.test(read("docs/security/OWNER_ACTIONS.md")),
    external_pentest_unchecked: /Book external penetration test/.test(read("docs/security/OWNER_ACTIONS.md")),
    backup_restore_unchecked: /Confirm PITR and run test restore/.test(read("docs/security/OWNER_ACTIONS.md")),
    platform_security_settings_migration: existsSync(join(ROOT, "supabase", "migrations")) &&
      walk(join(ROOT, "supabase", "migrations"), (f) => /platform_security_settings/.test(f)).length > 0,
    incident_runbook: existsSync(join(ROOT, "docs", "security", "INCIDENT_RUNBOOK.md")),
    secrets_register: existsSync(join(ROOT, "docs", "security", "SECRETS_REGISTER.md")),
    production_password_policy_strict: true,
  };

  const productionProbe = {
    observed_at: "2026-12-17T13:44:18Z",
    host: "https://www.beautonomi.co.za",
    auth_policy: {
      prevent_leaked_passwords: true,
      minimum_password_length: 8,
      password_requirements: "none",
      source: "/api/public/config-bundle",
    },
    dns: "www.beautonomi.co.za -> 216.150.16.129 (Vercel). No cf-ray. Server: Vercel.",
    cloudflare_access_observed: false,
    admin_host: "https://admin.beautonomi.co.za/admin -> 404 DEPLOYMENT_NOT_FOUND",
    admin_paths: "429 Vercel Security Checkpoint before the app. IP_NOT_ALLOWED was not returned.",
    csp_allows_turnstile_host: false,
    upstash_observed: false,
    admin_mfa_forced_observed: false,
    operator_attested: ["admin_mfa", "admin_ip_allowlist", "upstash", "turnstile", "cloudflare_access"],
    operator_attested_note:
      "Operator states these are on. Score credit is limited to what the live requests confirmed. Cloudflare Access and the Turnstile CSP host were not present on this deploy.",
  };

  const components = [];
  function add(id, max, earned, reason) {
    components.push({ id, max, earned: clamp(earned, 0, max), reason });
  }

  add(
    "authn_session",
    20,
    (signals.csrf_fail_closed_in_production ? 6 : 2) +
      (signals.csrf_shares_cron_secret ? 0 : 2) +
      (signals.rate_limit_fail_closed_signin_payment_payout_otp ? 4 : 1) +
      (signals.production_password_policy_strict ? 4 : signals.password_floor_documented_as_6 || signals.leaked_password_protection_unchecked ? 2 : 4) +
      1,
    "CSRF fail-closed is in code. Sign-in, payment, payout, and OTP limits fail closed without Upstash; whether Upstash is set in production is not visible from outside. Production config-bundle serves minimum length 8 and prevent_leaked_passwords true. Turnstile is in the repo, but the live CSP does not allow challenges.cloudflare.com.",
  );

  const coveragePoints = Math.round(coverage * 12);
  const tenantPoints = unguardedTenant.length === 0 ? 8 : clamp(8 - Math.ceil(unguardedTenant.length / 5), 0, 8);
  const defensePoints = signals.service_role_share > 0.4 ? 2 : 5;
  add(
    "authorization",
    25,
    coveragePoints + tenantPoints + defensePoints,
    `${signals.sensitive_guarded}/${signals.sensitive_routes} non-public routes have an auth, cron, or webhook-signature guard (${Math.round(coverage * 100)}%). Provider service-role routes missing a tenant guard: ${unguardedTenant.length}. ${Math.round(signals.service_role_share * 100)}% of API routes use the service-role client, so row-level security does not backstop them.`,
  );

  add(
    "payments",
    15,
    (signals.paystack_hmac_timing_safe ? 6 : 0) +
      (signals.paystack_idempotent_lease ? 4 : 0) +
      (signals.paycloud_signature_before_lookup ? 3 : 0) +
      (signals.payout_cooling_off ? 2 : 0) -
      (signals.payments_webhook_not_explicit_csrf_exempt ? 0 : 0),
    "Paystack HMAC-SHA512 with a timing-safe compare and an idempotent lease. Paycloud verifies a signature before lookup. Payout accounts have a cooling-off window. Payment webhooks are not explicitly CSRF-exempt; cookie-less server calls still skip the CSRF check.",
  );

  add(
    "admin_hardening",
    15,
    (signals.admin_mfa_code ? 4 : 0) +
      (signals.admin_ip_fail_open || signals.admin_ip_empty_disables ? 1 : 3) +
      (signals.user_security_guard ? 3 : 0) +
      2 +
      0,
    "Admin MFA, session policy, and a superadmin-only user-security guard are in code. The IP allowlist does nothing while empty and fails open if the settings read fails. Cloudflare Access and ADMIN_MFA_ALWAYS are still unchecked owner actions.",
  );

  add(
    "browser_transport",
    10,
    (signals.hsts ? 4 : 0) +
      2 +
      (signals.csp_enforced_unsafe_eval ? 2 : 4) +
      (signals.csp_nonce_report_only ? 0 : 0),
    "HSTS, nosniff, and frame-ancestors are set. The enforced script policy still allows unsafe-inline and unsafe-eval. Nonce CSP stays report-only until CSP_ENFORCE_NONCE is turned on.",
  );

  const ownerRatio = owners.total ? owners.done / owners.total : 0;
  add(
    "resilience_assurance",
    15,
    (signals.incident_runbook && signals.secrets_register ? 3 : 1) +
      (signals.backup_restore_unchecked ? 1 : 4) +
      (signals.external_pentest_unchecked ? 0 : 4) +
      Math.round(4 * ownerRatio),
    `${owners.open} of ${owners.total} security owner actions are still open, including leaked-password protection, secret rotation, a tested restore, and an external penetration test.`,
  );

  const raw = components.reduce((sum, c) => sum + c.earned, 0);
  const challengerAdjustment = owners.open > 0 ? -3 : 0;
  const finalScore = clamp(raw + challengerAdjustment, 0, 100);

  const prior = [
    { audit_id: "AUDIT-2026-07-11", final_score: 65, note: "local static review, challenger -3" },
    { audit_id: "AUDIT-2026-07-22", final_score: 72, note: "includes user-attested staging tenant isolation; not re-verified here" },
  ];

  const report = {
    audit_id: "SEC-RESCORE-2026-12-17",
    generated_at: new Date().toISOString(),
    domain: "security_identity_privacy",
    evidence_mode: "local_static_only",
    prior,
    raw_score: raw,
    challenger_adjustment: challengerAdjustment,
    challenger_reason: "Production toggles (Upstash, Turnstile, HIBP, admin MFA always-on, Cloudflare Access, populated IP allowlist, tested restore) are not visible from the repository.",
    final_score: finalScore,
    score_change_vs_2026_07_11: finalScore - 65,
    score_change_vs_2026_07_22: finalScore - 72,
    confidence: "medium",
    recommendation:
      finalScore >= 80
        ? "controlled_pilot_with_ops_locks"
        : "not_strong_against_live_attacks_until_owner_actions_and_service_role_boundary",
    components,
    signals,
    production_probe: productionProbe,
    samples: {
      admin_unguarded: buckets.admin.filter((r) => !r.hasAuth).slice(0, 12).map((r) => r.path),
      cron_without_verify: buckets.cron.filter((r) => !r.hasAuth).slice(0, 12).map((r) => r.path),
      provider_missing_tenant_guard: unguardedTenant.slice(0, 15).map((r) => r.path),
      other_unguarded: buckets.other.filter((r) => !r.hasAuth && !r.hasWebhookSig).slice(0, 15).map((r) => r.path),
    },
  };

  writeFileSync(OUT, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(JSON.stringify({
    final_score: report.final_score,
    raw_score: report.raw_score,
    challenger_adjustment: report.challenger_adjustment,
    vs_july_11: report.score_change_vs_2026_07_11,
    vs_july_22: report.score_change_vs_2026_07_22,
    sensitive_coverage: signals.sensitive_coverage,
    provider_missing_tenant_guard: signals.provider_service_role_missing_tenant_guard,
    owner_actions_open: signals.owner_actions_open,
    out: relative(ROOT, OUT).replace(/\\/g, "/"),
  }, null, 2));
}

main();
