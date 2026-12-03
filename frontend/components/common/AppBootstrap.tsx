"use client";

/**
 * The application bootstrap.
 *
 * Mounted once in the root layout, this component owns the side effects that
 * have to happen exactly once per page load.
 *
 * It used to be called `AxiosInterceptor`, and it really did two unrelated
 * things: it installed the axios interceptors on the bare `axios` module, and
 * it kicked off the city catalogue fetch. The interceptors are now part of the
 * single shared client in `config/api.ts`, so all that is left here is the
 * city bootstrap.
 */

import { useEffect } from 'react';
import { fetchCities } from '@/config/cities';
import { installFetchPatch } from '@/utils/httpClient';
import { installErrorReporter } from '@/utils/errorReporter';

export default function AppBootstrap() {
  useEffect(() => {
    // Route every browser request aimed at the API through the shared session
    // contract (cookie + bearer token + CSRF header + 401 refresh). This has
    // to happen before any component issues a request, so it runs first.
    installFetchPatch();

    // Report uncaught exceptions and unhandled promise rejections to the
    // gateway. Without this a crash on a customer's screen is visible to
    // nobody outside that browser.
    installErrorReporter();

    // Fire-and-forget: the city pickers fall back to the bundled list until
    // the admin-configured catalogue arrives, so a failure here is not fatal.
    fetchCities();

    // The service worker only runs in production: in development it would
    // serve stale bundles and fight with the dev server's hot reload.
    if (process.env.NODE_ENV === 'production' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {
        // A failed registration only costs the offline fallback.
      });
    }
  }, []);

  return null;
}