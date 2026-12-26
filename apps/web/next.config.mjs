import { createRequire } from 'node:module';
import withBundleAnalyzer from '@next/bundle-analyzer';
import { withSentryConfig } from '@sentry/nextjs';

const require = createRequire(import.meta.url);

/** @type {(config: import('next').NextConfig) => import('next').NextConfig} */
let withWorkflow = (config) => config;
try {
  ({ withWorkflow } = require('workflow/next'));
} catch {
  // workflow SDK not installed — see apps/web/src/workflows/ and WORKFLOWS_ENABLED
}

const analyzer = withBundleAnalyzer({
  enabled: process.env.ANALYZE === 'true',
});

// GitHub-hosted runners have 16GB RAM. Next/Turbopack plus the in-build TypeScript
// pass peaked above that locally, and Actions then reports the step as cancelled.
const isGithubActions = process.env.GITHUB_ACTIONS === 'true';

/**
 * Clickjacking is enforced with CSP `frame-ancestors`, not `X-Frame-Options`.
 * XFO only supports DENY/SAMEORIGIN and Safari has historically honoured XFO
 * over CSP when both are present — so a global SAMEORIGIN header made the
 * advertised salon iframe widget unloadable on third-party sites.
 */
function permissionsPolicyValue(payment = 'payment=(self)') {
  return [
    'camera=(self "https://verify.didit.me")',
    'microphone=(self "https://verify.didit.me")',
    'geolocation=(self)',
    payment,
    'usb=()',
    'magnetometer=()',
    'gyroscope=()',
    'accelerometer=()',
  ].join(', ');
}

function contentSecurityPolicy(frameAncestors = "'self'") {
  return [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://*.sentry.io https://cdn.onesignal.com https://cdn.amplitude.com https://maps.googleapis.com https://api.mapbox.com https://va.vercel-scripts.com https://vercel.live https://challenges.cloudflare.com",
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
    `frame-ancestors ${frameAncestors}`,
  ].join('; ');
}

const EMBEDDABLE_BOOKING_HEADERS = [
  { key: 'Content-Security-Policy', value: contentSecurityPolicy('*') },
  {
    key: 'Permissions-Policy',
    value: permissionsPolicyValue(
      'payment=(self "https://checkout.paystack.com" "https://js.paystack.co")',
    ),
  },
];

/** @type {import('next').NextConfig} */
const nextConfig = {
  // Expose Sentry DSN to client (NEXT_PUBLIC_* from .env.local also work; this ensures it's available)
  env: {
    NEXT_PUBLIC_SENTRY_DSN: process.env.NEXT_PUBLIC_SENTRY_DSN,
  },
  // Enable React strict mode for better performance debugging
  reactStrictMode: true,

  // pdfkit → fontkit ESM hits a Turbopack/@swc/helpers mismatch ("applyDecoratedDescriptor").
  // Externalize so the route uses Node resolution (same pattern as other native-heavy libs).
  serverExternalPackages: ['pdfkit', 'fontkit', 'heic-convert', 'heic-decode', 'libheif-js'],

  // Transpile monorepo packages for proper module resolution
  transpilePackages: [
    "@beautonomi/ui-tokens",
    "@beautonomi/i18n",
    "@beautonomi/phone",
    "@beautonomi/types",
    "@beautonomi/api",
    "@beautonomi/analytics",
    "@beautonomi/config",
    "@beautonomi/utils",
  ],
  
  // Optimize images – Supabase storage: specific host from env, then any *.supabase.co
  images: (() => {
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
    const supabaseHost = supabaseUrl.startsWith('https://')
      ? supabaseUrl.replace(/^https:\/\//, '').replace(/\/$/, '').split('/')[0]
      : null;
    const patterns = [
      {
        protocol: 'https',
        hostname: '*.supabase.co',
        port: '',
        pathname: '/storage/v1/object/public/**',
      },
    ];
    if (supabaseHost && supabaseHost.endsWith('.supabase.co')) {
      patterns.unshift({
        protocol: 'https',
        hostname: supabaseHost,
        port: '',
        pathname: '/storage/v1/object/public/**',
      });
    }
    return {
      formats: ['image/avif', 'image/webp'],
      deviceSizes: [640, 750, 828, 1080, 1200, 1920, 2048, 3840],
      imageSizes: [16, 32, 48, 64, 96, 128, 256, 384],
      minimumCacheTTL: 2592000,
      dangerouslyAllowSVG: true,
      contentDispositionType: 'attachment',
      contentSecurityPolicy: "default-src 'self'; script-src 'none'; sandbox;",
      remotePatterns: patterns,
    };
  })(),

  // Compiler optimizations
  compiler: {
    removeConsole: process.env.NODE_ENV === 'production' ? {
      exclude: ['error', 'warn'],
    } : false,
  },

  // Experimental features for performance
  experimental: {
    // Lowers peak RSS during `next build --webpack` (important on ~7GB CI / default Vercel builders).
    webpackMemoryOptimizations: true,
    ...(isGithubActions
      ? {
          cpus: 1,
          memoryBasedWorkersCount: true,
          workerThreads: true,
          turbopackPluginRuntimeStrategy: 'workerThreads',
        }
      : {}),
    // Exclude @radix-ui/react-select to avoid Turbopack HMR "module factory is not available" errors
    optimizePackageImports: [
      'lucide-react',
      'date-fns',
      '@radix-ui/react-dropdown-menu',
      '@radix-ui/react-dialog',
      '@radix-ui/react-popover',
      '@radix-ui/react-tabs',
      '@radix-ui/react-tooltip',
      '@radix-ui/react-accordion',
      'recharts',
      'sonner',
      'react-icons',
    ],
  },

  // Turbopack config placeholder (required alongside custom webpack when using `next build --turbo` in some setups).
  // Default scripts use Webpack for dev/build so App Router API routes with dynamic segments resolve correctly.
  turbopack: {},

  // Never use a client cacheGroup with a fixed `name: "vendor"` (same logical chunk id for JS + CSS
  // breaks the manifest: the browser loads vendor.css as a script → MIME / SyntaxError).
  // Strip it if present (e.g. stale tooling) and avoid replacing Next's default client splitChunks.
  webpack: (config, { dev, isServer }) => {
    // Cap parallel module work in production builds to avoid OOM on 7–8GB runners (heap alone can exceed RAM).
    if (!dev) {
      config.parallelism = Math.min(config.parallelism ?? 100, 1);
    }
    // Windows dev: persistent webpack filesystem cache under .next/dev/cache/webpack can hit ENOENT
    // (missing *.pack.gz / routes-manifest) after partial deletes or restarts while compiling → 500 ISE.
    // Memory-only cache is slower but avoids a corrupted pack leaving the server unusable until full clean.
    if (dev) {
      config.cache = false;
    }
    if (!isServer && config.optimization?.splitChunks?.cacheGroups) {
      const groups = config.optimization.splitChunks.cacheGroups;
      for (const key of Object.keys(groups)) {
        if (groups[key]?.name === 'vendor') {
          delete groups[key];
        }
      }
    }
    return config;
  },

  // Redirects for canonical legal URLs (mobile apps may link to /terms)
  async redirects() {
    return [
      { source: '/terms', destination: '/terms-and-condition', permanent: true },
      { source: '/terms-of-service', destination: '/terms-and-condition', permanent: true },
      // Legacy clients request /favicon.ico; serve the Beautonomi symbol (same as /icon.svg).
      { source: '/favicon.ico', destination: '/icon.svg', permanent: false },
      // Legacy deletion-cancel links in scheduled emails (pre-public route move).
      {
        source: '/api/account-deletion/cancel',
        destination: '/api/public/account-deletion/cancel',
        permanent: false,
      },
    ];
  },

  // F12 — feature-flagged rewrite that delegates /admin to the Vite SPA once
  // every Next admin page has a SPA equivalent. Set ADMIN_UI_SOURCE=spa and
  // ADMIN_SPA_URL=https://admin.beautonomi.co.za (or preview URL) to flip.
  //
  // Also mirrors the iOS Universal Links file at the legacy root path. Apple probes
  // `/.well-known/apple-app-site-association` first, but some older clients / proxies still
  // hit `/apple-app-site-association` at the root; mirroring avoids broken deep links.
  async rewrites() {
    const universalLinkRewrites = [
      {
        source: '/apple-app-site-association',
        destination: '/.well-known/apple-app-site-association',
      },
    ];
    if (process.env.ADMIN_UI_SOURCE !== 'spa' || !process.env.ADMIN_SPA_URL) {
      return universalLinkRewrites;
    }
    const spa = process.env.ADMIN_SPA_URL.replace(/\/$/, '');
    return [
      ...universalLinkRewrites,
      { source: '/admin', destination: spa },
      { source: '/admin/:path*', destination: `${spa}/:path*` },
    ];
  },

  // Headers for caching & security
  async headers() {
    return [
      // Android App Links — Google Play requires application/json and a 200 (no redirect) at this path per host.
      {
        source: '/.well-known/assetlinks.json',
        headers: [{ key: 'Content-Type', value: 'application/json; charset=utf-8' }],
      },
      // iOS Universal Links — Apple requires `application/json` at this exact path (no extension) with no redirects.
      // Without this, Safari will not open the Beautonomi / Beautonomi Partner apps from https:// links.
      {
        source: '/.well-known/apple-app-site-association',
        headers: [
          { key: 'Content-Type', value: 'application/json; charset=utf-8' },
          { key: 'Cache-Control', value: 'public, max-age=3600' },
        ],
      },
      // Legacy path: some older iOS versions fetched `apple-app-site-association` at the site root.
      // Apple's CDN now always probes `/.well-known/...` first but mirroring the content here is cheap
      // and keeps downgrade paths working.
      {
        source: '/apple-app-site-association',
        headers: [
          { key: 'Content-Type', value: 'application/json; charset=utf-8' },
          { key: 'Cache-Control', value: 'public, max-age=3600' },
        ],
      },
      // Admin SPA static chunks (Vite) — long cache; hashed filenames.
      {
        source: '/admin/assets/:path*',
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, max-age=31536000, immutable',
          },
        ],
      },
      // Admin HTML shell — short TTL when SPA routing is enabled (see `src/proxy.ts` + admin cutover docs).
      {
        source: '/admin/:path*',
        headers: [
          {
            key: 'Cache-Control',
            value: 'private, no-cache, no-store, must-revalidate',
          },
          { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
        ],
      },
      // Low-search-value policy pages should be crawlable enough to see noindex,
      // but must not compete with the public marketplace pages in Google/Bing.
      {
        source: '/cookie-policy',
        headers: [
          { key: 'X-Robots-Tag', value: 'noindex, follow, noarchive' },
          { key: 'Cache-Control', value: 's-maxage=3600, stale-while-revalidate=86400' },
        ],
      },
      {
        source: '/manifest.webmanifest',
        headers: [
          { key: 'Content-Type', value: 'application/manifest+json; charset=utf-8' },
          { key: 'Cache-Control', value: 'public, max-age=3600, stale-while-revalidate=86400' },
        ],
      },
      {
        source: '/icon.svg',
        headers: [
          { key: 'Cache-Control', value: 'public, max-age=31536000, immutable' },
        ],
      },
      // CORS for public booking / search endpoints — open to all origins so that
      // express booking links embedded in third-party sites work correctly.
      {
        source: '/api/public/:path*',
        headers: [
          { key: 'Access-Control-Allow-Origin', value: '*' },
          { key: 'Access-Control-Allow-Methods', value: 'GET, POST, OPTIONS' },
          { key: 'Access-Control-Allow-Headers', value: 'Content-Type, Authorization, X-Requested-With, X-App' },
          { key: 'Access-Control-Max-Age', value: '86400' },
        ],
      },
      // CORS for authenticated/admin API routes — restrict to known origins.
      // React Native mobile apps do not send Origin headers so they are unaffected.
      {
        source: '/api/:path*',
        headers: [
          {
            key: 'Access-Control-Allow-Origin',
            value: process.env.NEXT_PUBLIC_APP_URL || 'https://beautonomi.co.za',
          },
          { key: 'Access-Control-Allow-Methods', value: 'GET, POST, PUT, PATCH, DELETE, OPTIONS' },
          { key: 'Access-Control-Allow-Headers', value: 'Content-Type, Authorization, X-Requested-With, X-App' },
          { key: 'Access-Control-Allow-Credentials', value: 'true' },
          { key: 'Access-Control-Max-Age', value: '86400' },
        ],
      },
      {
        source: '/:path*',
        headers: [
          { key: 'X-DNS-Prefetch-Control', value: 'on' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          // HSTS: enforce HTTPS for 1 year, include subdomains
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=31536000; includeSubDomains; preload',
          },
          {
            key: 'Permissions-Policy',
            value: permissionsPolicyValue(),
          },
          // Next.js requires 'unsafe-inline' for runtime styles. 'unsafe-eval' is
          // required by Mapbox GL JS and some analytics SDKs.
          // TODO: Migrate to nonce-based CSP when Next.js stable nonce support lands.
          {
            key: 'Content-Security-Policy',
            value: contentSecurityPolicy("'self'"),
          },
        ],
      },
      // Later matches override the same header keys. These public booking
      // surfaces must be frameable on third-party salon sites.
      {
        source: '/book/:path*',
        headers: EMBEDDABLE_BOOKING_HEADERS,
      },
      {
        source: '/booking',
        has: [{ type: 'query', key: 'embed', value: '1' }],
        headers: EMBEDDABLE_BOOKING_HEADERS,
      },
      {
        source: '/booking/on-demand/:path*',
        headers: EMBEDDABLE_BOOKING_HEADERS,
      },
      {
        source: '/checkout/success',
        headers: EMBEDDABLE_BOOKING_HEADERS,
      },
      {
        source: '/checkout/cancelled',
        headers: EMBEDDABLE_BOOKING_HEADERS,
      },
      {
        source: '/auth/callback',
        headers: EMBEDDABLE_BOOKING_HEADERS,
      },
      {
        source: '/embed/:path*',
        headers: [
          { key: 'Cache-Control', value: 'public, max-age=3600' },
          { key: 'Access-Control-Allow-Origin', value: '*' },
        ],
      },
      // Do not set Cache-Control on `/_next/static/*` — Next.js applies hashed-filename caching;
      // overriding it triggers a production warning and can fight the framework defaults.
      {
        source: '/images/:path*',
        headers: [
          {
            key: 'Cache-Control',
            value: 'public, max-age=31536000, immutable',
          },
        ],
      },
      // Cache public API routes at the edge
      {
        source: '/api/public/home',
        headers: [
          {
            key: 'Cache-Control',
            value: 's-maxage=60, stale-while-revalidate=300',
          },
        ],
      },
      // Auth-sensitive public routes (holds, gift-card balance lookups, ads event ingestion)
      // must never be shared-cached: excluded via negative lookahead below and pinned to
      // no-store explicitly. Route handlers ALSO set no-store (belt and braces; see
      // launch-readiness-regression.test.ts "public cache rule excludes auth-sensitive routes").
      {
        source: '/api/public/:path((?!booking-holds|gift-cards|ads/).*)',
        headers: [
          {
            key: 'Cache-Control',
            value: 's-maxage=30, stale-while-revalidate=300',
          },
        ],
      },
      {
        source: '/api/public/:scope(booking-holds|gift-cards|ads)/:path*',
        headers: [
          { key: 'Cache-Control', value: 'private, no-store, no-cache, must-revalidate' },
          { key: 'Vary', value: 'Authorization, Cookie' },
        ],
      },
      {
        source: '/api/public/booking-holds',
        headers: [
          { key: 'Cache-Control', value: 'private, no-store, no-cache, must-revalidate' },
          { key: 'Vary', value: 'Authorization, Cookie' },
        ],
      },
    ];
  },
};

const configWithAnalyzer = analyzer(nextConfig);
const configWithWorkflow = withWorkflow(configWithAnalyzer);

/** When unset, source maps / release upload are skipped — keep the webpack plugin quiet (avoids CI noise). */
const sentryAuthToken = process.env.SENTRY_AUTH_TOKEN;

export default withSentryConfig(configWithWorkflow, {
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
  authToken: sentryAuthToken,
  silent: !sentryAuthToken,
  widenClientFileUpload: true,
});
