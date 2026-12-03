import { Request, Response } from 'express';
import { getDb } from '../config/db';
import { getProvidersBatch, getCatalogBatch, getUsersBatch } from '../utils/internalApi';
import { getCache, setCache } from '../config/redis';

/* ─────────────────────────────────────────────────────────────────────────────
   1. REVENUE CHART  – monthly revenue for last 12 months (current vs previous year)
──────────────────────────────────────────────────────────────────────────── */
export const getRevenueChart = async (req: Request, res: Response): Promise<void> => {
  try {
    const { grouping = 'monthly' } = req.query;
    const cacheKey = `charts:revenue:${grouping}`;
    const cached = await getCache(cacheKey);
    if (cached) {
      res.json(JSON.parse(cached));
      return;
    }

    const db = getDb();
    const now = new Date();
    const currentYear = now.getFullYear();
    const previousYear = currentYear - 1;

    let labels: string[] = [];
    let currentData: number[] = [];
    let previousData: number[] = [];

    if (grouping === 'daily') {
      const currentStart = new Date(now);
      currentStart.setDate(now.getDate() - 13);
      currentStart.setHours(0, 0, 0, 0);

      const previousStart = new Date(currentStart);
      previousStart.setDate(currentStart.getDate() - 14);

      const result = await db.query(`
        SELECT 
          CASE WHEN COALESCE(completed_at, created_at) >= $3 THEN 'current' ELSE 'previous' END AS period,
          EXTRACT(YEAR FROM COALESCE(completed_at, created_at))::int AS year,
          EXTRACT(MONTH FROM COALESCE(completed_at, created_at))::int AS month,
          EXTRACT(DAY FROM COALESCE(completed_at, created_at))::int AS day,
          COALESCE(SUM(COALESCE(payable_amount, service_price, 0)), 0)::float AS revenue
        FROM booking.bookings
        WHERE deleted_at IS NULL AND status IN ('completed', 'service_completed')
          AND ((completed_at >= $1 AND completed_at <= $2) OR (created_at >= $1 AND created_at <= $2))
        GROUP BY 1, 2, 3, 4
      `, [previousStart, now, currentStart]);

      for (let i = 0; i < 14; i++) {
        const d = new Date(currentStart);
        d.setDate(d.getDate() + i);
        labels.push(`${d.getDate()} ${d.toLocaleString('en-US', { month: 'short' })}`);
        currentData.push(0);
        previousData.push(0);
      }

      result.rows.forEach((d: any) => {
        const dateStr = `${d.year}-${d.month}-${d.day}`;
        const rev = Math.round(d.revenue);

        for (let i = 0; i < 14; i++) {
          const cd = new Date(currentStart);
          cd.setDate(cd.getDate() + i);
          if (`${cd.getFullYear()}-${cd.getMonth() + 1}-${cd.getDate()}` === dateStr) {
            if (d.period === 'current') currentData[i] = rev;
          }
          const pd = new Date(previousStart);
          pd.setDate(pd.getDate() + i);
          if (`${pd.getFullYear()}-${pd.getMonth() + 1}-${pd.getDate()}` === dateStr) {
            if (d.period === 'previous') previousData[i] = rev;
          }
        }
      });
    } else if (grouping === 'quarterly') {
      const startDate = new Date(`${previousYear}-01-01`);
      const endDate = new Date(`${currentYear}-12-31T23:59:59.999Z`);

      const result = await db.query(`
        SELECT 
          EXTRACT(YEAR FROM created_at)::int AS year,
          EXTRACT(QUARTER FROM created_at)::int AS quarter,
          COALESCE(SUM(COALESCE(payable_amount, service_price, 0)), 0)::float AS revenue
        FROM booking.bookings
        WHERE deleted_at IS NULL AND status IN ('completed', 'service_completed')
          AND created_at >= $1 AND created_at <= $2
        GROUP BY 1, 2
      `, [startDate, endDate]);

      labels = ['Q1', 'Q2', 'Q3', 'Q4'];
      currentData = [0, 0, 0, 0];
      previousData = [0, 0, 0, 0];

      result.rows.forEach((d: any) => {
        const rev = Math.round(d.revenue);
        const idx = d.quarter - 1;
        if (d.year === currentYear) currentData[idx] = rev;
        else if (d.year === previousYear) previousData[idx] = rev;
      });
    } else if (grouping === 'yearly') {
      const startYear = currentYear - 4;
      const startDate = new Date(`${startYear}-01-01`);
      const endDate = new Date(`${currentYear}-12-31T23:59:59.999Z`);

      const result = await db.query(`
        SELECT 
          EXTRACT(YEAR FROM created_at)::int AS year,
          COALESCE(SUM(COALESCE(payable_amount, service_price, 0)), 0)::float AS revenue
        FROM booking.bookings
        WHERE deleted_at IS NULL AND status IN ('completed', 'service_completed')
          AND created_at >= $1 AND created_at <= $2
        GROUP BY 1
      `, [startDate, endDate]);

      for (let i = 0; i < 5; i++) {
        labels.push(String(startYear + i));
        currentData.push(0);
        previousData.push(0);
      }

      result.rows.forEach((d: any) => {
        const rev = Math.round(d.revenue);
        const idx = d.year - startYear;
        if (idx >= 0 && idx < 5) currentData[idx] = rev;
      });
    } else {
      // Monthly (default)
      const startDate = new Date(`${previousYear}-01-01`);
      const endDate = new Date(`${currentYear}-12-31T23:59:59.999Z`);

      const result = await db.query(`
        SELECT 
          EXTRACT(YEAR FROM created_at)::int AS year,
          EXTRACT(MONTH FROM created_at)::int AS month,
          COALESCE(SUM(COALESCE(payable_amount, service_price, 0)), 0)::float AS revenue
        FROM booking.bookings
        WHERE deleted_at IS NULL AND status IN ('completed', 'service_completed')
          AND created_at >= $1 AND created_at <= $2
        GROUP BY 1, 2
      `, [startDate, endDate]);

      labels = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      currentData = Array(12).fill(0);
      previousData = Array(12).fill(0);

      result.rows.forEach((d: any) => {
        const rev = Math.round(d.revenue);
        const idx = d.month - 1;
        if (d.year === currentYear) currentData[idx] = rev;
        else if (d.year === previousYear) previousData[idx] = rev;
      });
    }

    const totalRevenue = currentData.reduce((a, b) => a + b, 0);
    const totalPrev = previousData.reduce((a, b) => a + b, 0);
    const growthPct = totalPrev > 0 ? (((totalRevenue - totalPrev) / totalPrev) * 100).toFixed(1) : '0.0';

    const chartResult = { months: labels, currentData, previousData, totalRevenue, growthPct };
    await setCache(cacheKey, chartResult, 60);
    res.json(chartResult);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

/* ─────────────────────────────────────────────────────────────────────────────
   2. BOOKING CHART  – rolling daily demand trend vs the aligned previous period.
   A fixed Mon–Sun week is misleading early in the week (partial "current" vs a
   full "previous"); this compares the last N days against the N days before
   them, in the report timezone, and adds a per-day completion overlay.
──────────────────────────────────────────────────────────────────────────── */
export const getBookingChart = async (req: Request, res: Response): Promise<void> => {
  try {
    // Rolling window: 7-30 days, default 14.
    const daysReq = Number(req.query.days);
    const days = Number.isFinite(daysReq) ? Math.min(30, Math.max(7, Math.trunc(daysReq))) : 14;

    const tz = process.env.DASHBOARD_TIMEZONE || 'Asia/Kolkata';
    const safeTz = /^[A-Za-z0-9_+\-:\/.]+$/.test(tz) ? tz : 'Asia/Kolkata';

    const cacheKey = `charts:bookings:${days}`;
    const cached = await getCache(cacheKey);
    if (cached) {
      res.json(JSON.parse(cached));
      return;
    }

    const db = getDb();

    // Calendar day keys (YYYY-MM-DD) in the report timezone, oldest -> newest.
    const todayKey = new Intl.DateTimeFormat('en-CA', { timeZone: safeTz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const [ty, tm, td] = todayKey.split('-').map(Number);
    const keyAt = (back: number) => new Date(Date.UTC(ty, tm - 1, td - back)).toISOString().slice(0, 10);
    const currentKeys = Array.from({ length: days }, (_, i) => keyAt(days - 1 - i));
    const previousKeys = Array.from({ length: days }, (_, i) => keyAt(2 * days - 1 - i));

    const result = await db.query(`
      SELECT
        to_char(created_at AT TIME ZONE '${safeTz}', 'YYYY-MM-DD') AS day,
        COUNT(*)::int AS created_count,
        COUNT(*) FILTER (WHERE status IN ('completed', 'service_completed'))::int AS completed_count
      FROM booking.bookings
      WHERE deleted_at IS NULL
        AND created_at >= NOW() - ($1::int * INTERVAL '1 day')
      GROUP BY 1
    `, [2 * days + 1]);

    const createdByKey = new Map<string, { created: number; completed: number }>();
    result.rows.forEach((r: any) => createdByKey.set(r.day, { created: r.created_count, completed: r.completed_count }));

    const pick = (keys: string[], field: 'created' | 'completed') =>
      keys.map(k => createdByKey.get(k)?.[field] ?? 0);

    const currentWeek = pick(currentKeys, 'created');
    const previousWeek = pick(previousKeys, 'created');
    const completed = pick(currentKeys, 'completed');

    const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const dayName = (key: string) => WEEKDAYS[(new Date(`${key}T00:00:00Z`).getUTCDay() + 6) % 7];
    const dateLabel = (key: string) => {
      const [, m, d] = key.split('-').map(Number);
      return `${d} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1]}`;
    };

    const currentTotal = currentWeek.reduce((a, b) => a + b, 0);
    const previousTotal = previousWeek.reduce((a, b) => a + b, 0);
    const completedTotal = completed.reduce((a, b) => a + b, 0);
    const deltaPct = previousTotal > 0 ? Math.round(((currentTotal - previousTotal) / previousTotal) * 1000) / 10 : null;
    const bestIdx = currentWeek.indexOf(Math.max(...currentWeek));
    const bestDay = currentTotal > 0
      ? { key: currentKeys[bestIdx], label: `${dayName(currentKeys[bestIdx])} · ${dateLabel(currentKeys[bestIdx])}`, count: currentWeek[bestIdx] }
      : null;

    const chartResult = {
      // Backward-compatible keys (weekday-abbreviated buckets of the current window)
      days: currentKeys.map(dayName),
      currentWeek,
      previousWeek,
      // Enhanced payload
      dates: currentKeys.map(dateLabel),
      completed,
      windowDays: days,
      timezone: safeTz,
      totals: {
        current: currentTotal,
        previous: previousTotal,
        deltaPct,
        dailyAvg: Math.round((currentTotal / days) * 10) / 10,
        completedTotal,
        completionRatePct: currentTotal > 0 ? Math.round((completedTotal / currentTotal) * 1000) / 10 : 0,
        bestDay
      }
    };
    await setCache(cacheKey, chartResult, 300);
    res.json(chartResult);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

/* ─────────────────────────────────────────────────────────────────────────────
   3. ORDER STATUS (Donut)  – completed / pending / cancelled percentages
──────────────────────────────────────────────────────────────────────────── */
export const getOrderStatus = async (req: Request, res: Response): Promise<void> => {
  try {
    const cacheKey = `charts:orderStatus`;
    const cached = await getCache(cacheKey);
    if (cached) {
      res.json(JSON.parse(cached));
      return;
    }

    const db = getDb();
    const result = await db.query(`
      SELECT status, COUNT(*)::int AS count
      FROM booking.bookings
      WHERE deleted_at IS NULL
      GROUP BY status
    `);

    let completed = 0, pending = 0, cancelled = 0, total = 0;
    result.rows.forEach((d: any) => {
      total += d.count;
      if (d.status === 'completed' || d.status === 'service_completed') completed += d.count;
      else if (['cancelled', 'rejected', 'refund_processing', 'unassigned_timeout', 'no_availability', 'HIGH_DEMAND_TIMEOUT'].includes(d.status)) cancelled += d.count;
      else pending += d.count;
    });

    const pct = (n: number) => total > 0 ? Math.round((n / total) * 100) : 0;

    const chartResult = {
      total,
      data: [
        { name: 'Completed', value: pct(completed), color: '#2563EB' },
        { name: 'Pending', value: pct(pending), color: '#60A5FA' },
        { name: 'Cancelled', value: pct(cancelled), color: '#F87171' }
      ]
    };
    await setCache(cacheKey, chartResult, 300);
    res.json(chartResult);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

/* ─────────────────────────────────────────────────────────────────────────────
   4. SERVICE DISTRIBUTION (Pie)  – top 5 services by booking count
──────────────────────────────────────────────────────────────────────────── */
export const getServiceDistribution = async (req: Request, res: Response): Promise<void> => {
  try {
    const cacheKey = `charts:serviceDistribution`;
    const cached = await getCache(cacheKey);
    if (cached) {
      res.json(JSON.parse(cached));
      return;
    }

    const db = getDb();
    const result = await db.query(`
      SELECT subservice_id, COUNT(*)::int AS count
      FROM booking.bookings
      WHERE deleted_at IS NULL AND subservice_id IS NOT NULL
      GROUP BY subservice_id
      ORDER BY count DESC
      LIMIT 10
    `);

    const subserviceIds = result.rows.map((d: any) => d.subservice_id?.toString()).filter(Boolean);

    if (subserviceIds.length === 0) {
      res.json({ services: [] });
      return;
    }

    const catalogData = await getCatalogBatch(subserviceIds, [], [], []);
    const serviceIds = [...new Set(catalogData.subservices.map((s: any) => (s.service_id || s._id)?.toString()).filter(Boolean))];
    const catalogData2 = serviceIds.length > 0 ? await getCatalogBatch([], serviceIds, [], []) : { subservices: [], services: [], categories: [], coupons: [] };

    const serviceMap = new Map(catalogData2.services.map((s: any) => [String(s._id || s.id), s.service_name || s.name || 'Unknown']));
    const subserviceMap = new Map(catalogData.subservices.map((s: any) => [
      String(s._id || s.id),
      String(serviceMap.get(String(s.service_id)) || s.subservice_name || s.name || 'Unknown')
    ]));

    const COLORS = ['#2563EB', '#3B82F6', '#60A5FA', '#93C5FD', '#BFDBFE', '#DBEAFE'];
    const serviceCountMap = new Map<string, number>();
    let grandTotal = 0;

    result.rows.forEach((d: any) => {
      const name = subserviceMap.get(String(d.subservice_id)) || 'Others';
      serviceCountMap.set(name, (serviceCountMap.get(name) || 0) + d.count);
      grandTotal += d.count;
    });

    const sorted = [...serviceCountMap.entries()].sort((a, b) => b[1] - a[1]);
    const top4 = sorted.slice(0, 4);
    const othersCount = sorted.slice(4).reduce((acc, [, c]) => acc + c, 0);
    if (othersCount > 0) top4.push(['Others', othersCount]);

    const resServices = top4.map(([name, count], i) => ({
      name,
      value: grandTotal > 0 ? Math.round((count / grandTotal) * 100) : 0,
      color: COLORS[i] || COLORS[COLORS.length - 1]
    }));

    const sum = resServices.reduce((a, b) => a + b.value, 0);
    if (resServices.length > 0 && sum !== 100) resServices[0].value += (100 - sum);

    const finalResult = { services: resServices };
    await setCache(cacheKey, finalResult, 300);
    res.json(finalResult);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

/* ─────────────────────────────────────────────────────────────────────────────
   5. PROVIDER PERFORMANCE  – top 5 providers by completed jobs + avg rating
──────────────────────────────────────────────────────────────────────────── */
export const getProviderPerformance = async (req: Request, res: Response): Promise<void> => {
  try {
    const cacheKey = `charts:providerPerformance`;
    const cached = await getCache(cacheKey);
    if (cached) {
      res.json(JSON.parse(cached));
      return;
    }

    const db = getDb();
    const result = await db.query(`
      SELECT provider_id, COUNT(*)::int AS jobs
      FROM booking.bookings
      WHERE deleted_at IS NULL AND status IN ('completed', 'service_completed') AND provider_id IS NOT NULL
      GROUP BY provider_id
      ORDER BY jobs DESC
      LIMIT 5
    `);

    const providerIds = result.rows.map((d: any) => d.provider_id?.toString()).filter(Boolean);

    const providers = providerIds.length > 0 ? await getProvidersBatch(providerIds) : [];
    const provMap = new Map(providers.map((p: any) => [String(p._id || p.id), p]));

    const chartProviders = result.rows.map((d: any) => {
      const p: any = provMap.get(String(d.provider_id)) || {};
      return {
        name: p.name || p.full_name || 'Unknown Provider',
        jobs: d.jobs,
        rating: parseFloat((p.average_rating || p.rating || 4.5).toFixed(1))
      };
    });

    const finalResult = { providers: chartProviders };
    await setCache(cacheKey, finalResult, 300);
    res.json(finalResult);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

/* ─────────────────────────────────────────────────────────────────────────────
   6. PEAK TIME HEATMAP  – demand density by day-of-week × hour slot.
   Uses the SERVICE time (scheduled_at, falling back to created_at) so the map
   answers "when do jobs actually happen" (staffing/dispatch), not "when people
   tap book". Windowed (default last 90 days) so recent patterns dominate.
──────────────────────────────────────────────────────────────────────────── */
export const getPeakTimeHeatmap = async (req: Request, res: Response): Promise<void> => {
  try {
    // Window: last N days (7-365, default 90).
    const daysReq = Number(req.query.days);
    const days = Number.isFinite(daysReq) ? Math.min(365, Math.max(7, Math.trunc(daysReq))) : 90;

    // Report timezone (IST default); validated to keep the SQL literal safe.
    const tz = process.env.DASHBOARD_TIMEZONE || 'Asia/Kolkata';
    const safeTz = /^[A-Za-z0-9_+\-:\/.]+$/.test(tz) ? tz : 'Asia/Kolkata';

    const cacheKey = `charts:peakTime:${days}`;
    const cached = await getCache(cacheKey);
    if (cached) {
      res.json(JSON.parse(cached));
      return;
    }

    const db = getDb();
    const HOURS = ['9am', '11am', '1pm', '3pm', '5pm', '7pm', '9pm'];
    const HOUR_RANGES = [9, 11, 13, 15, 17, 19, 21];
    const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

    const result = await db.query(`
      SELECT
        EXTRACT(ISODOW FROM local_ts)::int AS day_of_week,
        EXTRACT(HOUR FROM local_ts)::int AS hour,
        COUNT(*)::int AS count
      FROM (
        SELECT COALESCE(scheduled_at, created_at) AT TIME ZONE '${safeTz}' AS local_ts
        FROM booking.bookings
        WHERE deleted_at IS NULL
          AND COALESCE(scheduled_at, created_at) >= NOW() - ($1::int * INTERVAL '1 day')
      ) t
      GROUP BY 1, 2
    `, [days]);

    // counts[day 0-6 Mon-Sun][hourSlot 0-6]; offHours = demand outside 9am-11pm
    const counts: number[][] = Array.from({ length: 7 }, () => Array(7).fill(0));
    let offHours = 0;
    let windowTotal = 0;

    result.rows.forEach((d: any) => {
      windowTotal += d.count;
      // ISODOW: 1=Mon .. 7=Sun -> index 0..6
      const dayIdx = d.day_of_week - 1;
      if (dayIdx < 0 || dayIdx > 6) { offHours += d.count; return; }
      const h = d.hour;
      const slotIdx = HOUR_RANGES.findIndex((hr, i) =>
        h >= hr && (i === HOUR_RANGES.length - 1 || h < HOUR_RANGES[i + 1])
      );
      if (slotIdx < 0) { offHours += d.count; return; }
      counts[dayIdx][slotIdx] += d.count;
    });

    const maxCount = Math.max(...counts.flat(), 1);
    const data = counts.map(row => row.map(c => Math.round((c / maxCount) * 100) / 100));
    const trackedTotal = counts.flat().reduce((s, c) => s + c, 0);

    const dayTotals = counts.map(row => row.reduce((s, c) => s + c, 0));
    const slotTotals = HOURS.map((_, si) => counts.reduce((s, row) => s + row[si], 0));

    // Top slots (peak cell + top-3 chips) by raw count.
    const cells: { dayIdx: number; slotIdx: number; count: number }[] = [];
    counts.forEach((row, di) => row.forEach((c, hi) => { if (c > 0) cells.push({ dayIdx: di, slotIdx: hi, count: c }); }));
    cells.sort((a, b) => b.count - a.count);
    const toSlot = (c: { dayIdx: number; slotIdx: number; count: number }) => ({
      day: DAYS[c.dayIdx],
      dayIndex: c.dayIdx,
      hour: HOURS[c.slotIdx],
      hourIndex: c.slotIdx,
      count: c.count,
      sharePct: trackedTotal > 0 ? Math.round((c.count / trackedTotal) * 1000) / 10 : 0
    });
    const topSlots = cells.slice(0, 3).map(toSlot);
    const peak = topSlots[0] || null;
    const busiestDay = dayTotals.length
      ? DAYS[dayTotals.indexOf(Math.max(...dayTotals))]
      : null;

    const finalResult = {
      hours: HOURS,
      days: DAYS,
      data,
      counts,
      windowDays: days,
      timezone: safeTz,
      totalBookings: windowTotal,
      trackedBookings: trackedTotal,
      offHoursBookings: offHours,
      dayTotals,
      slotTotals,
      peak,
      busiestDay,
      topSlots
    };
    await setCache(cacheKey, finalResult, 600);
    res.json(finalResult);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

/* ─────────────────────────────────────────────────────────────────────────────
   7. RECENT REVIEWS  – latest 5 reviews with user + provider names
──────────────────────────────────────────────────────────────────────────── */
export const getRecentReviews = async (req: Request, res: Response): Promise<void> => {
  try {
    const cacheKey = `charts:recentReviews`;
    const cached = await getCache(cacheKey);
    if (cached) {
      res.json(JSON.parse(cached));
      return;
    }

    const db = getDb();
    const reviewsResult = await db.query(`
      SELECT id, booking_id, user_id, provider_id, rating, comment, created_at
      FROM booking.reviews
      ORDER BY created_at DESC
      LIMIT 5
    `);

    const reviews = reviewsResult.rows;
    if (reviews.length === 0) {
      res.json({ reviews: [] });
      return;
    }

    const userIds = [...new Set(reviews.map((r: any) => r.user_id?.toString()).filter(Boolean))];
    const providerIds = [...new Set(reviews.map((r: any) => r.provider_id?.toString()).filter(Boolean))];

    const [users, providers] = await Promise.all([
      getUsersBatch(userIds).catch(() => []),
      getProvidersBatch(providerIds).catch(() => []),
    ]);

    const userMap = new Map((users as any[]).map(u => [String(u._id || u.id), u]));
    const provMap = new Map((providers as any[]).map(p => [String(p._id || p.id), p]));

    const result = reviews.map((r: any) => {
      const u: any = userMap.get(String(r.user_id)) || {};
      const p: any = provMap.get(String(r.provider_id)) || {};
      return {
        user: u.name || u.full_name || u.phone || 'Customer',
        rating: r.rating,
        comment: r.comment || '',
        provider: p.name || p.full_name || 'Provider',
      };
    });

    const finalResult = { reviews: result };
    await setCache(cacheKey, finalResult, 300);
    res.json(finalResult);
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};
