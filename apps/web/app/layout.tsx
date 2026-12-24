import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { THEME_SCRIPT } from '../csp.mjs';
import { SessionProvider } from './_lib/session';
import './globals.css';

export const metadata: Metadata = {
  title: 'Bedo Family',
  applicationName: 'Bedo Family',
  // Private academy application: never indexed by search engines.
  robots: { index: false, follow: false },
  // Phase 13 (D-46): installable from the browser ("Add to Home Screen" / "Install app"). On iPhone and iPad, Web
  // Push works only for the site added to the Home Screen, which needs this manifest. Static files in public/.
  manifest: '/manifest.webmanifest',
  icons: {
    icon: [
      // D-54: the Bedo Family brand icon.
      { url: '/favicon.ico', sizes: '16x16 32x32 48x48' },
      { url: '/icons/bedo-icon.svg', type: 'image/svg+xml' },
      { url: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
    ],
    apple: [{ url: '/icons/apple-touch-icon.png', sizes: '180x180' }],
  },
  appleWebApp: { capable: true, title: 'Bedo Family', statusBarStyle: 'default' },
  // 2026-12-11: Safari on iPhone shows Apple's Smart App Banner (Open / Get the Bedo Family app). Never shown inside the
  // app itself or in other browsers.
  itunes: { appId: '6821603088' },
  formatDetection: { telephone: false },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#ffffff' },
    { media: '(prefers-color-scheme: dark)', color: '#131c27' },
  ],
};

/**
 * D-75: the pages are made once, when the site is built, and are the same for everybody. So they come from Netlify's
 * nearest city at once, and nothing in here may ask who is there (no cookies, no headers): that is the browser's part.
 */
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    // The script below sets data-theme before React takes the page over.
    <html lang="en" dir="ltr" suppressHydrationWarning>
      <head>
        {/* D-48: the theme the person chose (Settings -> Appearance), so the first paint is already right. */}
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body>
        <SessionProvider>{children}</SessionProvider>
      </body>
    </html>
  );
}
