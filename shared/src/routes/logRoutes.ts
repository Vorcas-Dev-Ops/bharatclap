import { Router, Request, Response } from 'express';
import { insertSystemLog, querySystemLogs } from '../db/systemLogStore';
import { internalAuth } from '../middleware/internalAuth';
import { normalizeClientErrorBatch } from '../utils/clientErrorLog';

const router = Router();

// Protect internal log routes with constant-time environment key validation
router.use(internalAuth);

/**
 * GET /internal/logs
 * Query params: category, level, limit, page, from, to, service
 * Protected by x-internal-service-key (caller must add middleware).
 */
router.get('/', async (req: Request, res: Response) => {
  try {
    const { category, level, limit: rawLimit, page: rawPage, from, to, service } = req.query;

    const limit = Math.min(parseInt(String(rawLimit), 10) || 50, 200);
    const page = Math.max(parseInt(String(rawPage), 10) || 1, 1);

    const { logs, total } = await querySystemLogs({
      category: category ? String(category) : undefined,
      level: level ? String(level) : undefined,
      service: service ? String(service) : undefined,
      from: from ? String(from) : undefined,
      to: to ? String(to) : undefined,
      limit,
      offset: (page - 1) * limit,
    });

    res.json({ success: true, data: logs, total, page, limit });
  } catch (err: any) {
    res.status(500).json({ success: false, message: err?.message || 'Failed to query logs' });
  }
});

/**
 * POST /internal/logs
 *
 * Stores browser-reported client errors.
 *
 * The browser cannot reach this route: it sits behind the internal service
 * key, and the api-gateway forwards the report with that key. The gateway
 * validates the payload first and the validation runs again here, so a report
 * that arrives through a different path is still checked before it is stored.
 *
 * The rows land in the same table the NOC error views read, with
 * `service = 'frontend'`, so a client crash shows up next to the server-side
 * errors instead of in a second, parallel place nobody looks at.
 */
router.post('/', async (req: Request, res: Response) => {
  const parsed = normalizeClientErrorBatch(req.body);
  if (!parsed.ok) {
    res.status(400).json({ success: false, message: parsed.error });
    return;
  }

  let stored = 0;
  for (const error of parsed.value) {
    const written = await insertSystemLog({
      level: 'error',
      category: error.category,
      service: 'frontend',
      message: error.message,
      error_code: 'CLIENT_ERROR',
      stack: error.stack,
      path: error.path,
      method: 'CLIENT',
      meta: {
        source: error.source,
        userAgent: error.userAgent,
        release: error.release,
        ...error.context,
      },
    });
    if (written) stored += 1;
  }

  if (stored === 0) {
    res.status(503).json({ success: false, message: 'Client error could not be stored' });
    return;
  }

  res.status(201).json({ success: true, stored, received: parsed.value.length });
});

export { router as logRoutes };
