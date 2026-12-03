import { Request, Response } from 'express';
import { getDb } from '../config/db';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Internal, authenticated COD liability lookup used by auth-service deletion. */
export const getProviderPendingCod = async (req: Request, res: Response): Promise<void> => {
  const providerUserId = String(req.query.providerId || '');
  if (!UUID_REGEX.test(providerUserId)) {
    res.status(400).json({ message: 'Valid providerId is required' });
    return;
  }
  try {
    const result = await getDb().query(
      `SELECT COALESCE(SUM(s.cod_due_amount), 0)::NUMERIC AS pending_amount
       FROM provider.provider_settlements s
       JOIN provider.providers p ON p.id = s.provider_id
       WHERE p.user_id = $1
         AND s.status = 'cod_pending'
         AND s.cod_due_amount > 0`,
      [providerUserId]
    );
    res.json({ pendingAmount: Number(result.rows[0]?.pending_amount || 0) });
  } catch (error: any) {
    console.error('[DELETION OBLIGATION] COD lookup failed:', error?.message || error);
    res.status(500).json({ message: 'COD obligation lookup failed' });
  }
};
