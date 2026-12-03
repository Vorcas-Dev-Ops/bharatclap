"use client";

/**
 * Browser error reporting.
 *
 * Until now a JavaScript exception on a customer's screen was invisible: the
 * page broke, the console printed something, and nobody outside that browser
 * ever heard about it. This module is the missing tap.
 *
 * How it behaves:
 *
 *   * `window.onerror` and `unhandledrejection` feed a small queue.
 *   * Identical errors are collapsed (one crash loop must not become a
 *     thousand rows).
 *   * The queue is flushed as one batched request, on a timer, and again
 *     immediately when the page is hidden or unloaded.
 *   * The report is diagnostic, so it is never retried: a failing report
 *     endpoint must not turn into a loop of failing requests.
 *
 * The endpoint is validated server-side (see
 * `shared/src/utils/clientErrorLog.ts`), so this module only has to be
 * reasonable about what it sends.
 */

import { API_BASE } from '@/utils/apiBase';

const ENDPOINT = `${API_BASE}/client-errors`;

/** How long an error waits in the queue before it is sent. */
const FLUSH_DELAY_MS = 5000;

/** The queue never holds more than this; the oldest entries are dropped. */
const MAX_QUEUE = 20;

/** How many errors travel in one request. */
const MAX_BATCH = 5;

/** The same error inside this window is reported once. */
const DEDUPE_WINDOW_MS = 60_000;

/** How many fingerprints are remembered for de-duplication. */
const MAX_SEEN = 200;

export type ClientErrorCategory = 'user' | 'provider';

export interface ClientErrorReport {
  message: string;
  stack?: string;
  path?: string;
  category?: ClientErrorCategory;
  source?: string;
  context?: Record<string, string | number | boolean>;
}

interface QueuedError extends ClientErrorReport {
  source: string;
}

let installed = false;
let queue: QueuedError[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let sending = false;

const seen = new Map<string, number>();

/** The partner app reports under the provider category, so the NOC views can
 *  tell a customer-side crash from a partner-side one. */
const categoryForPath = (path: string): ClientErrorCategory =>
  /^\/(provider|partner|admin)(\/|$)/.test(path) ? 'provider' : 'user';

const fingerprint = (error: QueuedError): string => {
  const frame = (error.stack || '').split('\n')[1] || '';
  return `${error.message}::${frame}`;
};

/**
 * True when this error was already reported recently.
 *
 * A render loop or a failed poll would otherwise produce the same row over
 * and over, and the log table -- which the NOC views read -- would drown in
 * it.
 */
const isDuplicate = (error: QueuedError): boolean => {
  const key = fingerprint(error);
  const now = Date.now();
  const last = seen.get(key);
  if (last !== undefined && now - last < DEDUPE_WINDOW_MS) return true;

  seen.set(key, now);
  if (seen.size > MAX_SEEN) {
    const oldest = Array.from(seen.entries())
      .sort((a, b) => a[1] - b[1])
      .slice(0, MAX_SEEN / 4);
    for (const [staleKey] of oldest) seen.delete(staleKey);
  }
  return false;
};

const toPayload = (error: QueuedError): Record<string, unknown> => {
  const route = typeof window !== 'undefined' ? window.location.pathname : '';
  return {
    message: error.message,
    stack: error.stack,
    path: error.path || route,
    category: error.category || categoryForPath(route),
    source: error.source,
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : undefined,
    context: {
      route,
      referrer: typeof document !== 'undefined' ? document.referrer : undefined,
      viewport:
        typeof window !== 'undefined' ? `${window.innerWidth}x${window.innerHeight}` : undefined,
      online: typeof navigator !== 'undefined' ? navigator.onLine : undefined,
      ...(error.context || {}),
    },
  };
};

const scheduleFlush = (): void => {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flush(false);
  }, FLUSH_DELAY_MS);
};

const send = (batch: QueuedError[], useBeacon: boolean): void => {
  const body = JSON.stringify({ errors: batch.map(toPayload) });

  // `sendBeacon` is the only way to get a report out while the page is being
  // torn down: a normal fetch is cancelled at that point.
  if (
    useBeacon &&
    typeof navigator !== 'undefined' &&
    typeof navigator.sendBeacon === 'function'
  ) {
    try {
      const blob = new Blob([body], { type: 'application/json' });
      if (navigator.sendBeacon(ENDPOINT, blob)) return;
    } catch {
      // Fall through to the fetch path below.
    }
  }

  try {
    void fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      body,
      keepalive: true,
      // A report does not need the session, and sending the cookie would make
      // an anonymous visitor look like an authenticated one.
      credentials: 'omit',
    }).catch(() => {
      // Reporting is best-effort. A failure here must stay invisible.
    });
  } catch {
    // Same: never let the reporter throw.
  }
};

const flush = (useBeacon: boolean): void => {
  if (sending || queue.length === 0) return;
  sending = true;
  try {
    const batch = queue.splice(0, MAX_BATCH);
    send(batch, useBeacon);
  } finally {
    sending = false;
  }
  if (queue.length > 0) scheduleFlush();
};

/**
 * Queue an error for reporting.
 *
 * Never throws and never rejects: a reporter that breaks the page it is
 * supposed to describe is worse than no reporter at all.
 */
export const reportError = (error: ClientErrorReport): void => {
  try {
    if (typeof window === 'undefined') return;
    if (!error || typeof error.message !== 'string' || !error.message.trim()) return;
    if (sending) return;

    const queued: QueuedError = {
      message: error.message.slice(0, 500),
      stack: error.stack ? error.stack.slice(0, 4000) : undefined,
      path: error.path,
      category: error.category,
      source: error.source || 'manual',
      context: error.context,
    };

    if (isDuplicate(queued)) return;

    queue.push(queued);
    if (queue.length > MAX_QUEUE) queue = queue.slice(queue.length - MAX_QUEUE);

    if (queue.length >= MAX_BATCH) {
      flush(false);
      return;
    }
    scheduleFlush();
  } catch {
    // Reporting must never throw.
  }
};

/**
 * Install the global handlers.
 *
 * Idempotent -- React runs effects twice in development, and the handlers are
 * global state.
 */
export const installErrorReporter = (): void => {
  if (installed || typeof window === 'undefined') return;
  installed = true;

  window.addEventListener(
    'error',
    (event: ErrorEvent) => {
      try {
        // A failed image or script fires an "error" event with no Error
        // object. Those are resource problems, not JavaScript exceptions, and
        // reporting them as crashes would be noise.
        if (!event || (!event.error && !event.message)) return;

        const error = event.error as Error | undefined;
        reportError({
          message: error?.message || event.message || 'Unknown client error',
          stack: error?.stack,
          path: (error as { filename?: string } | undefined)?.filename || window.location.pathname,
          source: 'window.onerror',
        });
      } catch {
        // Never throw from a global handler.
      }
    },
    true
  );

  window.addEventListener('unhandledrejection', (event: PromiseRejectionEvent) => {
    try {
      const reason = event?.reason;
      const isError = reason instanceof Error;
      reportError({
        message: isError
          ? (reason as Error).message
          : typeof reason === 'string'
            ? reason
            : 'Unhandled promise rejection',
        stack: isError ? (reason as Error).stack : undefined,
        source: 'unhandledrejection',
      });
    } catch {
      // Never throw from a global handler.
    }
  });

  // The page is going away: send whatever is queued, now.
  const flushOnHide = () => {
    try {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        flush(true);
      }
    } catch {
      // Ignore.
    }
  };

  window.addEventListener('pagehide', () => flush(true));
  window.addEventListener('beforeunload', () => flush(true));
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', flushOnHide);
  }
};
