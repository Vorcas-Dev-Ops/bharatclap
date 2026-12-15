import { Request, Response } from 'express';
import { getDb } from '../config/db';
import { getProvidersBatch, getCatalogBatch, getUsersBatch } from '../utils/internalApi';
import axios from 'axios';
import { VOID_BOOKING_STATUSES } from '@bharatclap/shared';

const AUTH_SERVICE_URL = process.env.AUTH_SERVICE_URL || 'http://127.0.0.1:5001';
const REFUND_SERVICE_URL = process.env.REFUND_SERVICE_URL || 'http://127.0.0.1:5007';

// Bookings whose financial snapshot must not contribute to report totals.
const VOID_STATUSES: string[] = [...VOID_BOOKING_STATUSES];

export const getReportsData = async (req: Request, res: Response): Promise<void> => {
  try {
    const { dateRange, startDate: customStart, endDate: customEnd } = req.query;

    const now = new Date();
    let startDate = new Date();
    let endDate = now;

    if (dateRange === 'Last 7 Days') {
      startDate.setDate(now.getDate() - 7);
    } else if (dateRange === 'Last 30 Days') {
      startDate.setDate(now.getDate() - 30);
    } else if (dateRange === 'Last 90 Days') {
      startDate.setDate(now.getDate() - 90);
    } else if (dateRange === 'This Month') {
      startDate = new Date(now.getFullYear(), now.getMonth(), 1);
    } else if (dateRange === 'Previous Month') {
      startDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      endDate = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
    } else if (dateRange === 'Custom' && customStart && customEnd) {
      startDate = new Date(customStart as string);
      endDate = new Date(customEnd as string);
      endDate.setHours(23, 59, 59, 999);
    } else {
      startDate.setDate(now.getDate() - 30);
    }

    const daysCount = Math.floor((endDate.getTime() - startDate.getTime()) / (1000 * 60 * 60 * 24));
    const db = getDb();

    // ── Run SQL queries and auth stats in parallel ───────────────────────────
    const trendQuery = daysCount <= 60
      ? `
        SELECT 
          EXTRACT(YEAR FROM created_at)::int AS year,
          EXTRACT(MONTH FROM created_at)::int AS month,
          EXTRACT(DAY FROM created_at)::int AS day,
          COALESCE(SUM(CASE WHEN status IN ('completed', 'service_completed') THEN payable_amount ELSE 0 END), 0)::float AS revenue,
          COUNT(*)::int AS bookings
        FROM booking.bookings
        WHERE deleted_at IS NULL AND created_at >= $1 AND created_at <= $2
        GROUP BY 1, 2, 3
        ORDER BY 1, 2, 3
      `
      : `
        SELECT 
          EXTRACT(YEAR FROM created_at)::int AS year,
          EXTRACT(MONTH FROM created_at)::int AS month,
          COALESCE(SUM(CASE WHEN status IN ('completed', 'service_completed') THEN payable_amount ELSE 0 END), 0)::float AS revenue,
          COUNT(*)::int AS bookings
        FROM booking.bookings
        WHERE deleted_at IS NULL AND created_at >= $1 AND created_at <= $2
        GROUP BY 1, 2
        ORDER BY 1, 2
      `;

    const [statusRes, trendRes, subserviceRes, providerRes, peakHoursRes, userStatsRes, financeRes, repeatRes, topSpenderRes, laneRes] = await Promise.all([
      // 1. Summary: count + revenue by status
      db.query(`
        SELECT status, COUNT(*)::int AS count, COALESCE(SUM(payable_amount), 0)::float AS revenue
        FROM booking.bookings
        WHERE deleted_at IS NULL AND created_at >= $1 AND created_at <= $2
        GROUP BY status
      `, [startDate, endDate]),

      // 2. Trend: daily (<=60 days) or monthly
      db.query(trendQuery, [startDate, endDate]),

      // 3. Revenue + completed-booking counts by subservice (top 10 for category breakdown)
      db.query(`
        SELECT subservice_id, COALESCE(SUM(payable_amount), 0)::float AS revenue, COUNT(*)::int AS bookings
        FROM booking.bookings
        WHERE deleted_at IS NULL AND status IN ('completed', 'service_completed') AND created_at >= $1 AND created_at <= $2 AND subservice_id IS NOT NULL
        GROUP BY subservice_id
        ORDER BY revenue DESC
        LIMIT 10
      `, [startDate, endDate]),

      // 4. Provider performance
      db.query(`
        SELECT provider_id, COALESCE(SUM(payable_amount), 0)::float AS revenue, COUNT(*)::int AS bookings
        FROM booking.bookings
        WHERE deleted_at IS NULL AND status IN ('completed', 'service_completed') AND created_at >= $1 AND created_at <= $2 AND provider_id IS NOT NULL
        GROUP BY provider_id
        ORDER BY revenue DESC
        LIMIT 20
      `, [startDate, endDate]),

      // 5. Peak hours
      db.query(`
        SELECT EXTRACT(HOUR FROM (created_at AT TIME ZONE 'Asia/Kolkata'))::int AS hour, COUNT(*)::int AS bookings
        FROM booking.bookings
        WHERE deleted_at IS NULL AND created_at >= $1 AND created_at <= $2
        GROUP BY 1
        ORDER BY 1
      `, [startDate, endDate]),

      // 6. Customer stats
      axios.get(`${AUTH_SERVICE_URL}/api/users/stats`).catch(() => ({ data: { totalCustomers: 0 } })),

      // 7. REAL recognized-revenue lanes from the applied financial snapshots
      //    (one latest snapshot per booking) — never a percentage heuristic.
      db.query(`
        WITH ranked AS (
          SELECT DISTINCT ON (s.booking_id) s.*, b.subservice_id
          FROM booking.booking_financial_snapshots s
          JOIN booking.bookings b ON b.id = s.booking_id
          WHERE b.deleted_at IS NULL
            AND NOT (b.status = ANY($3::text[]))
            AND b.created_at >= $1 AND b.created_at <= $2
          ORDER BY s.booking_id, s.snapshot_version DESC
        )
        SELECT COALESCE(SUM(platform_fee_base), 0)::float   AS platform_fee_revenue,
               COALESCE(SUM(commission_amount), 0)::float   AS commission_revenue,
               COALESCE(SUM(platform_fee_gst), 0)::float    AS platform_fee_gst,
               COALESCE(SUM(commission_gst_amount), 0)::float AS commission_gst,
               COALESCE(SUM(service_gst_amount), 0)::float  AS service_gst,
               COALESCE(SUM(tds_amount), 0)::float          AS tds,
               COALESCE(SUM(tcs_amount), 0)::float          AS tcs,
               COALESCE(SUM(provider_net_amount), 0)::float AS provider_net
        FROM ranked
      `, [startDate, endDate, VOID_STATUSES]),

      // 8. Repeat customers: >1 COMPLETED booking inside the window.
      db.query(`
        WITH per_user AS (
          SELECT user_id, COUNT(*)::int AS completed
          FROM booking.bookings
          WHERE deleted_at IS NULL AND status IN ('completed', 'service_completed')
            AND created_at >= $1 AND created_at <= $2
          GROUP BY user_id
        )
        SELECT COUNT(*)::int AS total_customers,
               COUNT(*) FILTER (WHERE completed >= 2)::int AS repeat_customers
        FROM per_user
      `, [startDate, endDate]),

      // 9. Top spender by completed payable amount inside the window.
      db.query(`
        SELECT user_id, COALESCE(SUM(payable_amount), 0)::float AS spent
        FROM booking.bookings
        WHERE deleted_at IS NULL AND status IN ('completed', 'service_completed')
          AND created_at >= $1 AND created_at <= $2
        GROUP BY user_id
        ORDER BY spent DESC
        LIMIT 1
      `, [startDate, endDate]),

      // 10. REAL recognized lanes grouped by subservice (for commission/GST
      //     per-category exports — no percentage redistribution).
      db.query(`
        WITH ranked AS (
          SELECT DISTINCT ON (s.booking_id) s.booking_id, s.commission_amount, s.platform_fee_base,
                 s.platform_fee_gst, s.commission_gst_amount, s.service_gst_amount, b.subservice_id
          FROM booking.booking_financial_snapshots s
          JOIN booking.bookings b ON b.id = s.booking_id
          WHERE b.deleted_at IS NULL
            AND NOT (b.status = ANY($3::text[]))
            AND b.created_at >= $1 AND b.created_at <= $2
          ORDER BY s.booking_id, s.snapshot_version DESC
        )
        SELECT subservice_id,
               COALESCE(SUM(commission_amount), 0)::float  AS commission,
               COALESCE(SUM(platform_fee_base), 0)::float  AS platform_fee,
               COALESCE(SUM(platform_fee_gst + commission_gst_amount + service_gst_amount), 0)::float AS gst,
               COUNT(*)::int AS bookings
        FROM ranked
        WHERE subservice_id IS NOT NULL
        GROUP BY subservice_id
      `, [startDate, endDate, VOID_STATUSES])
    ]);

    const statusAgg = statusRes.rows;
    const trendAgg = trendRes.rows;
    const subserviceAgg = subserviceRes.rows;
    const providerAgg = providerRes.rows;
    const peakHoursAgg = peakHoursRes.rows;

    // ── Hydrate subservice + provider names ──────────────────────────────────
    const subserviceIds = subserviceAgg.map((d: any) => d.subservice_id?.toString()).filter(Boolean);
    const providerIds = providerAgg.map((d: any) => d.provider_id?.toString()).filter(Boolean);

    const [catalogData, providers] = await Promise.all([
      subserviceIds.length > 0 ? getCatalogBatch(subserviceIds, [], [], []) : { subservices: [], services: [], categories: [], coupons: [] },
      providerIds.length > 0 ? getProvidersBatch(providerIds) : []
    ]);

    const subservices = catalogData?.subservices || [];
    const allServiceIds = [...new Set(subservices.map((s: any) => (s.service_id || s._id)?.toString()).filter(Boolean))];
    const catalogData2 = allServiceIds.length > 0
      ? await getCatalogBatch([], allServiceIds, [], [])
      : { subservices: [], services: [], categories: [], coupons: [] };

    const services = catalogData2?.services || [];
    const serviceNameMap = new Map(services.map((s: any) => [String(s._id || s.id), s.service_name || s.name || 'Unknown']));
    const subMap = new Map(subservices.map((s: any) => [
      String(s._id || s.id),
      serviceNameMap.get(String(s.service_id)) || s.subservice_name || s.name || 'Unknown'
    ]));
    const provMap = new Map((Array.isArray(providers) ? providers : []).map((p: any) => [String(p._id || p.id), p]));

    // ── Summary stats ────────────────────────────────────────────────────────
    let totalBookings = 0, completedCount = 0, cancelledCount = 0, pendingCount = 0, totalRevenue = 0;
    for (const s of statusAgg) {
      totalBookings += s.count;
      if (s.status === 'completed' || s.status === 'service_completed') {
        completedCount = s.count;
        totalRevenue = s.revenue;
      } else if (['cancelled', 'rejected'].includes(s.status)) {
        cancelledCount += s.count;
      } else {
        pendingCount += s.count;
      }
    }

    // Recognized lanes come from the applied snapshots (query 7), NOT from a
    // percentage of gross. When snapshots are missing for the window the lanes
    // are zero because no financial state was applied — that is real, unlike a
    // invented 15% cut.
    const fin = financeRes.rows[0] || {};
    const platformFeeRevenue = Number(fin.platform_fee_revenue || 0);
    const commissionEarned = Number(fin.commission_revenue || 0);
    const recognizedRevenue = platformFeeRevenue + commissionEarned;
    const providerEarnings = Number(fin.provider_net || 0);
    const gstLanes = {
      platformFeeGst: Number(fin.platform_fee_gst || 0),
      commissionGst: Number(fin.commission_gst || 0),
      serviceGst: Number(fin.service_gst || 0),
      tds: Number(fin.tds || 0),
      tcs: Number(fin.tcs || 0),
    };
    const completedPct = totalBookings > 0 ? (completedCount / totalBookings) * 100 : 0;
    const cancelledPct = totalBookings > 0 ? (cancelledCount / totalBookings) * 100 : 0;
    const pendingPct = totalBookings > 0 ? (pendingCount / totalBookings) * 100 : 0;

    // ── Trend data ───
    const revenueTrend: { name: string; revenue: number }[] = [];
    const bookingTrendData: { name: string; bookings: number }[] = [];

    if (daysCount <= 60) {
      const trendMap = new Map(trendAgg.map((d: any) => [
        `${d.year}-${d.month}-${d.day}`,
        { revenue: d.revenue as number, bookings: d.bookings as number }
      ]));
      for (let i = daysCount; i >= 0; i--) {
        const d = new Date(endDate);
        d.setDate(d.getDate() - i);
        const key = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
        const entry = trendMap.get(key) || { revenue: 0, bookings: 0 };
        const name = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
        revenueTrend.push({ name, revenue: entry.revenue });
        bookingTrendData.push({ name, bookings: entry.bookings });
      }
    } else {
      const trendMap = new Map(trendAgg.map((d: any) => [
        `${d.year}-${d.month}`,
        { revenue: d.revenue as number, bookings: d.bookings as number }
      ]));
      let current = new Date(startDate.getFullYear(), startDate.getMonth(), 1);
      while (current <= endDate) {
        const key = `${current.getFullYear()}-${current.getMonth() + 1}`;
        const entry = trendMap.get(key) || { revenue: 0, bookings: 0 };
        const name = current.toLocaleDateString('en-US', { month: 'short', year: '2-digit' });
        revenueTrend.push({ name, revenue: entry.revenue });
        bookingTrendData.push({ name, bookings: entry.bookings });
        current.setMonth(current.getMonth() + 1);
      }
    }

    // ── Revenue by category (real subservice aggregation) ────────────────────
    const revByCategoryMap = new Map<string, { value: number; bookings: number }>();
    for (const d of subserviceAgg) {
      const name = subMap.get(String(d.subservice_id)) || 'Others';
      const prev = revByCategoryMap.get(name) || { value: 0, bookings: 0 };
      revByCategoryMap.set(name, { value: prev.value + d.revenue, bookings: prev.bookings + Number(d.bookings || 0) });
    }
    const revByCategory = Array.from(revByCategoryMap.entries())
      .map(([name, v]) => ({ name, value: v.value, bookings: v.bookings }))
      .sort((a, b) => b.value - a.value)
      .slice(0, 5);

    // ── Real commission / GST lanes per category (query 10) ──────────────────
    const laneByCategoryMap = new Map<string, { commission: number; platformFee: number; gst: number }>();
    for (const d of laneRes.rows) {
      const name = subMap.get(String(d.subservice_id)) || 'Others';
      const prev = laneByCategoryMap.get(name) || { commission: 0, platformFee: 0, gst: 0 };
      laneByCategoryMap.set(name, {
        commission: prev.commission + Number(d.commission || 0),
        platformFee: prev.platformFee + Number(d.platform_fee || 0),
        gst: prev.gst + Number(d.gst || 0),
      });
    }
    const commissionByCategory = Array.from(laneByCategoryMap.entries())
      .map(([name, v]) => ({ name, value: v.commission, platformFee: v.platformFee, gst: v.gst }))
      .sort((a, b) => b.value - a.value);

    // ── Provider analytics ────────────────────────────────────────────────────
    let topEarningProvider = { name: 'N/A', amount: 0 };
    let mostBookedProvider = { name: 'N/A', bookings: 0 };
    let highestRatedProvider = { name: 'N/A', rating: 0 };
    const inactiveProviders = (Array.isArray(providers) ? providers : []).filter((p: any) => !p.isActive).length;

    for (const d of providerAgg) {
      const p: any = provMap.get(String(d.provider_id)) || {};
      const name = p.name || p.full_name || 'Unknown';
      if (d.revenue > topEarningProvider.amount) topEarningProvider = { name, amount: d.revenue };
      if (d.bookings > mostBookedProvider.bookings) mostBookedProvider = { name, bookings: d.bookings };
    }
    (Array.isArray(providers) ? providers : []).forEach((p: any) => {
      const rating = p.rating || p.average_rating || 0;
      if (rating > highestRatedProvider.rating) {
        highestRatedProvider = { name: p.name || p.full_name || 'Unknown', rating };
      }
    });

    // ── Peak hours ────────────────────────────────────────────────────────────
    const peakHoursMap = new Map<number, number>(peakHoursAgg.map((d: any) => [d.hour as number, d.bookings as number]));
    const peakHours = Array.from({ length: 24 }, (_, i) => ({
      hour: `${i}:00`,
      bookings: peakHoursMap.get(i) || 0
    }));

    // ── Customer stats (real) ────────────────────────────────────────────────
    const totalCustomers = userStatsRes.data?.totalCustomers || 0;
    const repeatCustomers = Number(repeatRes.rows[0]?.repeat_customers || 0);

    // Top spender: real completed-spend ranking, name hydrated from auth-service
    // (best-effort — the amount stays real even if the name lookup fails).
    let topSpender: { name: string; amount: number } = { name: 'N/A', amount: 0 };
    const topRow = topSpenderRes.rows[0];
    if (topRow) {
      let name = 'Unknown';
      try {
        const users = await getUsersBatch([String(topRow.user_id)]);
        const u: any = (Array.isArray(users) ? users : [])[0] || {};
        name = u.name || u.full_name || [u.first_name, u.last_name].filter(Boolean).join(' ') || 'Unknown';
      } catch { /* hydration failure keeps the real amount, name unknown */ }
      topSpender = { name, amount: Number(topRow.spent || 0) };
    }

    // ── Refunds: real summary from refund-service. When unreachable we return
    // refund: null and the UI shows "unavailable" — never an invented rate.
    let refundSummary: any = null;
    try {
      const rr = await axios.get(
        `${REFUND_SERVICE_URL}/api/refunds/admin/finance-summary?from=${encodeURIComponent(startDate.toISOString())}&to=${encodeURIComponent(endDate.toISOString())}`,
        {
          headers: req.headers.authorization ? { authorization: req.headers.authorization } : {},
          timeout: 5000,
        }
      );
      refundSummary = rr.data?.data ?? rr.data ?? null;
    } catch {
      refundSummary = null;
    }

    res.json({
      period: { startDate, endDate, granularity: daysCount <= 60 ? 'daily' : 'monthly' },
      revenue: {
        total: totalRevenue,
        recognizedRevenue,
        platformFee: platformFeeRevenue,
        commission: commissionEarned,
        providerEarnings,
        trend: revenueTrend,
        byCategory: revByCategory,
        gst: gstLanes
      },
      booking: {
        total: totalBookings,
        completed: completedCount,
        completedPct,
        cancelledPct,
        pendingPct,
        trend: bookingTrendData,
        byCategory: revByCategory.map(c => ({ name: c.name, value: c.bookings })),
        peakHours
      },
      provider: {
        topEarning: topEarningProvider,
        mostBooked: mostBookedProvider,
        highestRated: highestRatedProvider,
        inactiveCount: inactiveProviders
      },
      customer: {
        total: totalCustomers,
        repeat: repeatCustomers,
        topSpender
      },
      // null ⇒ refund-service unavailable; the UI must show "unavailable",
      // never a zeroed or estimated refund figure.
      refund: refundSummary
        ? {
            completed: refundSummary.completed || null,
            pending: refundSummary.pending || null,
          }
        : null,
      commission: {
        total: commissionEarned,
        platformFeeTotal: platformFeeRevenue,
        byCategory: commissionByCategory,
        topCategories: revByCategory
      }
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};
