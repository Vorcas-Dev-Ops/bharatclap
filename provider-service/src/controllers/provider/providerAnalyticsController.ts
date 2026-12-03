import { Request, Response } from 'express';
import { getDb } from '../../config/db';
import { ProviderRepository } from '../../repositories/providerRepository';
import { getUsersBatch } from '../../utils/internalApi';
import { getLeadBalance } from '../../services/leadService';

export const getProviderPersonalAnalytics = async (req: any, res: Response): Promise<void> => {
  try {
    const provider = await ProviderRepository.findByUserId(req.user?._id || '');
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }

    const pool = getDb();
    const [requestsRes, earningsRes, balanceInfo] = await Promise.all([
      pool.query(
        `SELECT status FROM provider.job_requests
         WHERE provider_id = $1 AND created_at >= CURRENT_DATE`,
        [provider.id]
      ),
      pool.query(
        `SELECT COALESCE(SUM(amount), 0) AS total
         FROM provider.wallet_transactions
         WHERE provider_id = $1 AND type = 'credit' AND created_at >= date_trunc('month', CURRENT_DATE)`,
        [provider.id]
      ),
      getLeadBalance(provider.id)
    ]);

    const todayRequests = requestsRes.rows;
    const acceptedCount = todayRequests.filter(r => r.status === 'accepted').length;
    const totalRequests = todayRequests.length;
    const acceptanceRate = totalRequests > 0 ? Math.round((acceptedCount / totalRequests) * 100) : null;

    const monthlyEarnings = Number(earningsRes.rows[0]?.total) || 0;

    // Remaining leads are wallet-backed in the current schema (provider.lead_package_orders
    // tracks credits per order, not a running balance), so the canonical lead balance
    // helper is used. Package expiry is not recorded anywhere in the schema, hence null.
    const remainingLeads = Math.max(0, Number(balanceInfo.leadBalance) || 0);
    const earliestExpiry = null;

    res.json({
      jobsAssignedToday: totalRequests,
      jobsCompletedToday: provider.successful_bookings || 0,
      cancelledJobs: provider.cancellation_count || 0,
      acceptanceRate,
      remainingLeads,
      earliestExpiry,
      overallRating: Number(provider.average_rating) || 0,
      monthlyEarnings,
      availabilityStatus: provider.availability_status || 'offline'
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const getAdminProviderPerformanceAnalytics = async (req: Request, res: Response): Promise<void> => {
  try {
    const pool = getDb();
    const [providersRes, requestsRes, revenueRes, completionRes] = await Promise.all([
      pool.query(
        `SELECT id, user_id, provider_code, average_rating, successful_bookings, kyc_status, availability_status
         FROM provider.providers
         WHERE deleted_at IS NULL
         ORDER BY successful_bookings DESC
         LIMIT 50`
      ),
      pool.query(
        `SELECT status, EXTRACT(EPOCH FROM (responded_at - created_at)) AS accept_seconds
         FROM provider.job_requests`
      ),
      pool.query(
        `SELECT COALESCE(SUM(amount), 0) AS total
         FROM provider.lead_package_orders
         WHERE status = 'paid'`
      ),
      pool.query(
        `SELECT AVG(EXTRACT(EPOCH FROM (completed_at - started_at)) / 60)::numeric AS avg_minutes
         FROM booking.bookings
         WHERE completed_at IS NOT NULL AND started_at IS NOT NULL`
      )
    ]);

    const providers = providersRes.rows;
    const allRequests = requestsRes.rows;
    const totalProviders = providers.length;
    const totalRequests = allRequests.length;
    const acceptedRequests = allRequests.filter(r => r.status === 'accepted').length;
    const dispatchSuccessRate = totalRequests > 0 ? Math.round((acceptedRequests / totalRequests) * 100) : null;

    // Real averages from dispatch/booking history (null when no data yet)
    const acceptSamples = allRequests
      .map(r => Number(r.accept_seconds))
      .filter(v => Number.isFinite(v) && v >= 0);
    const averageAcceptanceTimeSeconds = acceptSamples.length > 0
      ? Math.round(acceptSamples.reduce((sum, v) => sum + v, 0) / acceptSamples.length)
      : null;
    const averageCompletionTimeMinutes = completionRes.rows[0]?.avg_minutes != null
      ? Math.round(Number(completionRes.rows[0].avg_minutes))
      : null;

    const userIds = providers.map(p => String(p.user_id)).filter(Boolean);
    const users = userIds.length > 0 ? await getUsersBatch(userIds) : [];
    const userMap = new Map(users.map((u: any) => [String(u._id), u]));

    const topProviders = providers.slice(0, 10).map(p => ({
      _id: p.id,
      name: userMap.get(String(p.user_id))?.name || 'Service Expert',
      completedJobs: Number(p.successful_bookings) || 0,
      rating: Number(p.average_rating) || 0,
      kycStatus: p.kyc_status,
      availabilityStatus: p.availability_status
    }));

    const totalPackageRevenue = Number(revenueRes.rows[0]?.total) || 0;

    res.json({
      totalProviders,
      dispatchSuccessRate,
      averageAcceptanceTimeSeconds,
      averageCompletionTimeMinutes,
      totalPackageRevenue,
      topProviders
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};
