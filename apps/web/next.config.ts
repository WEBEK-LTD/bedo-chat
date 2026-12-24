import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';
import { storageOrigin, WEB_HEADERS, webCsp } from './csp.mjs';
import { apiOrigin } from './front.mjs';

const appDir = path.dirname(fileURLToPath(import.meta.url));

/** Loaded by NestJS, Fastify or pg only when a feature Bedo Chat does not use is turned on. */
const OPTIONAL_PACKAGES = [
  'class-validator',
  'class-transformer',
  '@nestjs/microservices',
  '@nestjs/microservices/microservices-module.js',
  '@nestjs/websockets',
  '@nestjs/websockets/socket-module.js',
  '@nestjs/platform-express',
  '@fastify/static',
  '@fastify/view',
  'pg-native',
];

// D-31: the Content-Security-Policy allows profile pictures only from this exact storage origin; a wrong value
// fails the build here instead of breaking pictures in production.
if (process.env.NEXT_PUBLIC_STORAGE_ORIGIN) {
  storageOrigin(process.env.NEXT_PUBLIC_STORAGE_ORIGIN);
}

// D-74: the address of the API's program on the owner's server. When a build is given one, the site's /api route passes
// requests on to it, and the API itself is not built into the site. Without it (as today) nothing here changes.
const apiServer = process.env.BEDO_API_ORIGIN ? apiOrigin(process.env.BEDO_API_ORIGIN) : null;

const securityHeaders = Object.entries(WEB_HEADERS).map(([key, value]) => ({ key, value }));
// D-31: the policy that Netlify sends with the ready pages (D-75), here for what the server answers itself: "not found",
// and every page in development. The API's answers are data and need none.
const policy = webCsp({ storage: process.env.NEXT_PUBLIC_STORAGE_ORIGIN || undefined, dev: process.env.NODE_ENV === 'development' });

const config: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // The site never uses next/image (pictures are plain <img> tags from signed storage links), so Next.js's image
  // optimisation endpoint (/_next/image) is switched off: it serves nothing here and removes a whole class of
  // server-side advisories (e.g. the 2026-10 Image Optimization remote code execution in Next.js <= 16.4.0).
  images: { unoptimized: true },
  // D-36: the API (app/api/[[...path]]) is bundled into the web app's server function. Native password hashing
  // and the Postgres driver stay Node.js packages loaded at run time (in Next.js's default list of server
  // packages, and dependencies of this app so they resolve from here). The API reads no files at run time.
  serverExternalPackages: ['@node-rs/argon2', '@node-rs/bcrypt', 'pg'],
  outputFileTracingRoot: path.join(appDir, '../..'),
  turbopack: {
    resolveAlias: {
      // Optional packages NestJS, Fastify and pg load only for features Bedo Chat does not use.
      ...Object.fromEntries(OPTIONAL_PACKAGES.map((name) => [name, './app/api/_optional/absent.js'])),
      ...(apiServer ? { '@bedo/api/serverless': './app/api/_on-server/serverless.ts' } : {}),
    },
  },
  env: apiServer ? { BEDO_API_ORIGIN: apiServer } : {},
  // Local development only (`next dev`): the Admin Dashboard's own dev server (port 3001, basePath /admin) is shown
  // under this site's /admin, so the dashboard, the web app and the API share one origin as in production
  // (D-36). Production builds have no rewrites: Netlify serves the admin's static export from public/admin.
  async rewrites() {
    if (process.env.NODE_ENV !== 'development') {
      return [];
    }
    const admin = 'http://localhost:3001';
    return {
      beforeFiles: [
        { source: '/admin', destination: `${admin}/admin` },
        { source: '/admin/:path*', destination: `${admin}/admin/:path*` },
      ],
      afterFiles: [],
      fallback: [],
    };
  },
  async headers() {
    return [
      { source: '/:path*', headers: securityHeaders },
      { source: '/((?!api/|api$).*)', headers: [{ key: 'Content-Security-Policy', value: policy }] },
    ];
  },
};

export default config;
