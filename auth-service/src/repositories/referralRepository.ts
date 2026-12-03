import { Pool } from 'pg';
import { getDb } from '../config/db';

export class ReferralRepository {
  private static get pool(): Pool {
    return getDb();
  }

  static async getTotalRewardsForUser(userId: string): Promise<number> {
    const res = await this.pool.query(
      `SELECT COALESCE(SUM(amount), 0)::float AS total
       FROM auth.referral_rewards
       WHERE user_id = public.try_uuid($1) AND status IN ('completed', 'credited')`,
      [userId]
    );
    return res.rows[0]?.total ?? 0;
  }

  static async createReferral(data: {
    referrerId: string;
    referredId: string;
    rewardAmount?: number;
  }): Promise<any> {
    const res = await this.pool.query(
      `INSERT INTO auth.customer_referrals (referrer_id, referred_id, reward_amount)
       VALUES ($1, $2, $3)
       ON CONFLICT (referrer_id, referred_id) DO NOTHING
       RETURNING *`,
      [data.referrerId, data.referredId, data.rewardAmount || 0]
    );
    return res.rows[0] || null;
  }

  static async findPendingByReferee(refereeId: string): Promise<any | null> {
    const res = await this.pool.query(
      `SELECT * FROM auth.customer_referrals
       WHERE referred_id = public.try_uuid($1) AND status IN ('pending', 'invited', 'booked')
       LIMIT 1`,
      [refereeId]
    );
    return res.rows[0] || null;
  }

  static async getHistory(userId: string): Promise<any[]> {
    const res = await this.pool.query(
      `SELECT cr.id, cr.referred_id, cr.status, cr.created_at, u.name, u.phone
       FROM auth.customer_referrals cr
       LEFT JOIN auth.users u ON u.id = cr.referred_id
       WHERE cr.referrer_id = public.try_uuid($1)
       ORDER BY cr.created_at DESC`,
      [userId]
    );
    return res.rows;
  }

  static async completeReferralTx(
    client: any,
    referralId: string,
    referrerId: string,
    refereeId: string
  ): Promise<any> {
    const referralRes = await client.query(
      `SELECT * FROM auth.customer_referrals
       WHERE id = public.try_uuid($1)
       FOR UPDATE`,
      [referralId]
    );
    const referral = referralRes.rows[0];
    if (!referral) throw new Error('Referral not found');
    if (String(referral.referrer_id) !== String(referrerId) || String(referral.referred_id) !== String(refereeId)) {
      throw new Error('Referral identity mismatch');
    }

    const existingReward = await client.query(
      `SELECT * FROM auth.referral_rewards WHERE referral_id = $1 LIMIT 1`,
      [referral.id]
    );
    if (existingReward.rows[0]) {
      await client.query(
        `UPDATE auth.customer_referrals SET status = 'completed', updated_at = NOW() WHERE id = $1`,
        [referral.id]
      );
      return { ...existingReward.rows[0], alreadyProcessed: true };
    }
    if (referral.status === 'completed') throw new Error('Referral reward ledger is missing');

    const rewardAmount = Number(referral.reward_amount);
    if (!Number.isFinite(rewardAmount) || rewardAmount <= 0) {
      throw new Error('Referral has no valid stored reward amount');
    }
    if (String(referral.currency || 'INR').toUpperCase() !== 'INR') {
      throw new Error('Referral reward currency is not supported');
    }

    const updated = await client.query(
      `UPDATE auth.customer_referrals
       SET status = 'completed', updated_at = NOW()
       WHERE id = $1 AND status IN ('pending', 'invited', 'booked')
       RETURNING id`,
      [referral.id]
    );
    if (updated.rowCount === 0) throw new Error('Referral is not in a rewardable state');

    const rewardRes = await client.query(
      `INSERT INTO auth.referral_rewards (
        user_id, referral_id, amount, currency, reward_type, status
      ) VALUES ($1, $2, $3, 'INR', 'wallet_credit', 'completed')
      RETURNING *`,
      [referrerId, referral.id, rewardAmount]
    );

    await client.query(
      `INSERT INTO payment.customer_wallets (user_id, balance, currency)
       VALUES ($1, 0, 'INR')
       ON CONFLICT (user_id) DO NOTHING`,
      [referrerId]
    );
    const walletRes = await client.query(
      `SELECT id, balance FROM payment.customer_wallets WHERE user_id = $1 FOR UPDATE`,
      [referrerId]
    );
    const balanceBefore = Number(walletRes.rows[0].balance);
    const walletUpdate = await client.query(
      `UPDATE payment.customer_wallets
       SET balance = balance + $1::NUMERIC, version = version + 1, updated_at = NOW()
       WHERE user_id = $2
       RETURNING balance`,
      [rewardAmount, referrerId]
    );
    const balanceAfter = Number(walletUpdate.rows[0].balance);

    await client.query(
      `INSERT INTO payment.customer_wallet_transactions (
        user_id, wallet_id, type, amount, balance_before, balance_after,
        currency, reference_type, reference_id, description
      ) VALUES ($1, $2, 'referral_credit', $3, $4, $5, 'INR', 'referral', $6, $7)`,
      [
        referrerId,
        walletRes.rows[0].id,
        rewardAmount,
        balanceBefore,
        balanceAfter,
        referral.id,
        'Customer referral reward',
      ]
    );

    return rewardRes.rows[0];
  }

  static async flagReferral(referralId: string, holdReason: string): Promise<void> {
    await this.pool.query(
      `UPDATE auth.customer_referrals
       SET status = 'cancelled', updated_at = NOW()
       WHERE id = public.try_uuid($1)`,
      [referralId]
    );
  }
}
