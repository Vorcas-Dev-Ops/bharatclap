/**
 * The BharatClap service worker.
 *
 * The app ships an installable web-app manifest, but without a service worker
 * the manifest promised an offline experience that did not exist: opening the
 * installed app with no connection produced a browser error page.
 *
 * This worker is deliberately conservative:
 *
 *   - It NEVER touches API traffic. A cached booking, a cached price or a
 *     cached profile would be worse than no answer at all, and the session
 *     cookie must never be stored in a cache.
 *   - Navigation requests are network-first with a cached offline page as the
 *     fallback, so a live page is always the live page.
 *   - Static build output is cache-first, because it is immutable and
 *     content-hashed.
 */

const VERSION = 'bc-v1';
const STATIC_CACHE = `${VERSION}-static`;
const PAGES_CACHE = `${VERSION}-pages`;

const OFFLINE_URL = '/offline.html';

/** The static assets worth keeping offline. */
const PRECACHE_URLS = [OFFLINE_URL, '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(STATIC_CACHE)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .catch(() => undefined)
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== STATIC_CACHE && key !== PAGES_CACHE)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

/** True for requests that must never be served from a cache. */
const isApiRequest = (url) => url.pathname.startsWith('/api');

const isImmutableAsset = (url) =>
  url.pathname.startsWith('/_next/static/') ||
  url.pathname.startsWith('/icons/') ||
  url.pathname.startsWith('/_next/image');

self.addEventListener('fetch', (event) => {
  const request = event.request;

  // Only GET is cacheable, and API traffic is never cached.
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }

  if (url.origin !== self.location.origin) return;
  if (isApiRequest(url)) return;

  // Immutable, content-hashed build output: cache first.
  if (isImmutableAsset(url)) {
    event.respondWith(
      caches.match(request).then(
        (cached) =>
          cached ||
          fetch(request).then((response) => {
            if (response && response.status === 200 && response.type === 'basic') {
              const copy = response.clone();
              caches.open(STATIC_CACHE).then((cache) => cache.put(request, copy));
            }
            return response;
          })
      )
    );
    return;
  }

  // Navigations: network first, offline page as the fallback.
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response && response.status === 200 && response.type === 'basic') {
            const copy = response.clone();
            caches.open(PAGES_CACHE).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() =>
          caches.match(request).then((cached) => cached || caches.match(OFFLINE_URL))
        )
    );
  }
});