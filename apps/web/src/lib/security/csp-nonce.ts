import { randomBytes } from "crypto";

/** Request header set by `proxy.ts` and read in the root layout. */
export const CSP_NONCE_HEADER = "x-nonce";

export function generateCspNonce(): string {
  return randomBytes(16).toString("base64");
}

const REPORT_ONLY_SCRIPT_HOSTS = [
  "https://*.sentry.io",
  "https://cdn.onesignal.com",
  "https://cdn.amplitude.com",
  "https://maps.googleapis.com",
  "https://api.mapbox.com",
  "https://va.vercel-scripts.com",
  "https://vercel.live",
  "https://challenges.cloudflare.com",
];

function joinReportOnlyCsp(scriptSrc: string): string {
  return [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com https://vercel.live https://*.vercel.live",
    "img-src 'self' data: blob: https://*.supabase.co https://*.supabase.in https://maps.googleapis.com https://maps.gstatic.com https://api.mapbox.com https://events.mapbox.com https://flagcdn.com https://vercel.com https://*.vercel.com https://vercel.live https://*.vercel.live",
    "media-src 'self' blob: data: https://*.supabase.co https://*.supabase.in",
    "connect-src 'self' https://*.supabase.co https://*.supabase.in wss://*.supabase.co https://api.onesignal.com https://*.sentry.io https://*.amplitude.com https://api.paystack.co https://api.mapbox.com https://events.mapbox.com https://vercel.live https://*.vercel.live wss://*.pusher.com wss://ws-us3.pusher.com wss://ws-us2.pusher.com wss://ws-eu.pusher.com",
    "frame-src 'self' https://checkout.paystack.com https://js.paystack.co https://verify.didit.me https://*.didit.me https://vercel.live https://challenges.cloudflare.com",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "upgrade-insecure-requests",
    "report-uri /api/security/csp-report",
  ].join("; ");
}

/**
 * Report-only CSP that mirrors the enforced policy in `next.config.mjs`, but
 * replaces `unsafe-inline` script allowances with a per-request nonce.
 * Violations are reported without blocking while we validate compatibility.
 */
export function buildEnforcedNonceCsp(nonce: string): string {
  const scriptSrc = ["'self'", `'nonce-${nonce}'`, "'strict-dynamic'", ...REPORT_ONLY_SCRIPT_HOSTS].join(
    " ",
  );
  return joinReportOnlyCsp(scriptSrc);
}

export function buildReportOnlyCsp(nonce: string): string {
  const scriptSrc = ["'self'", `'nonce-${nonce}'`, "'strict-dynamic'", ...REPORT_ONLY_SCRIPT_HOSTS].join(
    " ",
  );
  return joinReportOnlyCsp(scriptSrc);
}

/**
 * Report-only policy for the Vite admin shell (`/admin` HTML).
 * That document loads `/admin/assets/*.js` with no nonce. `strict-dynamic` ignores
 * `'self'`, so every shell script is reported, and the bundle still evaluates
 * strings. Match the enforced CSP for this document instead of the Next.js nonce trial.
 */
export function buildAdminSpaReportOnlyCsp(): string {
  const scriptSrc = ["'self'", "'unsafe-inline'", "'unsafe-eval'", ...REPORT_ONLY_SCRIPT_HOSTS].join(" ");
  return joinReportOnlyCsp(scriptSrc);
}

/**
 * Stricter CSP for the Vite admin shell (report-only first, then ADMIN_CSP_ENFORCE).
 */
export function buildAdminSpaStrictCsp(): string {
  return [
    "default-src 'self'",
    "script-src 'self' https://challenges.cloudflare.com",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' data: https://fonts.gstatic.com",
    "img-src 'self' data: blob: https://*.supabase.co https://*.supabase.in https://flagcdn.com",
    "media-src 'self' blob: data: https://*.supabase.co https://*.supabase.in",
    "connect-src 'self' https://*.supabase.co https://*.supabase.in wss://*.supabase.co https://*.sentry.io",
    "frame-src https://challenges.cloudflare.com",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "upgrade-insecure-requests",
    "report-uri /api/security/csp-report",
  ].join("; ");
}
