"use client";

import { useEffect } from "react";

/**
 * Boot splash. The overlay is part of the server HTML (see `#app-splash` in
 * globals.css), so it is painted with the very first frame and the app never
 * flashes through a half-styled, half-hydrated page on the way in. This
 * component's only job is to take it away again.
 *
 * The gate script in app/layout.tsx hides it before paint for anyone who has
 * already seen it this session. That attribute is checked here before a timer is
 * ever opened, so a repeat visit costs nothing.
 *
 * The hold is a fixed brand moment rather than a readiness gate: ten seconds,
 * counted from navigation start, then a cross-fade onto the page. Nothing the
 * page loads can shorten it, and the page being ready early cannot cut it short.
 *
 * Two safety nets back the overlay up, because a splash that can strand the
 * page is worse than no splash at all:
 *
 *  - The gate script records the "seen" mark while the HTML is still parsing,
 *    not after hydration. A reload that lands before the first page finished
 *    hydrating - the normal case in development, where the first compile of a
 *    route can take seconds - still skips the splash instead of paying for it
 *    a second time.
 *  - globals.css retires the overlay on a pure-CSS timer, so a client bundle
 *    that never loads cannot leave the visitor staring at it forever.
 */
const SPLASH_KEY = "bc-splash-shown";
/** Total time the mark stays up, measured from navigation start. */
const HOLD_MS = 10000;
/** Never less than this after paint, so a slow hydration cannot cause a blink. */
const MIN_ON_SCREEN_MS = 1200;
const FADE_MS = 380;

export default function SplashScreen() {
  useEffect(() => {
    const root = document.documentElement;
    if (root.dataset.splash === "off") return;

    try {
      window.sessionStorage.setItem(SPLASH_KEY, "1");
    } catch {
      // Storage blocked (private mode, embedded webview): the splash simply
      // shows on every visit instead of failing closed.
    }

    let hidden: ReturnType<typeof setTimeout> | undefined;

    // Counted from navigation start, not from mount: hydration time is part of
    // the wait the visitor has already sat through, so billing it again here
    // would stretch a slow first load well past the ten seconds asked for. The
    // floor covers the opposite case, where hydration itself was the slow part
    // and there would otherwise be no splash left to see.
    const hold = setTimeout(() => {
      root.dataset.splash = "leaving";
      hidden = setTimeout(() => {
        root.dataset.splash = "off";
      }, FADE_MS);
    }, Math.max(MIN_ON_SCREEN_MS, HOLD_MS - performance.now()));

    return () => {
      clearTimeout(hold);
      if (hidden) clearTimeout(hidden);
      // A remount caught mid-fade would otherwise leave the overlay fully
      // transparent yet still covering the page and swallowing clicks.
      if (root.dataset.splash === "leaving") root.dataset.splash = "off";
    };
  }, []);

  return (
    <div id="app-splash" aria-hidden="true">
      <img
        src="/images/brand/bharatclap-mark-3d.png"
        alt=""
        width={1235}
        height={1274}
        decoding="async"
      />
    </div>
  );
}
