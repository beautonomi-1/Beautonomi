import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { createServerClient } from '@supabase/ssr';
import { csrfCheck, requestHasAuthSessionCookie, setCsrfCookie } from '@/lib/csrf';
import { maybeMarketGeoRedirect } from '@/lib/seo/maybe-market-geo-redirect';
import { isProviderOnboardingRouteAllowed } from '@/lib/provider/onboarding-route-allowlist';
import {
  buildAdminSpaStrictCsp,
  buildEnforcedNonceCsp,
  buildReportOnlyCsp,
  CSP_NONCE_HEADER,
  generateCspNonce,
} from '@/lib/security/csp-nonce';
import { REQUEST_PATH_HEADER } from '@/lib/http/request-path-header';
import { enforceAdminIpAllowlist, isAdminScopedPath } from '@/lib/security/admin-ip-allowlist';
import { getServerUserSafe } from '@/lib/supabase/auth-errors';
import { ALL_ADMIN_ROLES } from '@beautonomi/admin-access';

const DEV_ALLOWED_ORIGINS: Array<string | RegExp> = [
  'http://localhost:8081',
  'http://localhost:8082',
  'http://localhost:8083',
  'http://localhost:8084',
  'http://localhost:3000',
  'http://localhost:3001',
  /** Admin Vite dev server (`apps/admin-web` default port 5173) — credentialed API + CSRF preflight */
  'http://localhost:5173',
  'http://localhost:5174',
  'http://localhost:5175',
  /^http:\/\/192\.168\.\d+\.\d+:\d+$/,
  /^http:\/\/10\.\d+\.\d+\.\d+:\d+$/,
];

/** Canonical www; `/.well-known/*` must not redirect (Android App Links, Apple universal links). */
const APEX_TO_WWW: Record<string, string> = {
  'beautonomi.com': 'www.beautonomi.com',
  'beautonomi.co.za': 'www.beautonomi.co.za',
};

function normalizeHost(host: string | null): string | null {
  const value = host?.trim();
  if (!value) return null;
  return value.split(':')[0]?.toLowerCase() ?? null;
}

function configuredAdminHosts(): Set<string> {
  const raw = process.env.ADMIN_HOSTS || process.env.ADMIN_HOST || '';
  return new Set(
    raw
      .split(',')
      .map((host) => normalizeHost(host))
      .filter((host): host is string => Boolean(host)),
  );
}

function primaryAdminHost(): string | null {
  return configuredAdminHosts().values().next().value ?? null;
}

function adminHostRoutingEnabled(): boolean {
  return process.env.ENABLE_ADMIN_HOST_ROUTING !== 'false' && configuredAdminHosts().size > 0;
}

function isAdminHost(host: string | null): boolean {
  return adminHostRoutingEnabled() && host !== null && configuredAdminHosts().has(host);
}

/** `/book/{slug}` → `/booking?slug={slug}` (308). Resolver routes stay under `/book/*`. */
function legacyBookProviderSlugRedirect(request: NextRequest): NextResponse | null {
  const { pathname } = request.nextUrl;
  if (pathname === '/book/continue') return null;
  if (pathname.startsWith('/book/l/')) return null;
  if (pathname.startsWith('/book/on-demand/')) return null;

  const match = pathname.match(/^\/book\/([^/]+)\/?$/);
  if (!match?.[1]) return null;

  const url = request.nextUrl.clone();
  url.pathname = '/booking';
  url.searchParams.set('slug', decodeURIComponent(match[1]));
  return NextResponse.redirect(url, 308);
}

function isFrameworkOrStaticPath(pathname: string): boolean {
  return (
    pathname.startsWith('/_next') ||
    pathname.startsWith('/images') ||
    pathname.startsWith('/icons') ||
    pathname.startsWith('/fonts') ||
    pathname === '/favicon.ico' ||
    pathname === '/manifest.webmanifest' ||
    pathname === '/api/public/manifest.webmanifest' ||
    pathname.match(/\.(svg|png|jpg|jpeg|gif|webp|ico|css|js|mjs|map|woff2?|ttf|eot|json)$/i) !== null
  );
}

function isAdminHostAuthSupportPath(pathname: string): boolean {
  return (
    pathname === '/forgot-password' ||
    pathname.startsWith('/forgot-password/') ||
    pathname === '/auth/callback' ||
    pathname.startsWith('/auth/callback/') ||
    pathname === '/account-settings/login-and-security/reset-password' ||
    pathname.startsWith('/account-settings/login-and-security/reset-password/')
  );
}

function isAllowedOrigin(origin: string | null): boolean {
  if (!origin) return false;
  if (process.env.VERCEL_ENV === 'production') return false;
  return DEV_ALLOWED_ORIGINS.some((allowed) =>
    typeof allowed === 'string' ? allowed === origin : allowed.test(origin),
  );
}

function corsHeaders(origin: string | null) {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    'Access-Control-Allow-Headers':
      'Content-Type, Authorization, X-Requested-With, Accept, X-CSRF-Token, X-App',
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Max-Age': '86400',
  };
  if (origin && isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

function adminSpaRoutingEnabled(): boolean {
  // Default is SPA. Set ADMIN_SPA_ROUTING=legacy to fall back to the Next.js admin pages
  // (only needed as an emergency rollback; legacy pages will be removed in a subsequent release).
  const val = (process.env.ADMIN_SPA_ROUTING || 'spa').toLowerCase();
  return val !== 'legacy';
}

function isAdminSpaBundledAsset(pathname: string): boolean {
  if (pathname.startsWith('/admin/assets/')) return true;
  return /\.(?:js|mjs|css|map|ico|png|svg|webp|woff2?|ttf|eot|json)$/i.test(pathname);
}

/** Lightweight edge check: Supabase SSR stores session in cookies containing `auth-token`. */
function hasSupabaseAuthSessionCookie(request: NextRequest): boolean {
  return requestHasAuthSessionCookie(request);
}

/** Admin UI (all roles, including superadmin) and admin APIs must not be indexed. */
function withNoIndexAdmin(response: NextResponse): NextResponse {
  response.headers.set('X-Robots-Tag', 'noindex, nofollow');
  return response;
}

function isHtmlDocumentPath(pathname: string): boolean {
  if (pathname.startsWith('/api')) return false;
  if (isFrameworkOrStaticPath(pathname)) return false;
  if (pathname.match(/\.(svg|png|jpg|jpeg|gif|webp|ico|css|js|mjs|map|woff2?|ttf|eot|json)$/i)) return false;
  return true;
}

/** Attach report-only nonce CSP and forward the nonce to RSC via request headers. */
function withCspReportOnly(request: NextRequest, response: NextResponse): NextResponse {
  const nonce = generateCspNonce();
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set(CSP_NONCE_HEADER, nonce);
  requestHeaders.set(REQUEST_PATH_HEADER, `${request.nextUrl.pathname}${request.nextUrl.search}`);

  const adminSpa = isAdminSpaDocument(request.nextUrl.pathname);
  if (!adminSpa) {
    const reportOnly = buildReportOnlyCsp(nonce);
    requestHeaders.set('content-security-policy-report-only', reportOnly);
    const enforceNonce =
      process.env.CSP_ENFORCE_NONCE === 'true' && !request.nextUrl.pathname.startsWith('/book/');
    if (enforceNonce) {
      requestHeaders.set('content-security-policy', buildEnforcedNonceCsp(nonce));
    }
  }

  const out = NextResponse.next({
    request: { headers: requestHeaders },
  });

  response.cookies.getAll().forEach((cookie) => {
    out.cookies.set(cookie);
  });
  response.headers.forEach((value, key) => {
    if (key.toLowerCase() !== 'set-cookie') {
      out.headers.set(key, value);
    }
  });
  if (adminSpa) {
    const strictAdmin = buildAdminSpaStrictCsp();
    out.headers.set('Content-Security-Policy-Report-Only', strictAdmin);
    if (process.env.ADMIN_CSP_ENFORCE === 'true') {
      out.headers.set('Content-Security-Policy', strictAdmin);
    }
  } else {
    const reportOnly = requestHeaders.get('content-security-policy-report-only');
    if (reportOnly) {
      out.headers.set('Content-Security-Policy-Report-Only', reportOnly);
    }
    const enforced = requestHeaders.get('content-security-policy');
    if (enforced) {
      out.headers.set('Content-Security-Policy', enforced);
    }
  }
  return out;
}

/** Vite admin shell: static module scripts, not nonce-injected Next.js HTML. */
function isAdminSpaDocument(pathname: string): boolean {
  return pathname === '/admin' || pathname.startsWith('/admin/');
}

function finalizePageResponse(request: NextRequest, response: NextResponse): NextResponse {
  const withCsrf = setCsrfCookie(response);
  if (!isHtmlDocumentPath(request.nextUrl.pathname)) return withCsrf;
  return withCspReportOnly(request, withCsrf);
}

export async function proxy(request: NextRequest) {
  try {
    const { pathname } = request.nextUrl;
    const bookSlugRedirect = legacyBookProviderSlugRedirect(request);
    if (bookSlugRedirect) return bookSlugRedirect;

    const origin = request.headers.get('origin');
    const isProviderSubscriptionCallback =
      pathname === '/provider/subscription' &&
      (request.nextUrl.searchParams.get('payment_success') === 'true' ||
        request.nextUrl.searchParams.get('payment_cancelled') === '1' ||
        request.nextUrl.searchParams.has('reference') ||
        request.nextUrl.searchParams.has('trxref'));
    const isBookingPaymentCallback = /^\/account-settings\/bookings\/[^/]+\/payment-callback$/.test(pathname);
    const isPublicPaystackCallback =
      pathname === '/shop/payment-callback' ||
      pathname === '/booking/callback' ||
      pathname === '/checkout/success' ||
      pathname === '/checkout/cancelled' ||
      pathname === '/gift-card/purchase/success' ||
      pathname === '/provider/settings/ads/payment-return' ||
      isProviderSubscriptionCallback ||
      isBookingPaymentCallback;

    // PWA manifest must always stay public. Some preview deployments still
    // routed this through auth despite the matcher exclusion, so bypass here too.
    if (pathname === '/manifest.webmanifest' || pathname === '/api/public/manifest.webmanifest') {
      return NextResponse.next();
    }

    // Paystack callback pages + verify routes must stay public. Cross-site
    // redirects (3DS / bank auth) can legitimately arrive without session
    // cookies attached on first paint.
    if (
      isPublicPaystackCallback ||
      pathname === '/api/paystack/verify' ||
      pathname === '/api/paystack/verify-reference'
    ) {
      return NextResponse.next();
    }

    // OAuth / magic-link exchange must run without an existing session cookie.
    if (pathname === '/auth/callback') {
      return NextResponse.next();
    }

    // Vercel Workflow internal control plane — must not pass auth/CSRF middleware.
    if (pathname.startsWith('/.well-known/workflow/')) {
      return NextResponse.next();
    }

    // Digital Asset Links / AASA: Google & Apple fetch `https://<apex>/.well-known/...` — must be 200, no redirect.
    if (pathname.startsWith('/.well-known/')) {
      return NextResponse.next();
    }

    // Admin IP allowlist (platform_settings.security.admin_ip_allowlist); no-op when empty.
    if (isAdminScopedPath(pathname)) {
      const ipDenied = await enforceAdminIpAllowlist(request);
      if (ipDenied) return ipDenied;
    }

    const host = normalizeHost(request.headers.get('host'));
    const adminHost = primaryAdminHost();
    if (
      adminHostRoutingEnabled() &&
      adminHost &&
      !isAdminHost(host) &&
      (pathname === '/admin' || pathname.startsWith('/admin/'))
    ) {
      const url = request.nextUrl.clone();
      url.hostname = adminHost;
      return withNoIndexAdmin(NextResponse.redirect(url, 307));
    }

    const wwwHost = host ? APEX_TO_WWW[host] : undefined;
    if (wwwHost && !pathname.startsWith("/api/")) {
      const url = request.nextUrl.clone();
      url.hostname = wwwHost;
      return NextResponse.redirect(url, 308);
    }

    const geoRedirect = maybeMarketGeoRedirect(request);
    if (geoRedirect) return geoRedirect;

    if (isAdminHost(host)) {
      if (pathname === '/') {
        return withNoIndexAdmin(NextResponse.redirect(new URL('/admin', request.url), 307));
      }

      if (
        pathname.startsWith('/api') ||
        pathname === '/admin' ||
        pathname.startsWith('/admin/') ||
        pathname.startsWith('/.well-known/') ||
        isFrameworkOrStaticPath(pathname) ||
        isAdminHostAuthSupportPath(pathname)
      ) {
        // Continue through the existing API, admin-auth, and static handling below.
      } else {
        return withNoIndexAdmin(NextResponse.redirect(new URL('/admin', request.url)));
      }
    }

    /**
     * Admin SPA rewrite — default for all /admin paths.
     * Serves the Vite SPA build from `public/admin/index.html`.
     * Legacy Next.js admin pages have been deleted; SPA is canonical.
     * Set ADMIN_SPA_ROUTING=legacy only as an emergency rollback and redeploy the legacy pages.
     * Static asset chunks under `/admin/assets/` bypass the role gate so the browser can load them
     * before authentication (they contain no sensitive data, just JS/CSS bundles).
     */
    if (adminSpaRoutingEnabled() && (pathname === '/admin' || pathname.startsWith('/admin/'))) {
      if (isAdminSpaBundledAsset(pathname)) {
        return NextResponse.next();
      }
      const isAdminLoginPath =
        pathname === '/admin/login' || pathname.startsWith('/admin/login/');
      if (!isAdminLoginPath && !hasSupabaseAuthSessionCookie(request)) {
        const loginUrl = new URL('/admin/login', request.url);
        if (pathname !== '/admin') {
          loginUrl.searchParams.set('next', `${pathname}${request.nextUrl.search}`);
        }
        return withNoIndexAdmin(NextResponse.redirect(loginUrl));
      }
      /** SPA shell bypasses `/api` — still need CSRF cookie before client mutations race bootstrap GETs */
      return finalizePageResponse(
        request,
        withNoIndexAdmin(NextResponse.rewrite(new URL('/admin/index.html', request.url))),
      );
    }

    // Handle CORS preflight for API routes
    if (pathname.startsWith('/api')) {
      if (request.method === 'OPTIONS') {
        return new NextResponse(null, { status: 204, headers: corsHeaders(origin) });
      }

      // CSRF protection for cookie-authenticated mutations.
      // Auth routes are exempt: they are pre-authentication endpoints with no
      // session cookie to protect, and the CSRF cookie may not exist yet.
      //
      // §Group-booking-audit 2026-05: also exempt low-risk idempotent sinks
      // that legitimately cannot send the CSRF header — `sendBeacon` strips
      // custom headers, and the retention sync POST may fire before the
      // client has read its first CSRF cookie. These endpoints are
      // read-mostly and rejecting them with 403 was producing noisy console
      // errors on every dashboard load.
      // External provider webhooks (Sumsub, Paystack, etc.) authenticate via
      // their own HMAC signatures and cannot send our CSRF header.
      if (
        !pathname.startsWith("/api/auth/") &&
        !pathname.startsWith("/api/webhooks/") &&
        pathname !== "/api/public/metrics" &&
        pathname !== "/api/me/retention/sync-on-login" &&
        pathname !== "/api/security/csp-report"
      ) {
        const csrfError = csrfCheck(request);
        if (csrfError) {
          if (origin && isAllowedOrigin(origin)) {
            const headers = corsHeaders(origin);
            Object.entries(headers).forEach(([key, value]) => {
              csrfError.headers.set(key, value);
            });
          }
          return csrfError;
        }
      }

      const response = NextResponse.next();
      if (pathname.startsWith('/api/admin')) {
        response.headers.set('X-Robots-Tag', 'noindex, nofollow');
      }
      if (origin && isAllowedOrigin(origin)) {
        const headers = corsHeaders(origin);
        Object.entries(headers).forEach(([key, value]) => {
          response.headers.set(key, value);
        });
      }
      return setCsrfCookie(response);
    }

    // Public routes - no protection needed
    const publicRoutes = [
      '/',
      '/search',
      '/category',
      '/explore',
      '/partner-profile',
      '/help',
      '/resources',
      '/become-a-partner',
      '/career',
      '/login',
      '/forgot-password',
      '/signup',
      '/gift-card',
      '/privacy-policy',
      '/terms-and-condition',
      '/age-suitability',
      '/customer/eula',
      '/provider/eula',
      '/provider/signup',
      '/accessibility',
      '/BCover-for-partners',
      '/beautonomi-friendly',
      '/admin/login', // Admin login page – auth and role check happen client-side
    ];

    const isPublicRoute = publicRoutes.some(route => pathname === route || pathname.startsWith(route + '/'));
    
    // Handle provider profile pages - check include_in_search_engines setting
    if (pathname === '/partner-profile' || pathname.startsWith('/partner-profile')) {
      const slug = request.nextUrl.searchParams.get('slug');
      
      if (slug) {
        try {
          // Create Supabase client for checking provider settings
          const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
          const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
          
          if (supabaseUrl && supabaseAnonKey) {
            const supabase = createServerClient(supabaseUrl, supabaseAnonKey, {
              cookies: {
                getAll() {
                  return request.cookies.getAll();
                },
                setAll() {
                  // No-op in proxy for read-only operations
                },
              },
            });
            
            const { data: shouldNoindex } = await supabase.rpc("provider_slug_should_noindex", {
              p_slug: decodeURIComponent(slug),
            });

            if (shouldNoindex === true) {
              const response = NextResponse.next();
              response.headers.set("X-Robots-Tag", "noindex, nofollow");
              return finalizePageResponse(request, response);
            }
          }
        } catch (error) {
          // On error, continue with normal flow
          console.error("Error checking provider SEO settings in proxy:", error);
        }
      }
      
      // Continue with normal flow if no slug or error
      return finalizePageResponse(request, NextResponse.next());
    }
    
    if (isPublicRoute) {
      const res = NextResponse.next();
      if (pathname === '/admin/login' || pathname.startsWith('/admin/login/')) {
        res.headers.set('X-Robots-Tag', 'noindex, nofollow');
      }
      return finalizePageResponse(request, res);
    }

  // Skip static files and Next.js internals
  if (
    pathname.startsWith('/_next') ||
    pathname.startsWith('/images') ||
    pathname.startsWith('/icons') ||
    pathname.startsWith('/fonts') ||
    pathname.match(/\.(svg|png|jpg|jpeg|gif|webp|ico)$/)
  ) {
    return NextResponse.next();
  }

  try {

    // Create Supabase client for proxy
    const response = NextResponse.next({
      request: {
        headers: new Headers(request.headers),
      },
    });

    // Ensure CSRF cookie is set on page loads so it's available for API calls
    // (CSP report-only nonce is applied in finalizePageResponse on HTML paths)

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

    if (!supabaseUrl || !supabaseAnonKey) {
      console.error("Supabase not configured in proxy — blocking protected routes");
      return new NextResponse('Service Unavailable', { status: 503 });
    }

    let supabase;
    let user = null;

    try {
      supabase = createServerClient(supabaseUrl, supabaseAnonKey, {
        cookies: {
          getAll() {
            return request.cookies.getAll();
          },
          setAll(cookiesToSet) {
            cookiesToSet.forEach(({ name, value, options }) => {
              request.cookies.set(name, value);
              response.cookies.set(name, value, options);
            });
          },
        },
      });

      // Get user - this authenticates the data by contacting Supabase Auth server
      // This is more secure than getSession() which reads directly from cookies
      // Using getUser() ensures the user data is verified with the Supabase Auth server
      user = await getServerUserSafe(supabase);
    } catch (error) {
      console.error("Error creating Supabase client or getting session:", error);
      const failUrl = new URL('/', request.nextUrl.origin);
      failUrl.searchParams.set('auth_error', '1');
      return NextResponse.redirect(failUrl);
    }

    // Helper function to redirect to login
    const redirectToLogin = (redirectPath: string) => {
      const redirectUrl = new URL('/', request.url);
      redirectUrl.searchParams.set('redirect', redirectPath);
      redirectUrl.searchParams.set('login', 'true');
      return NextResponse.redirect(redirectUrl);
    };

    // Helper function to redirect to home
    const redirectToHome = () => {
      return NextResponse.redirect(new URL('/', request.url));
    };

    let roleLookupTimedOut = false;

    // Helper function to get user role with timeout
    const getUserRole = async (userId: string): Promise<string | null> => {
      try {
        if (!supabase) {
          console.error("Supabase client not available");
          return null;
        }

        // Add timeout to prevent hanging (reduced to 3 seconds for faster failure)
        const timeoutPromise = new Promise<null>((resolve) => {
          setTimeout(() => resolve(null), 3000); // 3 second timeout
        });

        // Only fetch role field for faster query
        const queryPromise = supabase
          .from('users')
          .select('role')
          .eq('id', userId)
          .maybeSingle(); // Use maybeSingle instead of single to avoid errors if user doesn't exist

        const result = await Promise.race([queryPromise, timeoutPromise]);

        if (result === null) {
          console.warn("getUserRole timed out after 3 seconds");
          roleLookupTimedOut = true;
          return null;
        }

        const { data: userData, error: userError } = result as { data?: { role: string }; error?: unknown };

        if (userError) {
          console.error("Error fetching user role:", userError);
          return null;
        }

        if (!userData) {
          console.warn("User not found in database");
          return null;
        }

        const role = (userData as { role: string }).role;

        // Elevate customer → provider_owner / provider_staff (mirrors /api/me/role)
        if (role === "customer") {
          const { data: portalRole, error: portalErr } = await supabase.rpc(
            "auth_user_provider_portal_role",
          );
          if (!portalErr && portalRole === "provider_owner") return "provider_owner";
          if (!portalErr && portalRole === "provider_staff") return "provider_staff";
        }

        return role;
      } catch (error) {
        console.error("Exception in getUserRole:", error);
        return null;
      }
    };

    // Customer account routes - require authentication (any role)
    // NOTE: `/booking` is intentionally public for guest checkout entry.
    if (
      pathname.startsWith('/account-settings') ||
      (pathname.startsWith('/checkout') && pathname !== '/checkout') ||
      pathname.startsWith('/profile')
    ) {
      if (!user) {
        return redirectToLogin(`${pathname}${request.nextUrl.search}`);
      }
      // All authenticated users can access customer routes
      return finalizePageResponse(request, response);
    }

    // Provider routes - require provider role (except onboarding which allows customers)
    if (pathname.startsWith('/provider')) {
      try {
        // Public: marketing/login entry and OAuth flows
        if (pathname === '/provider' || pathname.startsWith('/provider/auth')) {
          return finalizePageResponse(request, response);
        }

        // Public: staff join preview (no session required — invite links from email)
        if (pathname === '/provider/join' || pathname.startsWith('/provider/join/')) {
          return finalizePageResponse(request, response);
        }

        // Public: Partner EULA for App Store / in-app legal links (no session required)
        if (pathname === '/provider/eula' || pathname.startsWith('/provider/eula/')) {
          return finalizePageResponse(request, response);
        }

        // Public: dedicated partner signup entry (redirects to /signup?type=provider)
        if (pathname === '/provider/signup') {
          return finalizePageResponse(request, response);
        }

        if (!user) {
          return redirectToLogin(`${pathname}${request.nextUrl.search}`);
        }

        // Allow customers to access onboarding
        if (pathname === '/provider/onboarding' || pathname.startsWith('/provider/onboarding/')) {
          return finalizePageResponse(request, response);
        }

        const userRole = await getUserRole(user.id);

        if (!userRole) {
          // Slow DB must not bounce signed-in providers home mid-setup; provider/layout.tsx
          // RoleGuard + ProviderPortalGate still enforce role client-side, APIs server-side.
          if (roleLookupTimedOut) {
            return finalizePageResponse(request, response);
          }
          return redirectToHome();
        }

        if (userRole === 'provider_onboarding') {
          if (isProviderOnboardingRouteAllowed(pathname)) {
            return finalizePageResponse(request, response);
          }
          return NextResponse.redirect(new URL('/provider/get-started', request.url));
        }

        // Existing providers (and admins) proceed; everyone else starts onboarding.
        if (!['provider_owner', 'provider_staff', 'superadmin'].includes(userRole)) {
          return NextResponse.redirect(new URL('/provider/onboarding', request.url));
        }
        return finalizePageResponse(request, response);
      } catch (error) {
        console.error("Error in provider route proxy:", error);
        return redirectToHome();
      }
    }

    // Admin routes - require admin role (any of ALL_ADMIN_ROLES); unauthenticated → admin login
    if (pathname.startsWith('/admin')) {
      try {
        if (!user) {
          // Send to dedicated admin login so user sees "Admin sign in", not global login modal
          const adminLoginUrl = new URL('/admin/login', request.url);
          adminLoginUrl.searchParams.set('next', pathname);
          return NextResponse.redirect(adminLoginUrl);
        }

        const userRole = await getUserRole(user.id);

        if (!userRole) {
          console.warn("User role not found for admin route access");
          return redirectToHome();
        }

        // Allow any admin role (superadmin + section admins); RoleGuard enforces section access client-side
        if (!(ALL_ADMIN_ROLES as readonly string[]).includes(userRole as (typeof ALL_ADMIN_ROLES)[number])) {
          return redirectToHome();
        }

        response.headers.set('X-Robots-Tag', 'noindex, nofollow');
        return finalizePageResponse(request, response);
      } catch (error) {
        console.error("Error in admin route proxy:", error);
        // On error, redirect to home instead of causing 500
        return redirectToHome();
      }
    }

    // Default: allow through (for any other routes we haven't explicitly handled)
    return finalizePageResponse(request, response);
  } catch (innerError) {
    console.error("Error in proxy auth logic:", innerError);
    const failUrl = new URL('/', request.nextUrl.origin);
    failUrl.searchParams.set('auth_error', '1');
    return NextResponse.redirect(failUrl);
  }
  } catch (error) {
    console.error("Unexpected error in proxy:", error);
    return new NextResponse('Service Unavailable', { status: 503 });
  }
}

export const config = {
  matcher: [
    '/api/:path*',
    '/((?!_next/static|_next/image|favicon.ico|robots.txt|sitemap.xml|manifest.webmanifest|\\.well-known/workflow/|.*\\.(?:svg|png|jpg|jpeg|gif|webp|webmanifest)$).*)',
  ],
};
