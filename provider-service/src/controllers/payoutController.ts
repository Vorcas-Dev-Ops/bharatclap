import { Request, Response } from 'express';
import { getDb } from '../config/db';
import { ProviderRepository } from '../repositories/providerRepository';
import { getUsersBatch, sendProviderNotification } from '../utils/internalApi';
import { recordWalletChangeAndAudit } from '../services/walletLedgerService';
import { randomUUID } from 'crypto';

/**
 * Statuses from which a payout will never reach the partner's bank. Every
 * transition INTO one of these must give the request-time wallet debit back.
 */
export const PAYOUT_TERMINAL_FAILURE_STATUSES = ['failed', 'rejected', 'reversed'] as const;

/**
 * The payout status machine. A transition that is not listed here is rejected
 * with a 400, so this table is the single authority on what may follow what.
 */
export const PAYOUT_VALID_TRANSITIONS: Record<string, string[]> = {
  pending: ['approved', 'rejected'],
  approved: ['processing', 'completed', 'rejected'],
  processing: ['completed', 'failed', 'reversed'],
  failed: ['processing', 'rejected'],
  completed: ['reversed'],
  reversed: [],
  rejected: [],
};

/**
 * True when a transition has to refund the wallet.
 *
 * The rule is about the TARGET status only: a payout that ends up in
 * `failed`, `rejected` or `reversed` never reached the partner, so the debit
 * taken when the payout was requested must be given back. It used to also
 * require the previous status to be `pending` or `processing`, which meant a
 * payout rejected straight from `approved` kept the partner's money debited
 * with neither a payout nor a credit.
 */
export function requiresWalletRefund(nextStatus: string): boolean {
  return (PAYOUT_TERMINAL_FAILURE_STATUSES as readonly string[]).includes(nextStatus);
}

/**
 * The administrator identity is taken from a token, while `approved_by` is a
 * uuid column with a foreign key to auth.admins. A legacy, non-uuid id must
 * never be written into it and must never fail the transition - the payout
 * would stay stuck AND the wallet refund would never happen.
 */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The statuses for which the database requires a recorded approver
 * (`chk_payout_approval_needs_requester`).
 */
const PAYOUT_STATUSES_REQUIRING_APPROVER = ['approved', 'processing', 'completed', 'paid'];

export const getAllPayouts = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.max(1, Math.min(Number(req.query.limit) || 20, 100));
    const offset = (page - 1) * limit;
    const status = req.query.status as string;
    const providerId = req.query.provider_id as string;
    const search = String(req.query.search || '').trim();

    const conditions: string[] = [];
    const params: any[] = [];

    if (status) {
      params.push(status);
      conditions.push(`py.status = $${params.length}`);
    }

    if (providerId) {
      params.push(providerId);
      conditions.push(`(py.provider_id = public.try_uuid($${params.length}) OR p.legacy_mongo_id = $${params.length})`);
    }

    if (search) {
      params.push(`%${search}%`);
      const idx = params.length;
      conditions.push(`(py.payout_reference ILIKE $${idx} OR py.utr ILIKE $${idx} OR p.provider_code ILIKE $${idx})`);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRes = await db.query(
      `SELECT COUNT(*)::int as total
       FROM provider.payouts py
       LEFT JOIN provider.providers p ON p.id = py.provider_id
       ${whereClause}`,
      params
    );
    const total = Number(countRes.rows[0]?.total || 0);

    const queryParams = [...params, limit, offset];
    const dataRes = await db.query(
      `SELECT py.*, p.user_id, p.provider_code, py.amount::numeric as amount,
              bd.bank_name, bd.account_holder_name, bd.account_number_last4, bd.ifsc_code, bd.status AS bank_status
       FROM provider.payouts py
       LEFT JOIN provider.providers p ON p.id = py.provider_id
       LEFT JOIN LATERAL (
         SELECT b.bank_name, b.account_holder_name, b.account_number_last4, b.ifsc_code, b.status
         FROM provider.provider_bank_details b
         WHERE b.provider_id = py.provider_id
         ORDER BY b.updated_at DESC LIMIT 1
       ) bd ON true
       ${whereClause}
       ORDER BY py.created_at DESC
       LIMIT $${queryParams.length - 1} OFFSET $${queryParams.length}`,
      queryParams
    );

    // All-time aggregates for the dashboard cards (independent of filters/pagination)
    const statsRes = await db.query(
      `SELECT status, COALESCE(SUM(amount), 0)::numeric AS total, COUNT(*)::int AS count
       FROM provider.payouts GROUP BY status`
    );
    const stats: any = { totalAmount: 0, pendingAmount: 0, pendingCount: 0, completedAmount: 0, completedCount: 0, failedAmount: 0, failedCount: 0 };
    for (const row of statsRes.rows) {
      const amt = Number(row.total);
      const cnt = Number(row.count);
      stats.totalAmount += amt;
      if (['pending', 'approved', 'processing'].includes(row.status)) {
        stats.pendingAmount += amt; stats.pendingCount += cnt;
      } else if (['completed', 'paid'].includes(row.status)) {
        stats.completedAmount += amt; stats.completedCount += cnt;
      } else {
        stats.failedAmount += amt; stats.failedCount += cnt;
      }
    }

    const payouts = dataRes.rows;
    const userIds = [...new Set(payouts.map((p: any) => String(p.user_id)).filter(Boolean))];
    const users = await getUsersBatch(userIds);
    const userMap = new Map<string, any>(users.map((u: any) => [String(u.id || u._id), u]));

    const processedPayouts = payouts.map((p: any) => {
      const user = p.user_id ? userMap.get(String(p.user_id)) : null;
      const hasBank = p.bank_name || p.account_number_last4 || p.ifsc_code;
      return {
        ...p,
        _id: p.id,
        amount: Number(p.amount),
        provider_name: user?.name || 'Unknown Provider',
        bank: hasBank ? {
          bank_name: p.bank_name || '—',
          account_holder_name: p.account_holder_name || user?.name || '—',
          account_number_last4: p.account_number_last4 || null,
          ifsc_code: p.ifsc_code || null,
          status: p.bank_status || null
        } : null,
      };
    });

    res.status(200).json({ success: true, data: processedPayouts, total, page, limit, pages: Math.ceil(total / limit), stats });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};

export const getPayoutById = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const resRow = await db.query(
      `SELECT py.*, p.user_id, p.provider_code, py.amount::numeric as amount
       FROM provider.payouts py
       LEFT JOIN provider.providers p ON p.id = py.provider_id
       WHERE py.id = public.try_uuid($1) OR py.legacy_mongo_id = $1
       LIMIT 1`,
      [req.params.id]
    );

    const payout = resRow.rows[0];
    if (!payout) {
      res.status(404).json({ success: false, message: 'Payout not found' });
      return;
    }

    const userId = payout.user_id ? String(payout.user_id) : null;
    const users = userId ? await getUsersBatch([userId]) : [];
    const user = users.length ? users[0] : null;

    res.status(200).json({
      success: true,
      data: {
        ...payout,
        _id: payout.id,
        amount: Number(payout.amount),
        provider_name: user?.name || 'Unknown Provider',
      }
    });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};

export const updatePayoutStatus = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const { status, transaction_id, payment_method, refNumber } = req.body;

    // The approver identity comes from the token and may still be a legacy,
    // non-uuid id. `approved_by` is a uuid column with a foreign key to
    // auth.admins, so the identity is resolved against that table below.
    const approverRawId = (req as any).user?._id || (req as any).user?.id || null;
    const approverId = approverRawId ? String(approverRawId) : null;
    
    const findRes = await db.query(
      `SELECT py.*, p.user_id
       FROM provider.payouts py
       LEFT JOIN provider.providers p ON p.id = py.provider_id
       WHERE py.id = public.try_uuid($1) OR py.legacy_mongo_id = $1
       LIMIT 1`,
      [req.params.id]
    );

    const payout = findRes.rows[0];
    if (!payout) {
      res.status(404).json({ success: false, message: 'Payout not found' });
      return;
    }

    const nextStatus = status === 'paid' ? 'completed' : status;

    // Resolve the administrator against auth.admins, the table `approved_by`
    // points at. An identity that is not a uuid, or that is not an
    // administrator, must never fail the whole transition: the payout would
    // stay stuck AND the wallet refund that a terminal failure owes the
    // partner would never happen.
    let approverUuid: string | null = null;
    if (approverId && UUID_PATTERN.test(approverId)) {
      const approverRow = await db.query(
        `SELECT 1 FROM auth.admins
         WHERE id = $1::uuid AND id IS DISTINCT FROM $2::uuid
         LIMIT 1`,
        [approverId, payout.requested_by || null]
      );
      approverUuid = approverRow.rows.length > 0 ? approverId : null;
    }

    // Validate allowed payout status transitions
    const VALID_TRANSITIONS = PAYOUT_VALID_TRANSITIONS;
    const allowed = VALID_TRANSITIONS[payout.status] || [];
    if (!allowed.includes(nextStatus)) {
      res.status(400).json({
        success: false,
        message: `Invalid payout transition: ${payout.status} → ${nextStatus}. Allowed: [${allowed.join(', ') || 'none'}]`
      });
      return;
    }

    // The payout must end up with a recorded approver. The database demands
    // one for every status past 'pending', and a payout without one can never
    // be released. An administrator that cannot be verified is refused with a
    // clear message instead of a constraint violation.
    if (PAYOUT_STATUSES_REQUIRING_APPROVER.includes(nextStatus) && !payout.approved_by && !approverUuid) {
      res.status(400).json({
        success: false,
        message: 'The administrator identity could not be verified for this payout.'
      });
      return;
    }

    // Enforce two-person approval: the admin marking completed/processing
    // must be different from the admin who previously approved this payout.
    if (['completed', 'processing'].includes(nextStatus)) {
      // A release must be attributable to a real administrator record. An
      // unverifiable identity fails closed instead of silently releasing the
      // money on somebody else's approval.
      const recordedApprover = payout.approved_by ? String(payout.approved_by) : null;
      if (!recordedApprover || !approverUuid) {
        res.status(400).json({
          success: false,
          message: 'The administrator identity could not be verified for this payout.'
        });
        return;
      }
      if (approverUuid.toLowerCase() === recordedApprover.toLowerCase()) {
        res.status(400).json({
          success: false,
          message: 'Two-person approval required: payout cannot be released by the same admin who approved it.'
        });
        return;
      }
    }

    // The wallet was debited when the payout was requested, under the
    // request-time payout reference. Capture it BEFORE the update: an admin may
    // overwrite `payout_reference` with a bank transaction id, and the debit
    // would then be unfindable - the refund would be silently skipped.
    const walletDebitReference = payout.payout_reference;

    const updateRes = await db.query(
      `UPDATE provider.payouts
       SET status = $2,
           payout_reference = COALESCE($3, payout_reference),
           utr = COALESCE($4, utr),
           approved_by = COALESCE($5::uuid, approved_by),
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [payout.id, nextStatus, transaction_id || refNumber || null, refNumber || transaction_id || null, approverUuid]
    );

    const updated = updateRes.rows[0];

    // Refund the request-time wallet debit when the payout ends in a terminal
    // failure. Only payouts whose ledger debit actually succeeded (reference_type='payout')
    // are credited, so legacy/admin-created payouts that never touched the wallet are not.
    if (requiresWalletRefund(nextStatus)) {
      const debitRes = await db.query(
        `SELECT 1 FROM provider.wallet_transactions
         WHERE reference_type = 'payout' AND reference_id = $1 AND status = 'success'
         LIMIT 1`,
        [walletDebitReference]
      );
      if (debitRes.rows.length > 0) {
        try {
          await recordWalletChangeAndAudit({
            providerId: String(payout.provider_id),
            amount: Number(payout.amount),
            type: 'refund',
            action: 'Payout Refund',
            referenceType: 'payout_refund',
            referenceId: String(payout.id),
            source: 'ADMIN',
            actorType: 'admin',
            actorId: approverId ? String(approverId) : undefined,
            reason: `Payout ${payout.payout_reference} ${nextStatus} - wallet amount refunded`,
          });
        } catch (refundErr: any) {
          console.error('[PAYOUT] Wallet refund failed for payout', payout.id, refundErr.message);
        }
      }
    }

    if (payout.user_id) {
      const title = nextStatus === 'completed' ? 'Payout Processed' : `Payout ${nextStatus.charAt(0).toUpperCase() + nextStatus.slice(1)}`;
      const message = nextStatus === 'completed'
        ? `Your payout of ₹${payout.amount} has been successfully processed.`
        : `Your payout request of ₹${payout.amount} status is now ${nextStatus}.`;
      sendProviderNotification(
        String(payout.user_id),
        title,
        message,
        'payment_alert',
        { payout_id: payout.id, amount: Number(payout.amount), status: nextStatus }
      ).catch(err => console.error('[NOTIFICATION] Failed to send payout notification:', err));
    }

    res.status(200).json({ success: true, data: { ...updated, _id: updated.id } });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};

export const requestPayout = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const { provider_id } = req.body;
    const amount = Number(req.body.amount);
    const requestedBy = (req as any).user?._id || (req as any).user?.id || null;

    if (!Number.isFinite(amount) || amount <= 0) {
      res.status(400).json({ success: false, message: 'Invalid payout amount' });
      return;
    }
    if (!requestedBy) {
      res.status(401).json({ success: false, message: 'Authenticated user required to request a payout' });
      return;
    }

    // Ownership: a provider may only request payouts against their OWN profile.
    // Body provider_id is treated as a cross-check only, never trusted.
    const provider = await ProviderRepository.findByUserId(String(requestedBy));
    if (!provider) {
      res.status(404).json({ success: false, message: 'Provider profile not found for authenticated user' });
      return;
    }
    if (provider_id
      && String(provider_id) !== String(provider.id)
      && String(provider_id) !== String(provider.user_id)) {
      res.status(403).json({ success: false, message: 'Not allowed to request payout for another provider' });
      return;
    }

    // Funds availability: reserved balance (lead holds etc.) must stay protected
    const available = Number(provider.wallet_balance || 0) - Number(provider.reserved_balance || 0);
    if (amount > available) {
      res.status(400).json({ success: false, message: `Amount exceeds available wallet balance (₹${available.toFixed(2)})` });
      return;
    }

    const payoutRef = 'PAY-' + randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase();

    const insertRes = await db.query(
      `INSERT INTO provider.payouts (
         provider_id, amount, payout_reference, status, requested_by
       ) VALUES ($1, $2, $3, 'pending', $4)
       RETURNING *`,
      [provider.id, amount, payoutRef, requestedBy]
    );

    const payout = insertRes.rows[0];

    // Debit the wallet atomically through the tamper-evident ledger. The FOR UPDATE
    // row lock + balance>=0 guard in walletRepository prevents double-spend races
    // from concurrent requests, and (reference_type, reference_id) gives idempotency.
    try {
      await recordWalletChangeAndAudit({
        providerId: String(provider.id),
        amount,
        type: 'debit',
        action: 'Wallet Withdrawal',
        referenceType: 'payout',
        referenceId: payoutRef,
        source: 'PROVIDER_APP',
        actorType: 'provider',
        actorId: String(requestedBy),
        reason: 'Withdrawal of wallet balance to bank account',
        metadata: { payout_id: String(payout.id) }
      });
    } catch (debitErr: any) {
      await db.query(`UPDATE provider.payouts SET status = 'failed', updated_at = NOW() WHERE id = $1`, [payout.id]);
      res.status(400).json({ success: false, message: debitErr.message || 'Wallet debit failed' });
      return;
    }

    res.status(201).json({ success: true, data: { ...payout, _id: payout.id } });
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message });
  }
};
