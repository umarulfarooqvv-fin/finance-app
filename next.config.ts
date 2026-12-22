import type { NextConfig } from 'next';

/* ===========================================================================
   Security headers follow the blueprint's L10 set, tightened for a finance
   app. The microphone and location are allowed for this origin only.
   "Speak the entry" (components/entry/voice-input) uses the Web Speech API,
   which needs the `microphone` permission: with `microphone=()` Safari and
   Chrome both fail it with `not-allowed` before ever asking. The entry form
   notes where a purchase was made, which `geolocation=()` refuses the same way.

   The camera stays denied. Attaching a photo is an <input type="file">, which
   hands off to the phone's own camera and is not governed by this policy.

   Referrer-Policy matters more here than it looks. It is the header that stops
   a token-bearing URL leaking into a third party's referrer log.
   =========================================================================== */

const securityHeaders = [
  // The app is never legitimately embedded. Both headers, because older
  // browsers honour only the first and modern ones only the second.
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Content-Security-Policy', value: "frame-ancestors 'none'" },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(self), geolocation=(self), interest-cohort=()' },
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  // Re-enable once the route tree stops moving; while pages are being added
  // typed routes reject every href that has no page yet.
  typedRoutes: false,

  // Loaded with Node's own require rather than bundled: it carries a large
  // embedded WebAssembly decoder that gains nothing from bundling.
  serverExternalPackages: ['heic-convert'],

  experimental: {
    // Skeleton-first navigation: a route re-visited inside 30s renders from
    // the client cache with no server round-trip, and any revalidatePath from
    // a write busts it immediately. Pairs with the loading.tsx files.
    staleTimes: { dynamic: 30, static: 180 },
  },

  /* Where an assistant looks to learn how to sign in. Rewritten rather than
     put in app/.well-known, which TypeScript's globs skip as a hidden folder. */
  async rewrites() {
    return [
      { source: '/.well-known/oauth-authorization-server', destination: '/api/oauth/metadata' },
      { source: '/.well-known/oauth-protected-resource', destination: '/api/oauth/resource' },
      { source: '/.well-known/oauth-protected-resource/api/mcp', destination: '/api/oauth/resource' },
    ];
  },

  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};

export default nextConfig;
