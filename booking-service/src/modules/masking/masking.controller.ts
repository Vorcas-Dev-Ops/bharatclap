import { Request, Response } from 'express';
import { AuthRequest } from '../../middleware/authMiddleware';
import * as maskingService from './masking.service';
import * as repo from './masking.repository';
import { maskPhone } from './masking.validators';

const getParamId = (req: Request): string => {
  const raw = req.params?.id;
  return Array.isArray(raw) ? raw[0] : (raw || '');
};

/**
 * Client-safe error mapping: only messages the service explicitly marked as
 * user-facing (statusCode) are forwarded; vendor/driver detail is logged
 * server-side only.
 */
function clientError(res: Response, err: any, fallback = 'Unable to process the request'): void {
  const status = typeof err?.statusCode === 'number' ? err.statusCode : 400;
  const message = typeof err?.statusCode === 'number' ? err.message : fallback;
  res.status(status).json({ success: false, message });
}
// ─── App API ────────────────────────────────────────────────────────────────

export const getMaskingInfo = async (req: AuthRequest, res: Response): Promise<void> => {
  const bookingId = getParamId(req);
  try {
    const userId = req.user?._id;
    if (!userId) {
      res.status(401).json({ success: false, message: 'Unauthenticated' });
      return;
    }
    const info = await maskingService.getMaskingInfo(bookingId, userId);
    res.json(info);
  } catch (err: any) {
    // Authorization verdicts (403 for a stranger, 404 for an unknown booking)
    // are part of the contract; flattening them into 500 makes every denial
    // look like an outage and teaches clients to retry a forbidden request.
    // Anything without an explicit verdict really is an internal fault.
    console.error(`[MASKING-CTRL] getMaskingInfo error: ${err.message}`);
    if (typeof err?.statusCode === 'number') {
      res.status(err.statusCode).json({ success: false, message: err.message });
      return;
    }
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

export const clickToCall = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user?._id;
    if (!userId) {
      res.status(401).json({ success: false, message: 'Unauthenticated' });
      return;
    }
    const bookingId = getParamId(req);
    const result = await maskingService.clickToCall(bookingId, userId);
    res.json({ success: true, ...result });
  } catch (err: any) {
    console.error(`[MASKING-CTRL] clickToCall error: ${err.message}`);
    clientError(res, err, 'Call could not be initiated');
  }
};

// ─── Telephony Webhooks ─────────────────────────────────────────────────────

/**
 * Webhook responses are meaningful to the vendor: authentication failures get
 * 401 (so forged traffic is visible in vendor dashboards/alerts), malformed
 * payloads 400, storage/config failures 500/503 so the vendor retries.
 * Dial-in must still answer with a valid provider dial response where possible.
 */
export const incomingCallWebhook = async (req: Request, res: Response): Promise<void> => {
  try {
    const reply = await maskingService.handleIncomingCall(req);
    res.setHeader('Content-Type', reply.contentType);
    res.status(200).send(reply.body);
  } catch (err: any) {
    console.error(`[MASKING-CTRL] incomingCallWebhook error: ${err.message}`);
    const status = typeof err?.statusCode === 'number' ? err.statusCode : 500;
    if (status === 401 || status === 503) {
      res.status(status).json({ error: 'unauthorized' });
      return;
    }
    // Do not dial anyone on internal errors, but keep the vendor contract
    try {
      const reply = maskingService.getProvider().dialResponse('', '', 0, false);
      res.setHeader('Content-Type', reply.contentType);
      res.status(status === 400 ? 400 : 200).send(reply.body);
    } catch {
      res.status(500).json({ error: 'dial-in failure' });
    }
  }
};

export const callStatusWebhook = async (req: Request, res: Response): Promise<void> => {
  try {
    await maskingService.handleCallStatus(req);
    res.status(200).json({ received: true });
  } catch (err: any) {
    console.error(`[MASKING-CTRL] callStatusWebhook error: ${err.message}`);
    const status = typeof err?.statusCode === 'number' ? err.statusCode : 500;
    res.status(status).json({ received: false });
  }
};

// ─── Admin Endpoints ────────────────────────────────────────────────────────

export const adminListSessions = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const limit = Math.min(parseInt(req.query.limit as string, 10) || 20, 100);
    const offset = parseInt(req.query.offset as string, 10) || 0;
    const sessions = await repo.listSessions(limit, offset);
    const masked = sessions.map((s: any) => ({
      ...s,
      customer_phone: maskPhone(s.customer_phone),
      provider_phone: maskPhone(s.provider_phone),
    }));
    res.json({ success: true, sessions: masked });
  } catch (err: any) {
    console.error(`[MASKING-CTRL] adminListSessions error: ${err.message}`);
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

export const adminListCalls = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const sessionId = req.query.session_id as string;
    if (!sessionId) {
      res.status(400).json({ success: false, message: 'session_id query parameter is required' });
      return;
    }
    // repo.listCallLogs selects explicit columns — raw_payload (vendor body
    // with plaintext numbers) never reaches this response
    const logs = await repo.listCallLogs(sessionId);
    const masked = logs.map((l: any) => ({
      ...l,
      caller: maskPhone(l.caller),
      callee: l.callee ? maskPhone(l.callee) : null,
    }));
    res.json({ success: true, calls: masked });
  } catch (err: any) {
    console.error(`[MASKING-CTRL] adminListCalls error: ${err.message}`);
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

export const adminBlockSession = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const sessionId = getParamId(req);
    // blockSessionSchema (wired in routes) coerces the real boolean — the old
    // `req.body.blocked !== false` treated the string "false" as truthy
    const { blocked } = req.body;
    await maskingService.setSessionBlocked(sessionId, blocked);
    res.json({ success: true, sessionId, blocked });
  } catch (err: any) {
    console.error(`[MASKING-CTRL] adminBlockSession error: ${err.message}`);
    clientError(res, err, 'Unable to update session block state');
  }
};

// ─── Admin: Virtual Number Pool (Phase B dial-in) ───────────────────────

export const adminListVirtualNumbers = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const numbers = await repo.listVirtualNumbers();
    res.json({ success: true, numbers });
  } catch (err: any) {
    console.error(`[MASKING-CTRL] adminListVirtualNumbers error: ${err.message}`);
    res.status(500).json({ success: false, message: 'Internal server error' });
  }
};

export const adminAddVirtualNumber = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { number, telephony_vendor, vendor_ref } = req.body;
    const vn = await repo.addVirtualNumber({
      number,
      telephonyVendor: telephony_vendor || 'exotel',
      vendorRef: vendor_ref ?? null,
    });
    res.status(201).json({ success: true, number: vn });
  } catch (err: any) {
    console.error(`[MASKING-CTRL] adminAddVirtualNumber error: ${err.message}`);
    if (err?.code === '23505') {
      res.status(409).json({ success: false, message: 'Number already exists in the pool' });
      return;
    }
    clientError(res, err, 'Unable to add virtual number');
  }
};

export const adminSetVirtualNumberStatus = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = getParamId(req);
    await repo.setVirtualNumberStatus(id, req.body.status);
    res.json({ success: true, id, status: req.body.status });
  } catch (err: any) {
    console.error(`[MASKING-CTRL] adminSetVirtualNumberStatus error: ${err.message}`);
    clientError(res, err, 'Unable to update virtual number');
  }
};
