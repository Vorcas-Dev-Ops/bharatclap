import { Request, Response, NextFunction } from 'express';
import { getDb } from '../config/db';
import { getCache, setCache } from '../config/redis';
import { sendSuccess, RESOLVED_PAYMENT_STATUSES, sqlPaymentStatusList, PAYOUT_IN_FLIGHT_STATUSES, SETTLEMENT_PENDING_STATUSES, COMPLETED_BOOKING_STATUSES, sqlStringList } from '@bharatclap/shared';
import { getUsersBatch, getCatalogBatch } from '../utils/internalApi';
import axios from 'axios';

const internalKey = process.env.INTERNAL_SERVICE_KEY || '';
// provider-service listens on 5003. The previous 5002 fallback pointed this at
// catalog-service, which answers 404 for /api/providers/stats and the .catch()
// below hid it, so the dashboard silently lost its provider counts.
const providerServiceUrl = process.env.PROVIDER_SERVICE_URL || 'http://127.0.0.1:5003';
const DASHBOARD_CACHE_TTL = 60; // 60 seconds

export const getDashboardStats = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const forceRefresh = req.query.force_refresh === 'true';
    const db = getDb();
    const now = new Date();

    // ── Resolve filters (date window + category + location) ──
    const startDateStr = (req.query.startDate as string || '').trim();
    const endDateStr = (req.query.endDate as string || '').trim();
    const category = (req.query.category as string || '').trim();
    const location = (req.query.location as string || '').trim();

    // Default period = last 7 days so the label matches the data.
    const from = startDateStr ? new Date(`${startDateStr}T00:00:00.000Z`) : new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const to = endDateStr ? new Date(`${endDateStr}T23:59:59.999Z`) : now;

    // Cache key MUST include the filter signature, otherwise filtered results
    // collide across different date/category/location selections.
    //
    // The window is bucketed to the TTL first. `to` defaults to `now` at
    // millisecond precision (and `from` is derived from it), so an un-bucketed
    // signature was unique for every request: the 60s cache could never hit and
    // each dashboard poll re-ran the whole aggregate fan-out. Bucketing means a
    // hit is at most DASHBOARD_CACHE_TTL stale, which is what a 60s cache is for
    // -- the queries below still run on the exact window. Explicit date strings
    // land on fixed buckets too (00:00:00.000Z and 23:59:59.999Z are exact
    // multiples of the bucket), so filtered views keep working as before.
    const bucketMs = DASHBOARD_CACHE_TTL * 1000;
    const scopeSig = `${Math.floor(from.getTime() / bucketMs)}|${Math.floor(to.getTime() / bucketMs)}|${category || '*'}|${location || '*'}`;
    const cacheKey = `booking:admin:dashboard_stats:${Buffer.from(scopeSig).toString('base64url')}`;
    if (!forceRefresh) {
      const cached = await getCache(cacheKey);
      if (cached) {
        try {
          sendSuccess(res, 200, 'Dashboard overview stats fetched successfully (cached)', JSON.parse(cached));
          return;
        } catch (_) {}
      }
    }

    // ── Money expressions: use the real commission snapshot per booking,
    //    only falling back to 15% when neither commission_amount nor the
    //    commission_percentage snapshot exists (legacy rows). ──
    const platformExpr = `CASE WHEN COALESCE(b.commission_amount, 0) > 0 THEN b.commission_amount
        WHEN b.commission_percentage IS NOT NULL THEN COALESCE(b.payable_amount, b.service_price, 0) * b.commission_percentage / 100.0
        ELSE COALESCE(b.payable_amount, b.service_price, 0) * 0.15 END`;
    const providerExpr = `CASE WHEN COALESCE(b.provider_payout, 0) > 0 THEN b.provider_payout
        WHEN b.commission_percentage IS NOT NULL THEN COALESCE(b.payable_amount, b.service_price, 0) * (100 - b.commission_percentage) / 100.0
        ELSE COALESCE(b.payable_amount, b.service_price, 0) * 0.85 END`;

    // ── Shared scope builder: category/location joins + optional date window ──
    const buildScope = (withDate: boolean) => {
      const params: any[] = [];
      const clauses: string[] = ['b.deleted_at IS NULL'];
      let joins = '';
      if (category) {
        joins += ` JOIN catalog.subservices ss ON b.subservice_id = ss.id JOIN catalog.services sv ON ss.service_id = sv.id JOIN catalog.categories cat ON sv.category_id = cat.id`;
        clauses.push(`cat.name = $${params.push(category)}`);
      }
      if (location) {
        joins += ` JOIN auth.addresses addr ON b.address_id = addr.id`;
        clauses.push(`(addr.area_locality ILIKE $${params.push(location)} OR addr.city ILIKE $${params.push(location)})`);
      }
      if (withDate) {
        clauses.push(`b.created_at >= $${params.push(from)}`);
        clauses.push(`b.created_at <= $${params.push(to)}`);
      }
      return { joins, where: clauses.join(' AND '), params };
    };

    const periodScope = buildScope(true);
    const liveScope = buildScope(false);

    // ── Period-scoped aggregates (revenue split, completion, active) ──
    const periodQuery = db.query(`
      SELECT
        COUNT(*)::int AS total_bookings,
        COUNT(*) FILTER (WHERE b.status IN (${sqlStringList(COMPLETED_BOOKING_STATUSES)}))::int AS completed_count,
        COUNT(*) FILTER (WHERE b.status IN ('cancelled', 'rejected', 'refund_processing', 'unassigned_timeout', 'no_availability', 'HIGH_DEMAND_TIMEOUT', 'cancellation_requested', 'expired'))::int AS cancelled_count,
        COUNT(*) FILTER (WHERE b.status IN ('pending', 'scheduled', 'provider_searching', 'assigned', 'accepted', 'on_the_way', 'arrived', 'in_progress', 'waiting_start_otp', 'waiting_end_otp'))::int AS active_count,
        COALESCE(SUM(COALESCE(b.payable_amount, b.service_price, 0)) FILTER (WHERE b.status IN (${sqlStringList(COMPLETED_BOOKING_STATUSES)})), 0)::float AS gross_revenue,
        COALESCE(SUM(${platformExpr}) FILTER (WHERE b.status IN (${sqlStringList(COMPLETED_BOOKING_STATUSES)})), 0)::float AS platform_revenue,
        COALESCE(SUM(${providerExpr}) FILTER (WHERE b.status IN (${sqlStringList(COMPLETED_BOOKING_STATUSES)})), 0)::float AS provider_earnings
      FROM booking.bookings b ${periodScope.joins}
      WHERE ${periodScope.where}
    `, periodScope.params);

    // ── 10-stage pipeline breakdown (period-scoped) ──
    const statusQuery = db.query(`
      SELECT b.status, COUNT(*)::int AS count
      FROM booking.bookings b ${periodScope.joins}
      WHERE ${periodScope.where}
      GROUP BY b.status
    `, periodScope.params);

    // ── Recent bookings (period-scoped) ──
    // Every column is qualified: periodScope.joins attaches catalog.subservices /
    // catalog.services / catalog.categories / auth.addresses, all of which carry
    // their own id, status and created_at, so a bare column list made Postgres
    // fail with `column reference "id" is ambiguous` and the whole dashboard
    // answered 500 for any category/location filter.
    const recentQuery = db.query(`
      SELECT b.id, b.booking_id, b.user_id, b.subservice_id, b.status, b.payable_amount, b.created_at
      FROM booking.bookings b ${periodScope.joins}
      WHERE ${periodScope.where}
      ORDER BY b.created_at DESC
      LIMIT 8
    `, periodScope.params);

    // ── Live / today + stuck counts (category/location scoped, NOT period
    //    scoped — these answer "what is happening right now"). ──
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    const startOfYesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 0, 0, 0, 0);
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
    const twoHoursAgo = new Date(now.getTime() - 2 * 60 * 60 * 1000);
    const thirtyMinAgo = new Date(now.getTime() - 30 * 60 * 1000);
    const threeHoursAgo = new Date(now.getTime() - 3 * 60 * 60 * 1000);
    const tenMinAgo = new Date(now.getTime() - 10 * 60 * 1000);

    const lp = [...liveScope.params];
    const iToday = lp.push(startOfToday);
    const i2h = lp.push(twoHoursAgo);
    const i30m = lp.push(thirtyMinAgo);
    const i3h = lp.push(threeHoursAgo);
    const i10m = lp.push(tenMinAgo);
    const iYestStart = lp.push(startOfYesterday);
    const iMonth = lp.push(startOfMonth);
    const todayActive = `(b.completed_at >= $${iToday} OR b.updated_at >= $${iToday} OR b.created_at >= $${iToday})`;

    const liveQuery = db.query(`
      SELECT
        COUNT(*) FILTER (WHERE b.created_at >= $${iToday})::int AS today_bookings,
        COALESCE(SUM(COALESCE(b.payable_amount, b.service_price, 0)) FILTER (WHERE b.status IN (${sqlStringList(COMPLETED_BOOKING_STATUSES)}) AND ${todayActive}), 0)::float AS today_gross,
        COALESCE(SUM(${platformExpr}) FILTER (WHERE b.status IN (${sqlStringList(COMPLETED_BOOKING_STATUSES)}) AND ${todayActive}), 0)::float AS today_revenue,
        COUNT(*) FILTER (WHERE b.status IN ('cancelled', 'rejected', 'unassigned_timeout', 'no_availability', 'HIGH_DEMAND_TIMEOUT') AND (b.updated_at >= $${iToday} OR b.created_at >= $${iToday}))::int AS cancelled_today,
        COUNT(*) FILTER (WHERE b.status IN (${sqlStringList(COMPLETED_BOOKING_STATUSES)}) AND ${todayActive})::int AS completed_today,
        COUNT(*) FILTER (WHERE b.status IN ('pending', 'provider_searching'))::int AS jobs_waiting,
        COUNT(*) FILTER (WHERE b.status IN ('accepted', 'on_the_way', 'arrived', 'in_progress', 'waiting_start_otp', 'waiting_end_otp'))::int AS jobs_running,
        COALESCE(SUM(COALESCE(b.payable_amount, b.service_price, 0)) FILTER (WHERE b.status IN (${sqlStringList(COMPLETED_BOOKING_STATUSES)}) AND b.created_at >= $${iYestStart} AND b.created_at < $${iToday}), 0)::float AS yesterday_revenue,
        COALESCE(SUM(COALESCE(b.payable_amount, b.service_price, 0)) FILTER (WHERE b.status IN (${sqlStringList(COMPLETED_BOOKING_STATUSES)}) AND b.created_at >= $${iMonth}), 0)::float AS mtd_revenue,
        COUNT(*) FILTER (WHERE b.status = 'accepted' AND b.accepted_at <= $${i2h})::int AS accepted_over_2h,
        COUNT(*) FILTER (WHERE b.status = 'waiting_start_otp' AND b.updated_at <= $${i30m})::int AS waiting_start_over_30m,
        COUNT(*) FILTER (WHERE b.status = 'waiting_end_otp' AND b.updated_at <= $${i3h})::int AS waiting_end_over_3h,
        COUNT(*) FILTER (WHERE b.status = 'provider_searching' AND b.updated_at <= $${i10m})::int AS searching_over_10m,
        (SELECT COUNT(*)::int FROM booking.release_requests rr WHERE rr.status = 'pending') AS pending_release_requests
      FROM booking.bookings b ${liveScope.joins}
      WHERE ${liveScope.where}
    `, lp);

    // ── Admin work-queue counts (organisation-wide, NOT booking-scoped) ──
    //    `booking.bookings.settlement_status` / `refund_status` are legacy mirror
    //    columns that nothing keeps in sync, so counting them made the dashboard
    //    badges permanently 0 (or disagreeing with the page they link to). Each
    //    badge now reads the canonical table that its target page lists:
    //      • Pending Payouts     → provider.payouts     (same set /admin/payouts
    //                              aggregates into its "Pending Payouts" card)
    //      • Pending Refunds     → payment.refunds      (same set
    //                              /admin/refunds/pending lists)
    //      • Pending Settlements → provider.provider_settlements awaiting payout
    //      • COD Collections     → COD settlements still to be remitted
    //    A schema that is not reachable degrades to zeros instead of 500-ing the
    //    whole dashboard.
    const adminQueueQuery = db.query(`
      SELECT
        (SELECT COUNT(*)::int FROM provider.payouts
          WHERE status IN (${sqlStringList(PAYOUT_IN_FLIGHT_STATUSES)})) AS pending_payouts,
        (SELECT COUNT(*)::int FROM payment.refunds
          WHERE status IN ('REQUESTED', 'MANUAL_REVIEW')) AS pending_refunds,
        (SELECT COUNT(*)::int FROM provider.provider_settlements
          WHERE status IN (${sqlStringList(SETTLEMENT_PENDING_STATUSES)})) AS pending_settlements,
        (SELECT COUNT(*)::int FROM provider.provider_settlements
          WHERE payment_type = 'cod' AND status = 'cod_pending') AS pending_cod_collections,
        (SELECT COUNT(*)::int FROM provider.providers
          WHERE deleted_at IS NULL AND is_online IS TRUE) AS live_providers,
        (SELECT COUNT(*)::int FROM provider.providers
          WHERE deleted_at IS NULL AND is_online IS TRUE
            AND is_busy IS NOT TRUE AND availability_status = 'available') AS available_providers,
        (SELECT ROUND(100.0 * COUNT(*) FILTER (WHERE payment_status = 'Captured')
            / NULLIF(COUNT(*) FILTER (WHERE payment_status IN (${sqlPaymentStatusList(RESOLVED_PAYMENT_STATUSES)})), 0), 1)
          FROM payment.payments) AS payment_success_rate,
        (SELECT COALESCE(SUM(cod_due_amount), 0)::float FROM provider.provider_settlements
          WHERE payment_type = 'cod' AND status = 'cod_pending') AS cod_held_amount
    `).catch(() => ({ rows: [{}] } as any));

    // ── Top service areas (period-scoped) — the address is only reachable via
    //    booking.address_id, so join auth.addresses (already joined by the
    //    location filter — reuse that alias instead of double-joining). Prefer
    //    the locality, fall back to city, then 'Unknown'.
    const addrJoin = location ? '' : ' LEFT JOIN auth.addresses addr ON b.address_id = addr.id';
    const topAreasQuery = db.query(`
      SELECT COALESCE(NULLIF(TRIM(addr.area_locality), ''), NULLIF(TRIM(addr.city), ''), 'Unknown') AS name,
        COUNT(*)::int AS orders,
        COALESCE(SUM(COALESCE(b.payable_amount, b.service_price, 0)), 0)::float AS revenue
      FROM booking.bookings b ${periodScope.joins}${addrJoin}
      WHERE ${periodScope.where}
      GROUP BY 1
      ORDER BY orders DESC
      LIMIT 5
    `, periodScope.params).catch(() => ({ rows: [] } as any));

    const [aggregatedStatsRes, statusRes, recentBookingsRes, liveRes, adminQueueRes, topAreasRes] = await Promise.all([
      periodQuery, statusQuery, recentQuery, liveQuery, adminQueueQuery, topAreasQuery,
    ]);

    const statsRow = aggregatedStatsRes.rows[0] || {};
    const liveRow = liveRes.rows[0] || {};
    const queueRow = (adminQueueRes as any)?.rows?.[0] || {};
    const totalBookings = statsRow.total_bookings || 0;
    const cancelledOrders = statsRow.cancelled_count || 0;
    const activeBookings = statsRow.active_count || 0;
    const completedCount = statsRow.completed_count || 0;

    const grossRevenue = statsRow.gross_revenue || 0;
    const platformRevenue = statsRow.platform_revenue || 0;
    const providerEarnings = statsRow.provider_earnings || 0;
    const todayRevenue = liveRow.today_revenue || 0;
    const todayGross = liveRow.today_gross || 0;
    const todayBookings = liveRow.today_bookings || 0;
    const cancelledToday = liveRow.cancelled_today || 0;

    const eligibleForCompletion = completedCount + cancelledOrders;
    const completionRate = eligibleForCompletion > 0 ? Math.round((completedCount / eligibleForCompletion) * 1000) / 10 : 0;

    const acceptedOver2h = liveRow.accepted_over_2h || 0;
    const waitingStartOver30m = liveRow.waiting_start_over_30m || 0;
    const waitingEndOver3h = liveRow.waiting_end_over_3h || 0;
    const searchingOver10m = liveRow.searching_over_10m || 0;
    const pendingRefunds = Number(queueRow.pending_refunds) || 0;
    const pendingPayouts = Number(queueRow.pending_payouts) || 0;
    const pendingSettlements = Number(queueRow.pending_settlements) || 0;
    const pendingCodCollections = Number(queueRow.pending_cod_collections) || 0;
    const liveProvidersOnline = queueRow.live_providers == null ? null : Number(queueRow.live_providers);
    const availableProvidersOnline = queueRow.available_providers == null ? null : Number(queueRow.available_providers);
    const pendingReleaseRequests = liveRow.pending_release_requests || 0;
    // Payment health degrades to nulls (not 0%) when the payment schema is
    // unreachable or no terminal attempt exists yet — 0% would read as an outage.
    const paymentSuccessRate = queueRow.payment_success_rate == null ? null : Number(queueRow.payment_success_rate);
    const codHeldAmount = queueRow.cod_held_amount == null ? null : Number(queueRow.cod_held_amount);
    const topAreas = ((topAreasRes as any)?.rows || []).map((r: any) => ({
      name: r.name,
      orders: Number(r.orders) || 0,
      revenue: Number(r.revenue) || 0,
    }));

    // ── Map raw statuses into the 10-stage operational pipeline ──
    const statusToStage: Record<string, string> = {
      pending: 'pending', scheduled: 'pending',
      provider_searching: 'searching', unassigned_timeout: 'searching', no_availability: 'searching', HIGH_DEMAND_TIMEOUT: 'searching',
      assigned: 'assigned', provider_accepted: 'assigned', reassigned: 'assigned',
      accepted: 'accepted', confirmed: 'accepted', ready_confirmed: 'accepted',
      on_the_way: 'travelling',
      arrived: 'arrived', reached: 'arrived', waiting_start_otp: 'arrived', otp_verified: 'arrived',
      in_progress: 'running',
      waiting_end_otp: 'payment_pending', payment_pending: 'payment_pending',
      completed: 'completed', service_completed: 'completed',
      cancelled: 'cancelled', rejected: 'cancelled', refund_processing: 'cancelled',
      cancellation_requested: 'cancelled', delayed: 'cancelled', expired: 'cancelled',
    };
    const statusBreakdown: Record<string, number> = {
      pending: 0, searching: 0, assigned: 0, accepted: 0, travelling: 0,
      arrived: 0, running: 0, payment_pending: 0, completed: 0, cancelled: 0,
    };
    statusRes.rows.forEach((r: any) => {
      const stage = statusToStage[r.status];
      if (stage) statusBreakdown[stage] += r.count;
    });

    // Enrich recent bookings with user names + service names
    const recentBookingsRaw = recentBookingsRes.rows;
    let recentBookings: any[] = [];
    if (recentBookingsRaw.length > 0) {
      const userIds = [...new Set(recentBookingsRaw.map(b => b.user_id?.toString()).filter(Boolean))];
      const subserviceIds = [...new Set(recentBookingsRaw.map(b => b.subservice_id?.toString()).filter(Boolean))];

      const [users, catalogData] = await Promise.all([
        getUsersBatch(userIds).catch(() => []),
        getCatalogBatch(subserviceIds, [], [], []).catch(() => ({ subservices: [], services: [], categories: [], coupons: [] }))
      ]);

      const userMap = new Map((users as any[]).map(u => [String(u._id || u.id), u]));
      const subMap = new Map(catalogData.subservices.map((s: any) => [String(s._id || s.id), s.subservice_name || s.name || 'Service']));

      recentBookings = recentBookingsRaw.map(b => {
        const u: any = userMap.get(String(b.user_id)) || {};
        return {
          id: b.booking_id || String(b.id).slice(-8).toUpperCase(),
          client: u.name || u.full_name || u.phone || 'Customer',
          service: subMap.get(String(b.subservice_id)) || 'Service',
          status: b.status,
          price: Number(b.payable_amount) || 0,
          color: b.status === 'completed' ? 'green' : b.status === 'cancelled' ? 'red' : 'blue',
          date: b.created_at
        };
      });
    }

    // External service counts
    let userCount = 0;
    let providerCount = 0;
    let verifiedProviders = 0;
    let pendingVerification = 0;

    try {
      const [authRes, pRes] = await Promise.all([
        axios.get(`${process.env.AUTH_SERVICE_URL || 'http://127.0.0.1:5001'}/api/users/stats`, {
          headers: { 'x-internal-service-key': internalKey }, timeout: 1500
        }).catch(() => null),
        axios.get(`${providerServiceUrl}/api/providers/stats`, {
          headers: { 'x-internal-service-key': internalKey }, timeout: 1500
        }).catch(() => null)
      ]);

      if (authRes?.data) {
        userCount = authRes.data.totalCustomers || 0;
      }
      if (pRes?.data) {
        const pd = pRes.data?.data || pRes.data;
        providerCount = pd.total || pd.totalProviders || 0;
        verifiedProviders = pd.verified || 0;
        pendingVerification = pd.pending || 0;
      }
    } catch (_) {}

    // ── Live operations (folded into stats so the BFF's single /stats call
    //    carries everything; /live-kpis is not routed through the aggregation
    //    layer). ──
    const jobsWaiting = liveRow.jobs_waiting || 0;
    const jobsRunning = liveRow.jobs_running || 0;
    const completedToday = liveRow.completed_today || 0;
    const yesterdayRevenue = liveRow.yesterday_revenue || 0;
    const mtdRevenue = liveRow.mtd_revenue || 0;
    const queueHealth = jobsWaiting > 10 ? 'RED' : jobsWaiting > 5 ? 'YELLOW' : 'GREEN';
    const cancellationPercent = eligibleForCompletion > 0
      ? Math.round((cancelledOrders / eligibleForCompletion) * 1000) / 10
      : 0;

    const busyProviders = liveProvidersOnline != null && availableProvidersOnline != null
      ? Math.max(0, liveProvidersOnline - availableProvidersOnline)
      : 0;

    const live = {
      // is_online is maintained by the provider location heartbeat, so these are
      // real presence counts (previously: total providers, and "total - running
      // jobs" which mixed jobs with providers).
      liveProviders: liveProvidersOnline ?? providerCount,
      availableProviders: availableProvidersOnline ?? 0,
      busyProviders,
      jobsWaiting,
      runningJobs: jobsRunning,
      completedToday,
      cancelledToday,
      todayRevenue,
      yesterdayRevenue,
      mtdRevenue,
      queueHealth,
    };

    const payload = {
      period: {
        from: from.toISOString(),
        to: to.toISOString(),
        category: category || null,
        location: location || null,
      },
      todayRevenue,
      todayGross,
      todayBookings,
      activeBookings,
      completionRate,
      totalCustomers: userCount,
      totalProviders: providerCount,
      verifiedProviders,
      pendingVerification,
      pendingSettlements,
      pendingCodCollections,
      cancelledToday,
      totalBookings,
      grossRevenue,
      platformRevenue,
      providerEarnings,
      cancelledOrders,
      completedBookings: completedCount,
      statusBreakdown,
      live,
      payments: { successRate: paymentSuccessRate, codHeldAmount },
      topAreas,
      healthMetrics: { completionRate, cancellationPercent },
      stuckBookings: {
        acceptedOver2h,
        waitingStartOver30m,
        waitingEndOver3h,
        searchingOver10m,
        pendingRefunds,
        pendingPayouts,
        pendingReleaseRequests,
      },
      recentBookings,
    };

    // Cache payload (per filter signature) for 60 seconds (non-blocking)
    setCache(cacheKey, payload, DASHBOARD_CACHE_TTL).catch(() => {});

    sendSuccess(res, 200, 'Dashboard overview stats fetched successfully', payload);
  } catch (err) {
    next(err);
  }
};

const LIVE_KPIS_CACHE_KEY = 'booking:admin:live_kpis';
const LIVE_KPIS_CACHE_TTL = 30; // 30 seconds

export const getLiveKpis = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const forceRefresh = req.query.force_refresh === 'true';

    if (!forceRefresh) {
      const cached = await getCache(LIVE_KPIS_CACHE_KEY);
      if (cached) {
        try {
          const parsed = JSON.parse(cached);
          sendSuccess(res, 200, 'Live operational KPIs fetched successfully (cached)', parsed);
          return;
        } catch (_) {}
      }
    }

    const db = getDb();
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    const startOfYesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 0, 0, 0, 0);
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);

    // Consolidate 9 operational queries into 1 single FILTER query
    const kpiStatsRes = await db.query(`
      SELECT
        COUNT(*) FILTER (WHERE status IN (${sqlStringList(COMPLETED_BOOKING_STATUSES)}) AND (completed_at >= $1 OR updated_at >= $1 OR created_at >= $1))::int AS today_completed,
        COUNT(*) FILTER (WHERE status = 'cancelled' AND created_at >= $1)::int AS today_cancelled,
        COALESCE(SUM(COALESCE(payable_amount, service_price, 0)) FILTER (WHERE status IN (${sqlStringList(COMPLETED_BOOKING_STATUSES)}) AND (completed_at >= $1 OR updated_at >= $1 OR created_at >= $1)), 0)::float AS today_revenue,
        COALESCE(SUM(COALESCE(payable_amount, service_price, 0)) FILTER (WHERE status IN (${sqlStringList(COMPLETED_BOOKING_STATUSES)}) AND ((completed_at >= $2 AND completed_at < $1) OR (updated_at >= $2 AND updated_at < $1) OR (created_at >= $2 AND created_at < $1))), 0)::float AS yesterday_revenue,
        COALESCE(SUM(COALESCE(payable_amount, service_price, 0)) FILTER (WHERE status IN (${sqlStringList(COMPLETED_BOOKING_STATUSES)}) AND (completed_at >= $3 OR updated_at >= $3 OR created_at >= $3)), 0)::float AS mtd_revenue,
        COUNT(*) FILTER (WHERE status IN ('pending', 'provider_searching'))::int AS jobs_waiting,
        COUNT(*) FILTER (WHERE status IN ('accepted', 'on_the_way', 'arrived', 'in_progress', 'waiting_start_otp', 'waiting_end_otp'))::int AS jobs_running,
        COUNT(*) FILTER (WHERE status IN (${sqlStringList(COMPLETED_BOOKING_STATUSES)}))::int AS total_completed,
        COUNT(*) FILTER (WHERE status IN ('completed', 'service_completed', 'cancelled'))::int AS total_eligible
      FROM booking.bookings
      WHERE deleted_at IS NULL
    `, [startOfToday, startOfYesterday, startOfMonth]);

    const row = kpiStatsRes.rows[0] || {};
    const todayCompleted = row.today_completed || 0;
    const todayCancelled = row.today_cancelled || 0;
    const todayRevenue = row.today_revenue || 0;
    const yesterdayRevenue = row.yesterday_revenue || 0;
    const mtdRevenue = row.mtd_revenue || 0;
    const jobsWaiting = row.jobs_waiting || 0;
    const jobsRunning = row.jobs_running || 0;
    const totalCompleted = row.total_completed || 0;
    const totalEligible = row.total_eligible || 0;

    const completionRate = totalEligible > 0 ? Math.round((totalCompleted / totalEligible) * 1000) / 10 : 0;
    const cancellationRate = totalEligible > 0 ? Math.round(((totalEligible - totalCompleted) / totalEligible) * 1000) / 10 : 0;

    let liveProviders = 0;
    let busyProviders = 0;

    try {
      const pRes = await axios.get(`${providerServiceUrl}/api/providers/stats`, {
        headers: { 'x-internal-service-key': internalKey }, timeout: 3000
      }).catch(() => null);
      if (pRes?.data) {
        const pd = pRes.data?.data || pRes.data;
        liveProviders = pd.total || pd.totalProviders || 0;
      }
    } catch (_) {}

    const availableProviders = Math.max(0, liveProviders - busyProviders);

    const kpis = {
      liveProviders,
      busyProviders,
      availableProviders,
      jobsWaiting,
      runningJobs: jobsRunning,
      completedToday: todayCompleted,
      cancelledToday: todayCancelled,
      todayRevenue,
      yesterdayRevenue,
      mtdRevenue,
      queueHealth: jobsWaiting > 10 ? 'RED' : jobsWaiting > 5 ? 'YELLOW' : 'GREEN'
    };

    const healthMetrics = {
      completionRate,
      cancellationPercent: cancellationRate,
    };

    const payload = {
      kpis,
      healthMetrics,
      timestamp: new Date().toISOString()
    };

    setCache(LIVE_KPIS_CACHE_KEY, payload, LIVE_KPIS_CACHE_TTL).catch(() => {});

    sendSuccess(res, 200, 'Live operational KPIs fetched successfully', payload);
  } catch (err) {
    next(err);
  }
};

export const getLiveQueue = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const db = getDb();
    const result = await db.query(`
      SELECT status, COUNT(*)::int AS count
      FROM booking.bookings
      WHERE deleted_at IS NULL
      GROUP BY status
    `);

    const statusMap: Record<string, number> = {};
    result.rows.forEach(q => {
      statusMap[q.status] = q.count;
    });

    const liveQueue = {
      pending: statusMap['pending'] || 0,
      searching_provider: statusMap['provider_searching'] || statusMap['searching'] || 0,
      assigned: statusMap['assigned'] || 0,
      accepted: statusMap['accepted'] || 0,
      travelling: statusMap['travelling'] || statusMap['on_the_way'] || 0,
      arrived: statusMap['arrived'] || statusMap['waiting_start_otp'] || 0,
      service_running: statusMap['in_progress'] || statusMap['running'] || 0,
      payment_pending: statusMap['waiting_end_otp'] || statusMap['payment_pending'] || 0,
      completed: statusMap['completed'] || 0,
      cancelled: statusMap['cancelled'] || 0
    };

    sendSuccess(res, 200, 'Live booking queue fetched successfully', { liveQueue });
  } catch (err) {
    next(err);
  }
};
