import type { NextConfig } from "next";

const nextConfig = {
  output: 'standalone',
  // Next 16 blocks its own dev assets — including the client that hydrates the
  // page — when the browser reaches the dev server by a host it was not
  // started on, which leaves a fully rendered but completely dead page.
  // Both loopback names are in normal use here, so both are allowed in dev,
  // along with the LAN address phones on this network reach the server on.
  allowedDevOrigins: ['127.0.0.1', 'localhost', '192.168.1.3'],
  // Match the auth-service express.json limit so base64 image payloads
  // (provider selfie/profile uploads) proxied through /api/* are not rejected
  // by Next's default 1MB body limit (which surfaces as a 500 to the client).
  experimental: {
    bodySizeLimit: '15mb',
  },
  // The build no longer tolerates type errors.
  //
  // `ignoreBuildErrors: true` meant a broken type could reach production as
  // long as Turbopack managed to compile it — the build reported success and
  // the mistake only surfaced at runtime. `npm run typecheck` was already a
  // hard gate in CI, so this only closed the gap where a local build silently
  // shipped a type error.
  typescript: {
    ignoreBuildErrors: false,
  },
  // ESLint is handled by `npm run lint:baseline` (see scripts/check-lint-baseline.mjs),
  // which is a hard gate in CI with a ratcheting baseline. It is not run during
  // the build because the backlog is large enough that the build would be
  // blocked on every unrelated change.
  eslint: {
    ignoreDuringBuilds: true,
  },
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'images.pexels.com',
      },
      {
        protocol: 'https',
        hostname: 'images.unsplash.com',
      },
      {
        protocol: 'https',
        hostname: 'res.cloudinary.com',
      },
      {
        protocol: 'https',
        hostname: 'img.icons8.com',
      },
      {
        protocol: 'https',
        hostname: '*.icons8.com',
      },
      {
        protocol: 'https',
        hostname: '**.pexels.com',
      },
      {
        protocol: 'http',
        hostname: 'localhost',
        port: '5000',
      },
      {
        protocol: 'http',
        hostname: '127.0.0.1',
        port: '5000',
      },
    ],
  },
  turbopack: {
    root: __dirname,
  },
  // ponytail: security headers for Cloudflare audit compliance
  async headers() {
    // The Content-Security-Policy is assembled from the origins the app
    // actually talks to, so it stays readable and stays correct when a vendor
    // is added. `unsafe-inline` is still needed for scripts: Next.js injects
    // inline bootstrap scripts and the app renders styled-components and
    // Tailwind inline styles. Moving to a nonce-based policy (Next 16 supports
    // it through middleware) is the next step; everything else here is already
    // locked down.
    const apiOrigin = (() => {
      const raw = process.env.NEXT_PUBLIC_API_URL || '';
      if (!raw) return '';
      try {
        return new URL(raw).origin;
      } catch {
        return '';
      }
    })();

    const csp = [
      "default-src 'self'",
      `script-src 'self' 'unsafe-inline' 'unsafe-eval' https://maps.googleapis.com https://accounts.google.com https://checkout.razorpay.com`,
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https://maps.googleapis.com https://maps.gstatic.com https://*.googleapis.com https://images.pexels.com https://images.unsplash.com https://res.cloudinary.com https://img.icons8.com https://*.icons8.com",
      "font-src 'self' data: https://fonts.gstatic.com",
      `connect-src 'self' ${apiOrigin} https://*.googleapis.com https://accounts.google.com https://oauth2.googleapis.com https://api.bigdatacloud.net https://api.razorpay.com ws: wss:`,
      "frame-src 'self' https://checkout.razorpay.com https://api.razorpay.com https://accounts.google.com",
      "worker-src 'self' blob:",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ]
      .map((directive) => directive.replace(/\s+/g, ' ').trim())
      .join('; ');

    return [
      {
        source: '/(.*)',
        headers: [
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          // X-XSS-Protection was removed from the browser standards: modern
          // browsers ignore it and it has itself been a source of XSS bugs.
          // The Content-Security-Policy below is the control that replaced it.
          { key: 'Content-Security-Policy', value: csp },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(self)' },
          { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
        ],
      },
      // Keep authenticated and auth-entry pages out of browser and bfcache.
      // These must be route headers, not NextResponse.next() response headers:
      // the latter makes Next 16 serve the matched page as a 404.
      ...[
        '/admin/:path*',
        '/provider/:path*',
        '/user/:path*',
        '/login',
        '/signup/:path*',
        '/join-as-provider',
      ].map((source) => ({
        source,
        headers: [
          { key: 'Cache-Control', value: 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0' },
          { key: 'Pragma', value: 'no-cache' },
          { key: 'Expires', value: '0' },
        ],
      })),
    ];
  },
  async rewrites() {
    // Server-side proxy target only -- never shipped to the browser. The
    // http://api-gateway:5000 default is the Compose service DNS name, so a
    // container that forgets API_GATEWAY_INTERNAL_URL still reaches the gateway
    // instead of a developer machine on 127.0.0.1.
    const backendUrl = process.env.API_GATEWAY_INTERNAL_URL || 'http://api-gateway:5000';
    return [
      {
        source: '/uploads/:path*',
        destination: `${backendUrl}/uploads/:path*`,
      },
      {
        source: '/api/:path*',
        destination: `${backendUrl}/api/:path*`,
      },
    ];
  },
} as any;

export default nextConfig;
