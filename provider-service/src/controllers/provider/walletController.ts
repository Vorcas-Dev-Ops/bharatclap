import { Response } from 'express';
import { AuthRequest } from '../../middleware/authMiddleware';
import { ProviderRepository } from '../../repositories/providerRepository';
import { WalletRepository } from '../../repositories/walletRepository';
import { getUsersBatch } from '../../utils/internalApi';
import { recordWalletChangeAndAudit, getWalletSummary } from '../../services/walletLedgerService';
import { Money } from '@bharatclap/shared';
import {
  createRazorpayClient,
  getRazorpayCredentials,
  ProviderPaymentVerificationError,
  verifyCheckoutPayment,
} from '../../services/providerPaymentVerification';
import { getDb } from '../../config/db';

const respondPaymentError = (res: Response, error: any): void => {
  if (error instanceof ProviderPaymentVerificationError) {
    res.status(error.statusCode).json({ success: false, code: error.code, message: error.message });
    return;
  }

  console.error('[WALLET] Payment error:', error);
  res.status(500).json({ success: false, message: 'Payment processing failed' });
};

const respondRechargeOrder = async (
  res: Response,
  db: ReturnType<typeof getDb>,
  order: any,
  providerId: string,
  expectedAmount: Money
): Promise<void> => {
  const storedAmount = Money.from(order.total_amount).round();
  if (storedAmount.toPg() !== expectedAmount.toPg()) {
    res.status(409).json({ success: false, message: 'Idempotency key was already used for a different recharge order' });
    return;
  }

  if (order.status === 'paid') {
    const credit = await db.query(
      `SELECT balance_after FROM provider.wallet_transactions
       WHERE provider_id = $1 AND reference_type = 'wallet_recharge'
         AND reference_id = $2 AND status = 'success' LIMIT 1`,
      [providerId, order.razorpay_payment_id]
    );
    if (!credit.rows[0]) {
      res.status(409).json({ success: false, message: 'Recharge order is paid but its wallet credit is missing' });
      return;
    }
    res.json({
      success: true,
      alreadyProcessed: true,
      message: 'Recharge was already credited',
      dbOrderId: order.id,
      amount: storedAmount.toNumber(),
      currency: 'INR',
      balanceAfter: Number(credit.rows[0].balance_after),
    });
    return;
  }

  if (order.status !== 'pending' || !order.razorpay_order_id) {
    res.status(409).json({ success: false, message: 'Recharge order is not payable' });
    return;
  }

  res.json({
    success: true,
    rzpOrder: { id: order.razorpay_order_id, amount: Money.toPaise(storedAmount), currency: 'INR' },
    orderId: order.razorpay_order_id,
    dbOrderId: order.id,
    key_id: getRazorpayCredentials().keyId,
    amount: Money.toPaise(storedAmount),
  });
};

export const createRechargeOrder = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { amount } = req.body;
    if (typeof amount !== 'number' || !Number.isFinite(amount)) {
      res.status(400).json({ message: 'A valid recharge amount is required' });
      return;
    }

    const rechargeAmount = Money.from(amount).round();
    if (!rechargeAmount.gte(Money.from(500))) {
      res.status(400).json({ message: 'Minimum recharge amount is ₹500' });
      return;
    }
    if (Money.toPaise(rechargeAmount) !== amount * 100) {
      res.status(400).json({ message: 'Recharge amount cannot have fractions of a paise' });
      return;
    }

    const provider = await ProviderRepository.findByUserId(req.user!._id);
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }

    const db = getDb();
    const rawIdempotencyKey = String(
      req.headers['idempotency-key'] || req.headers['x-idempotency-key'] || req.body?.idempotency_key || ''
    ).trim();
    if (!rawIdempotencyKey || rawIdempotencyKey.length > 200) {
      res.status(400).json({ message: 'A valid Idempotency-Key header is required' });
      return;
    }
    const idempotencyKey = `wallet_recharge:${rawIdempotencyKey}`;

    const existing = await db.query(
      `SELECT * FROM provider.provider_orders
       WHERE provider_id = $1 AND order_type = 'wallet_recharge' AND idempotency_key = $2
       LIMIT 1`,
      [provider.id, idempotencyKey]
    );
    if (existing.rows[0]) {
      await respondRechargeOrder(res, db, existing.rows[0], provider.id, rechargeAmount);
      return;
    }

    const credentials = getRazorpayCredentials();
    const razorpay = createRazorpayClient(credentials);
    const rzpOrder = await razorpay.orders.create({
      amount: Money.toPaise(rechargeAmount),
      currency: 'INR',
      receipt: `recharge_${provider.id.slice(-12)}_${Date.now()}`,
      notes: { provider_id: String(provider.id), purpose: 'WALLET_RECHARGE' },
    });

    let orderRes;
    try {
      orderRes = await db.query(
        `INSERT INTO provider.provider_orders (
           provider_id, order_type, items, total_amount, currency, status,
           idempotency_key, razorpay_order_id
         ) VALUES ($1, 'wallet_recharge', $2::jsonb, $3, 'INR', 'pending', $4, $5)
         RETURNING *`,
        [
          provider.id,
          JSON.stringify({ purpose: 'WALLET_RECHARGE' }),
          rechargeAmount.toPg(),
          idempotencyKey,
          rzpOrder.id,
        ]
      );
    } catch (error: any) {
      if (error?.code !== '23505' || error?.constraint !== 'uq_provider_orders_idempotency') {
        throw error;
      }
      const replay = await db.query(
        `SELECT * FROM provider.provider_orders
         WHERE provider_id = $1 AND order_type = 'wallet_recharge' AND idempotency_key = $2
         LIMIT 1`,
        [provider.id, idempotencyKey]
      );
      if (!replay.rows[0]) throw error;
      await respondRechargeOrder(res, db, replay.rows[0], provider.id, rechargeAmount);
      return;
    }

    res.status(201).json({
      success: true,
      rzpOrder,
      orderId: rzpOrder.id,
      dbOrderId: orderRes.rows[0].id,
      key_id: credentials.keyId,
      amount: rzpOrder.amount,
      currency: rzpOrder.currency,
    });
  } catch (error: any) {
    respondPaymentError(res, error);
  }
};

export const verifyRecharge = async (req: AuthRequest, res: Response): Promise<void> => {
  const client = await getDb().connect();

  try {
    const {
      razorpay_order_id: orderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: signature,
      dbOrderId,
    } = req.body;

    if (!orderId || !paymentId || !signature) {
      res.status(400).json({ message: 'Missing payment verification fields' });
      return;
    }

    const provider = await ProviderRepository.findByUserId(req.user!._id);
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }

    const db = getDb();
    const orderRes = dbOrderId
      ? await db.query(
          `SELECT * FROM provider.provider_orders
           WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1)
             AND provider_id = $2 AND order_type = 'wallet_recharge' LIMIT 1`,
          [String(dbOrderId), provider.id]
        )
      : await db.query(
          `SELECT * FROM provider.provider_orders
           WHERE razorpay_order_id = $1 AND provider_id = $2 AND order_type = 'wallet_recharge' LIMIT 1`,
          [String(orderId), provider.id]
        );

    const storedOrder = orderRes.rows[0];
    if (!storedOrder) {
      res.status(404).json({ message: 'Recharge order not found or does not belong to this provider' });
      return;
    }

    if (
      storedOrder.status === 'paid' &&
      storedOrder.razorpay_order_id === String(orderId) &&
      storedOrder.razorpay_payment_id === String(paymentId)
    ) {
      const credit = await db.query(
        `SELECT balance_after FROM provider.wallet_transactions
         WHERE provider_id = $1 AND reference_type = 'wallet_recharge'
           AND reference_id = $2 AND status = 'success' LIMIT 1`,
        [provider.id, String(paymentId)]
      );
      if (!credit.rows[0]) {
        res.status(409).json({ message: 'Recharge order is paid but its wallet credit is missing' });
        return;
      }
      res.json({
        success: true,
        message: 'Payment already credited',
        amount: Money.from(storedOrder.total_amount).toNumber(),
        currency: 'INR',
        balanceAfter: Number(credit.rows[0].balance_after),
      });
      return;
    }

    const verified = await verifyCheckoutPayment(
      { orderId: String(orderId), paymentId: String(paymentId), signature: String(signature) },
      {
        id: storedOrder.id,
        providerId: provider.id,
        razorpayOrderId: storedOrder.razorpay_order_id,
        amount: storedOrder.total_amount,
        currency: storedOrder.currency,
      }
    );

    await client.query('BEGIN');
    const lockedOrderRes = await client.query(
      `SELECT * FROM provider.provider_orders WHERE id = $1 FOR UPDATE`,
      [storedOrder.id]
    );
    const lockedOrder = lockedOrderRes.rows[0];

    if (!lockedOrder || lockedOrder.provider_id !== provider.id || lockedOrder.razorpay_order_id !== verified.orderId) {
      await client.query('ROLLBACK');
      res.status(409).json({ message: 'Recharge order changed during verification' });
      return;
    }
    if (!['pending', 'paid'].includes(lockedOrder.status)) {
      await client.query('ROLLBACK');
      res.status(409).json({ message: 'Recharge order is not payable' });
      return;
    }
    if (lockedOrder.razorpay_payment_id && lockedOrder.razorpay_payment_id !== verified.paymentId) {
      await client.query('ROLLBACK');
      res.status(409).json({ message: 'Recharge order is already bound to another payment' });
      return;
    }

    const paymentUse = await client.query(
      `SELECT id FROM provider.provider_orders
       WHERE status = 'paid' AND razorpay_payment_id = $1 AND id <> $2 LIMIT 1`,
      [verified.paymentId, lockedOrder.id]
    );
    if (paymentUse.rows.length > 0) {
      await client.query('ROLLBACK');
      res.status(409).json({ success: false, message: 'Payment is already bound to another provider order' });
      return;
    }

    const existingTx = await client.query(
      `SELECT balance_after FROM provider.wallet_transactions
       WHERE provider_id = $1 AND reference_type = 'wallet_recharge' AND reference_id = $2
         AND status = 'success' LIMIT 1`,
      [provider.id, verified.paymentId]
    );

    let balanceAfter: number;
    let alreadyProcessed = false;
    if (existingTx.rows[0]) {
      balanceAfter = Number(existingTx.rows[0].balance_after);
      alreadyProcessed = true;
    } else {
      const result = await recordWalletChangeAndAudit({
        providerId: provider.id,
        amount: verified.amount.toNumber(),
        type: 'recharge',
        action: 'Recharge',
        source: 'Razorpay',
        reason: `Razorpay wallet recharge of ${verified.amount.toDisplay()}`,
        remarks: `Payment ID: ${verified.paymentId}`,
        referenceType: 'wallet_recharge',
        referenceId: verified.paymentId,
        paymentId: verified.paymentId,
        skipSocket: true,
        client,
      });
      balanceAfter = Number(result.newBalance);
      alreadyProcessed = Boolean(result.alreadyProcessed);
    }

    await client.query(
      `UPDATE provider.provider_orders
       SET status = 'paid', razorpay_payment_id = $1, updated_at = NOW()
       WHERE id = $2`,
      [verified.paymentId, lockedOrder.id]
    );
    await client.query('COMMIT');

    res.json({
      success: true,
      message: alreadyProcessed ? 'Payment already credited' : 'Recharge credited successfully',
      amount: verified.amount.toNumber(),
      currency: 'INR',
      balanceAfter,
    });
  } catch (error: any) {
    await client.query('ROLLBACK').catch(() => {});
    respondPaymentError(res, error);
  } finally {
    client.release();
  }
};

export const getWalletBalance = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const provider = await ProviderRepository.findByUserId(req.user!._id);
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }

    const isFreeAccess = provider.subscription_status === 'active' || provider.subscription_status === 'grace_period' || provider.subscription_type === 'free_trial';
    const summary = getWalletSummary(provider);

    let status: 'active' | 'low_balance' | 'blocked' = 'active';
    if (!isFreeAccess && provider.is_wallet_blocked) {
      status = 'blocked';
    } else if (!isFreeAccess && summary.availableBalance < 50) {
      status = 'blocked';
    } else if (!isFreeAccess && summary.availableBalance < 200) {
      status = 'low_balance';
    }

    res.json({ ...summary, isWalletBlocked: provider.is_wallet_blocked, isFreeAccessEnabled: isFreeAccess, isFreeAccess, status });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const getWalletTransactions = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const provider = await ProviderRepository.findByUserId(req.user!._id);
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }

    const { transactions } = await WalletRepository.getTransactions(provider.id, 50, 0);
    res.json(transactions);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const getAdminWallets = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const providersRes = await db.query(`
      SELECT id, user_id, wallet_balance, reserved_balance, is_wallet_blocked
      FROM provider.providers
      WHERE deleted_at IS NULL
    `);

    const providers = providersRes.rows;

    let healthyCount = 0;
    let lowBalanceCount = 0;
    let blockedCount = 0;
    let inactiveCount = 0;

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const revenueRes = await db.query(`
      SELECT COALESCE(SUM(amount), 0)::float AS total
      FROM provider.wallet_transactions
      WHERE type = 'deduction' AND status = 'success' AND created_at >= $1
    `, [todayStart]);
    const totalRevenue = revenueRes.rows[0]?.total || 0;

    const userIds = [...new Set(providers.map(p => p.user_id?.toString()).filter(Boolean))];
    const users = userIds.length ? await getUsersBatch(userIds).catch(() => []) : [];
    const userMap = new Map<string, any>();
    for (const u of users) {
      if (u && (u._id || u.id)) {
        userMap.set(String(u._id || u.id), u);
      }
    }

    const detailedList = [];
    for (const p of providers) {
      const balance = Number(p.wallet_balance) || 0;
      const reserved = Number(p.reserved_balance) || 0;
      const available = balance - reserved;
      let status: 'Active' | 'Low' | 'Blocked' = 'Active';

      if (p.is_wallet_blocked || available < 50) {
        status = 'Blocked';
        blockedCount++;
      } else if (available < 200) {
        status = 'Low';
        lowBalanceCount++;
      } else {
        healthyCount++;
      }

      const pUserIdStr = p.user_id?.toString() || '';
      const user = userMap.get(pUserIdStr);

      detailedList.push({
        providerId: p.id,
        userId: {
          _id: user?._id || user?.id || pUserIdStr,
          name: user?.name || `Provider #${String(p.id).slice(-4)}`,
          phone: user?.phone || 'N/A',
          email: user?.email || ''
        },
        walletBalance: balance,
        reservedBalance: reserved,
        availableBalance: available,
        status,
        lastRechargeDate: null,
        totalLeadDeductions: 0
      });
    }

    res.json({
      stats: {
        healthyCount,
        lowBalanceCount,
        blockedCount,
        inactiveCount,
        todayWalletRevenue: totalRevenue
      },
      wallets: detailedList
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};
