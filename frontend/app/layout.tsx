import type { Metadata } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import Script from "next/script";
import "./globals.css";
import StyledComponentsRegistry from "./AntdRegistry";
import { ConfigProvider, App } from "antd";
import { AuthProvider } from "@/context/AuthContext";
import { CartProvider } from "@/context/CartContext";
import { SettingsProvider } from "@/context/SettingsContext";
import { normalizePlatformSettings, type NormalizedPlatformSettings } from "@/utils/platformSettings";
import { createMetadata } from "@/utils/seo";
import AppBootstrap from "@/components/common/AppBootstrap";
import ErrorBoundary from "@/components/common/ErrorBoundary";
import { GoogleOAuthProvider } from "@react-oauth/google";
import OtpAlertModalClient from "@/components/common/OtpAlertModalClient";
import { GoogleMapsProvider } from "@/components/common/GoogleMapsProvider";
import NetworkStatusBanner from "@/components/common/NetworkStatusBanner";
import CookieConsentBanner from "@/components/common/CookieConsentBanner";
import SplashScreen from "@/components/common/SplashScreen";
import { ChatProvider } from "@/context/ChatContext";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

/**
 * Root metadata.
 *
 * It deliberately sets no canonical URL: a canonical declared here would be
 * inherited by every route that does not declare its own, which would point
 * unrelated pages at the homepage. Each public page carries its own canonical
 * through `createMetadata({ path })`; this layer only supplies the site-wide
 * defaults (metadata base, application name, social cards, robots policy).
 */
const ROOT_TITLE = "BharatClap — Book Trusted Home Service Professionals in Bengaluru";
const ROOT_DESCRIPTION =
  "India's trusted home services platform. Book verified professionals for AC repair, plumbing, electrical, cleaning, beauty services and more at your doorstep.";

const rootMetadata = createMetadata({
  title: ROOT_TITLE,
  description: ROOT_DESCRIPTION,
  keywords: [
    "home services Bengaluru",
    "AC repair Bengaluru",
    "plumber near me",
    "electrician near me",
    "home cleaning Bengaluru",
    "beauty services at home",
    "book home service online",
  ],
});

export const metadata: Metadata = {
  ...rootMetadata,
  // The openGraph url is resolved per route from the metadata base, so a page
  // that declares its own metadata (or none at all) never inherits the
  // homepage URL as its own.
  openGraph: { ...(rootMetadata.openGraph as Record<string, unknown>), url: undefined },
  icons: {
    // favicon.ico (32/48/256 in one file) is what browsers request by default;
    // the jpg stays as the high-resolution source for tabs that support it.
    // PWA/notification sizes live in app/manifest.ts, not here.
    icon: ['/favicon.ico?v=1', '/favicon.jpg'],
    apple: '/favicon.jpg',
  },
};

/**
 * Server-side base URL for the API gateway. Computed here (mirroring the
 * server branch of config/api) instead of importing @/config/api, so this
 * server component never pulls the axios/socket/auth client graph into the
 * layout module — that breaks SSR router initialization.
 *
 * No loopback default: NEXT_PUBLIC_BACKEND_URL used to leak a developer machine
 * into the built server bundle. API_GATEWAY_INTERNAL_URL is a server-only var
 * (http://api-gateway:5000 in Compose); when it is missing the settings fetch
 * below rejects, getSettings() returns null and the page renders without
 * server-seeded settings instead of calling localhost.
 */
const SERVER_API_BASE = process.env.API_GATEWAY_INTERNAL_URL
  ? `${process.env.API_GATEWAY_INTERNAL_URL}/api`
  : '';

/**
 * Fetch the public settings on the server so the initial HTML already carries
 * the real logo/name. Cached via ISR (revalidate 300s); on any failure we fall
 * back to defaults so the layout never blocks on the settings service.
 */
async function getSettings(): Promise<NormalizedPlatformSettings | null> {
  if (!SERVER_API_BASE) {
    console.error(
      '[layout] API_GATEWAY_INTERNAL_URL is unset - skipping the server-side platform settings fetch.'
    );
    return null;
  }
  try {
    const res = await fetch(`${SERVER_API_BASE}/v1/public/settings`, {
      next: { revalidate: 300 },
    });
    if (!res.ok) return null;
    return normalizePlatformSettings(await res.json());
  } catch {
    return null;
  }
}

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const initialSettings = await getSettings();
  return (
    <html
      lang="en"
      className={`${geistSans.variable} ${geistMono.variable} h-full antialiased`}
      suppressHydrationWarning
    >
      <body className="min-h-full flex flex-col" suppressHydrationWarning>
        {/* Runs before first paint. The splash is visible in the server HTML on
            purpose — gating it behind hydration would let the page paint first,
            which is exactly what a splash exists to prevent — so the one thing
            that must happen ahead of paint is retiring it for repeat visits.
            The mark is written here rather than in the component because the
            component only runs after hydration: a reload that lands while the
            first page is still hydrating would otherwise find no mark, pay for
            the splash again, and look like it was stuck. Same session key the
            component writes on dismiss. */}
        <Script id="bharatclap-splash-gate" strategy="beforeInteractive">
          {`try{if(sessionStorage.getItem('bc-splash-shown')){document.documentElement.setAttribute('data-splash','off')}else{sessionStorage.setItem('bc-splash-shown','1')}}catch(e){}`}
        </Script>
        <SplashScreen />
        <Script src="https://checkout.razorpay.com/v1/checkout.js" strategy="lazyOnload" />
        <StyledComponentsRegistry>
          <ConfigProvider
            theme={{
              token: {
                colorPrimary: "#1D2B83",
                borderRadius: 8,
              },
            }}
          >
            {(() => {
              const googleClientId = process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID;
              const hasValidGoogleClientId = Boolean(googleClientId && googleClientId !== "YOUR_GOOGLE_CLIENT_ID" && googleClientId.trim() !== "");
              const appContent = (
                <GoogleMapsProvider>
                  <App>
                    <AuthProvider>
                      <SettingsProvider initialSettings={initialSettings}>
                        <CartProvider>
                          <ChatProvider>
                            <AppBootstrap />
                            <OtpAlertModalClient />
                            <NetworkStatusBanner />
                            <CookieConsentBanner />
                            {children}
                          </ChatProvider>
                        </CartProvider>
                      </SettingsProvider>
                    </AuthProvider>
                  </App>
                </GoogleMapsProvider>
              );

              return (
                <ErrorBoundary>
                  {hasValidGoogleClientId ? (
                    <GoogleOAuthProvider clientId={googleClientId!}>
                      {appContent}
                    </GoogleOAuthProvider>
                  ) : (
                    appContent
                  )}
                </ErrorBoundary>
              );
            })()}
          </ConfigProvider>
        </StyledComponentsRegistry>
      </body>
    </html>
  );
}
