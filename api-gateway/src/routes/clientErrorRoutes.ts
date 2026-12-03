import express, { Router, Request, Response } from 'express';
import axios from 'axios';
import { normalizeClientErrorBatch } from '@bharatclap/shared';

/**
 * POST /api/client-errors
 *
 * The public door for browser-reported client errors.
 *
 * The frontend had no error reporting at all: a JavaScript exception on a
 * customer's screen was visible to nobody, and the only trace was whatever
 * the browser console happened to print. This route is that missing tap.
 *
 * The gateway owns the endpoint because it is the only component the browser
 * talks to. It has no database of its own -- the log table belongs to the
 * services -- so a validated report is forwarded to a service that owns one,
 * using the internal service key the services already trust.
 *
 * Three rules keep this from becoming a hole:
 *
 *   1. The payload is validated by the SAME normaliser the log route uses
 *      (`shared/src/utils/clientErrorLog.ts`), so nothing the browser sends is
 *      stored verbatim and credential-shaped text is redacted.
 *   2. A dedicated rate limiter caps how much a single client can push.
 *   3. The response is always 202. A report is diagnostic, so the browser
 *      never retries it -- a failed report must not turn into a loop.
 */

const router = Router();

// The gateway proxies every other route and never parses a body itself, so
// this route brings its own parser. The limit is small on purpose: a client
// error is a message and a stack, not a payload.
router.use(
  express.json({
    limit: '64kb',
    type: ['application/json', 'text/plain'],
  })
);

const INTERNAL_KEY = process.env.INTERNAL_SERVICE_KEY || '';

// The sinks are tried in order. Every service mounts the shared log router,
// so any of them can store the report; the first one that answers wins.
const SINKS = [
  process.env.NOTIFICATION_SERVICE_URL,
  process.env.AUTH_SERVICE_URL,
  process.env.BOOKING_SERVICE_URL,
].filter((url): url is string => Boolean(url));

const FORWARD_TIMEOUT_MS = 3000;

const forward = async (url: string, payload: unknown): Promise<number> => {
  const response = await axios.post(`${url}/internal/logs`, payload, {
    headers: { 'x-internal-service-key': INTERNAL_KEY },
    timeout: FORWARD_TIMEOUT_MS,
  });
  return response.status;
};

router.post('/', async (req: Request, res: Response) => {
  const parsed = normalizeClientErrorBatch(req.body);
  if (!parsed.ok) {
    res.status(400).json({
      success: false,
      message: parsed.error,
      errorCode: 'INVALID_CLIENT_ERROR',
    });
    return;
  }

  let delivered = false;
  for (const sink of SINKS) {
    try {
      const status = await forward(sink, { errors: parsed.value });
      if (status >= 200 && status < 300) {
        delivered = true;
        break;
      }
      console.warn(`[CLIENT-ERROR] sink ${sink} answered with status ${status}`);
    } catch (err: any) {
      console.warn(`[CLIENT-ERROR] sink ${sink} failed: ${err?.message || err}`);
    }
  }

  if (!delivered) {
    // The browser is not told, and does not retry: a lost report is cheaper
    // than a report that comes back every few seconds for the rest of the
    // session.
    console.warn('[CLIENT-ERROR] no log sink accepted the report');
  }

  res.status(202).json({ success: true, delivered });
});

export default router;