"use client";

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import {
  RefreshCw,
  Play,
  Pause,
  Ban,
  History as HistoryIcon,
  Inbox,
  ArrowUpRight,
  Clock,
  CalendarDays,
  Repeat,
} from 'lucide-react';
import Button from '../common/Button';
import ConfirmationModal from '../common/ConfirmationModal';
import { apiClient } from '@/config/api';
import { DATETIME_SHORT } from '@/lib/format';
import {
  WEEKDAY_LABELS_SUN_FIRST,
  RECURRING_FREQUENCIES,
  type RecurringPlanAction,
} from '@/lib/labels';

type PlanStatus = 'active' | 'paused' | 'completed' | 'cancelled';
type RunStatus = 'PENDING' | 'PROCESSING' | 'CREATED' | 'SKIPPED' | 'FAILED';

interface RecurringPlan {
  id: string;
  user_id: string;
  subservice_id: string;
  address_id: string;
  frequency: (typeof RECURRING_FREQUENCIES)[number];
  days_of_week: number[] | null;
  day_of_month: number | null;
  time_of_day: string;
  timezone: string;
  start_date: string;
  end_date: string | null;
  total_occurrences: number | null;
  occurrences_done: number;
  payment_method: 'cod' | 'online';
  max_authorized_price: number | null;
  status: PlanStatus;
  next_run_at: string | null;
  last_run_at: string | null;
  created_at: string;
  updated_at: string;
  customer_name?: string | null;
  customer_phone?: string | null;
  subservice_name?: string | null;
}

interface RecurringRun {
  id: string;
  scheduled_for: string;
  status: RunStatus;
  reason: string | null;
  last_error: string | null;
  booking_id: string | null;
  attempt_count: number;
}

const ROWS_PER_PAGE = 25;
const WEEKDAY_LABELS: string[] = [...WEEKDAY_LABELS_SUN_FIRST];

const statusTone: Record<PlanStatus, string> = {
  active: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  paused: 'bg-amber-50 text-amber-700 border-amber-200',
  completed: 'bg-blue-50 text-blue-700 border-blue-200',
  cancelled: 'bg-rose-50 text-rose-700 border-rose-200',
};

const runStatusTone: Record<RunStatus, string> = {
  PENDING: 'bg-gray-50 text-gray-600 border-gray-200',
  PROCESSING: 'bg-amber-50 text-amber-700 border-amber-200',
  CREATED: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  SKIPPED: 'bg-blue-50 text-blue-700 border-blue-200',
  FAILED: 'bg-rose-50 text-rose-700 border-rose-200',
};

const describeFrequency = (plan: RecurringPlan): string => {
  if (plan.frequency === 'daily') {
    return `Daily at ${plan.time_of_day}`;
  }
  if (plan.frequency === 'weekly') {
    const days = (plan.days_of_week || []).map((d) => WEEKDAY_LABELS[d] ?? String(d)).join(', ');
    return `Weekly on ${days || '—'} at ${plan.time_of_day}`;
  }
  return `Monthly on day ${plan.day_of_month ?? '—'} at ${plan.time_of_day}`;
};

const formatInstant = (iso: string | null | undefined): string => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('en-IN', DATETIME_SHORT);
};

const RecurringPlans: React.FC = () => {
  const [plans, setPlans] = useState<RecurringPlan[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [statusFilter, setStatusFilter] = useState<'all' | PlanStatus>('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [confirm, setConfirm] = useState<{ plan: RecurringPlan; action: RecurringPlanAction } | null>(null);
  const [runsPlan, setRunsPlan] = useState<RecurringPlan | null>(null);
  const [runs, setRuns] = useState<RecurringRun[]>([]);
  const [loadingRuns, setLoadingRuns] = useState(false);

  const fetchPlans = useCallback(async () => {
    try {
      setLoading(true);
      const params: Record<string, any> = {
        limit: ROWS_PER_PAGE,
        offset: (page - 1) * ROWS_PER_PAGE,
      };
      if (statusFilter !== 'all') params.status = statusFilter;
      const res = await apiClient.get('/bookings/recurring-plans', { params });
      const payload = res.data || {};
      setPlans(Array.isArray(payload.plans) ? payload.plans : []);
      setTotal(Number(payload.total || 0));
      setError(null);
    } catch (err: any) {
      setError(err?.response?.data?.message || 'Could not load recurring plans');
    } finally {
      setLoading(false);
    }
  }, [page, statusFilter]);

  useEffect(() => {
    fetchPlans();
  }, [fetchPlans]);

  const fetchRuns = useCallback(async (plan: RecurringPlan) => {
    try {
      setLoadingRuns(true);
      const res = await apiClient.get(`/bookings/recurring-plans/${plan.id}/runs`, { params: { limit: 50 } });
      const payload = res.data || {};
      setRuns(Array.isArray(payload.runs) ? payload.runs : []);
    } catch (err: any) {
      alert(err?.response?.data?.message || 'Could not load run history');
    } finally {
      setLoadingRuns(false);
    }
  }, []);

  const openRuns = async (plan: RecurringPlan) => {
    setRunsPlan(plan);
    setRuns([]);
    await fetchRuns(plan);
  };

  const runTransition = async () => {
    if (!confirm) return;
    const { plan, action } = confirm;
    try {
      setBusyId(plan.id);
      await apiClient.post(`/bookings/recurring-plans/${plan.id}/${action}`);
      await fetchPlans();
    } catch (err: any) {
      alert(err?.response?.data?.message || `Could not ${action} this plan`);
    } finally {
      setBusyId(null);
      setConfirm(null);
    }
  };

  const stats = useMemo(() => {
    const byStatus = plans.reduce<Record<PlanStatus, number>>(
      () => ({ active: 0, paused: 0, completed: 0, cancelled: 0 }) as Record<PlanStatus, number>,
      {} as Record<PlanStatus, number>,
    );
    // Counting from the loaded page only; the server's `total` covers every status.
    plans.forEach((p) => { byStatus[p.status] = (byStatus[p.status] || 0) + 1; });
    return byStatus;
  }, [plans]);

  const totalPages = Math.max(1, Math.ceil(total / ROWS_PER_PAGE));

  return (
    <div className="space-y-6">
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="p-2.5 bg-blue-50 text-blue-600 rounded-xl">
            <Repeat size={20} />
          </div>
          <div>
            <h1 className="text-2xl font-black text-gray-900 tracking-tight">Recurring &amp; Amendments</h1>
            <p className="text-[11px] font-bold text-gray-400 uppercase tracking-widest mt-0.5">
              Oversight of recurring plans, run ledger and schedule controls
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <select
            value={statusFilter}
            onChange={(e) => { setPage(1); setStatusFilter(e.target.value as any); }}
            className="px-3 py-2 text-xs font-bold border border-gray-200 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-blue-500"
          >
            <option value="all">All statuses ({total})</option>
            <option value="active">Active ({stats.active})</option>
            <option value="paused">Paused ({stats.paused})</option>
            <option value="completed">Completed ({stats.completed})</option>
            <option value="cancelled">Cancelled ({stats.cancelled})</option>
          </select>
          <Button variant="outline" size="sm" icon={RefreshCw} onClick={fetchPlans} isLoading={loading}>
            Refresh
          </Button>
        </div>
      </div>

      {error && (
        <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold">
          {error}
        </div>
      )}

      <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="bg-gray-50/70 text-[10px] uppercase tracking-widest text-gray-500">
                <th className="px-4 py-3 font-black">Customer</th>
                <th className="px-4 py-3 font-black">Service</th>
                <th className="px-4 py-3 font-black">Schedule</th>
                <th className="px-4 py-3 font-black">Payment</th>
                <th className="px-4 py-3 font-black">Progress</th>
                <th className="px-4 py-3 font-black">Next run</th>
                <th className="px-4 py-3 font-black">Status</th>
                <th className="px-4 py-3 font-black text-right">Controls</th>
              </tr>
            </thead>
            <tbody>
              {loading && plans.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-10 text-center text-gray-400">
                    <div className="inline-flex items-center gap-2 text-xs font-bold">
                      <div className="animate-spin rounded-full h-4 w-4 border-t-2 border-b-2 border-blue-600" />
                      Loading recurring plans...
                    </div>
                  </td>
                </tr>
              ) : plans.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-12 text-center">
                    <div className="inline-flex flex-col items-center gap-2 text-gray-400">
                      <Inbox size={28} />
                      <p className="text-xs font-bold">No recurring plans match this filter.</p>
                    </div>
                  </td>
                </tr>
              ) : (
                plans.map((plan) => (
                  <tr key={plan.id} className="border-t border-gray-100 hover:bg-gray-50/50">
                    <td className="px-4 py-3">
                      <p className="font-bold text-gray-800">{plan.customer_name || plan.user_id}</p>
                      {plan.customer_phone && (
                        <p className="text-[10px] text-gray-400 font-semibold">{plan.customer_phone}</p>
                      )}
                    </td>
                    <td className="px-4 py-3 text-gray-700 font-semibold">
                      {plan.subservice_name || plan.subservice_id}
                    </td>
                    <td className="px-4 py-3">
                      <p className="text-gray-800 font-semibold">{describeFrequency(plan)}</p>
                      <p className="text-[10px] text-gray-400 font-semibold flex items-center gap-1 mt-0.5">
                        <CalendarDays size={11} />
                        starts {plan.start_date}
                        {plan.end_date ? ` · ends ${plan.end_date}` : ''}
                        {plan.timezone ? ` · ${plan.timezone}` : ''}
                      </p>
                    </td>
                    <td className="px-4 py-3">
                      <p className="text-gray-700 font-bold uppercase tracking-wider">{plan.payment_method}</p>
                      {plan.max_authorized_price != null && (
                        <p className="text-[10px] text-gray-400 font-semibold">cap ₹{plan.max_authorized_price}</p>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <p className="text-gray-800 font-bold tabular-nums">
                        {plan.occurrences_done}
                        {plan.total_occurrences ? ` / ${plan.total_occurrences}` : ''}
                      </p>
                      {plan.last_run_at && (
                        <p className="text-[10px] text-gray-400 font-semibold flex items-center gap-1">
                          <Clock size={10} /> {formatInstant(plan.last_run_at)}
                        </p>
                      )}
                    </td>
                    <td className="px-4 py-3 text-gray-700 font-semibold tabular-nums">
                      {plan.status === 'active' ? formatInstant(plan.next_run_at) : '—'}
                    </td>
                    <td className="px-4 py-3">
                      <span className={`inline-flex px-2 py-0.5 rounded-md border text-[10px] font-black uppercase tracking-widest ${statusTone[plan.status]}`}>
                        {plan.status}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center gap-1">
                        <Button
                          variant="ghost"
                          size="xs"
                          icon={HistoryIcon}
                          onClick={() => openRuns(plan)}
                        >
                          Runs
                        </Button>
                        {plan.status === 'active' && (
                          <Button
                            variant="outline"
                            size="xs"
                            icon={Pause}
                            isLoading={busyId === plan.id}
                            onClick={() => setConfirm({ plan, action: 'pause' })}
                          >
                            Pause
                          </Button>
                        )}
                        {plan.status === 'paused' && (
                          <Button
                            variant="success"
                            size="xs"
                            icon={Play}
                            isLoading={busyId === plan.id}
                            onClick={() => setConfirm({ plan, action: 'resume' })}
                          >
                            Resume
                          </Button>
                        )}
                        {(plan.status === 'active' || plan.status === 'paused') && (
                          <Button
                            variant="danger"
                            size="xs"
                            icon={Ban}
                            isLoading={busyId === plan.id}
                            onClick={() => setConfirm({ plan, action: 'cancel' })}
                          >
                            Cancel
                          </Button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {totalPages > 1 && (
          <div className="flex items-center justify-between px-4 py-3 border-t border-gray-100 bg-gray-50/60">
            <p className="text-[10px] font-bold uppercase tracking-widest text-gray-500">
              Page {page} of {totalPages} · {total} plans
            </p>
            <div className="flex gap-2">
              <Button variant="outline" size="xs" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
                Previous
              </Button>
              <Button
                variant="outline"
                size="xs"
                disabled={page >= totalPages}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              >
                Next
              </Button>
            </div>
          </div>
        )}
      </div>

      <ConfirmationModal
        isOpen={!!confirm}
        onClose={() => setConfirm(null)}
        onConfirm={runTransition}
        variant={confirm?.action === 'cancel' ? 'danger' : 'warning'}
        confirmLabel={
          confirm?.action === 'pause' ? 'Pause plan'
            : confirm?.action === 'resume' ? 'Resume plan'
            : 'Cancel plan'
        }
        title={
          confirm?.action === 'pause' ? 'Pause this recurring plan?'
            : confirm?.action === 'resume' ? 'Resume this recurring plan?'
            : 'Cancel this recurring plan?'
        }
        message={
          confirm?.action === 'cancel'
            ? 'Cancelling only stops future occurrences. Bookings already created remain valid and are never touched.'
            : confirm?.action === 'resume'
            ? 'Resuming recomputes the next future occurrence. If none remains, the server will reject the resume.'
            : 'Pausing halts future occurrences. Existing bookings stay intact and can be resumed later.'
        }
      />

      {runsPlan && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setRunsPlan(null)}>
          <div className="bg-white rounded-2xl max-w-3xl w-full max-h-[80vh] overflow-hidden flex flex-col shadow-2xl" onClick={(e) => e.stopPropagation()}>
            <div className="px-5 py-4 border-b border-gray-100 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-black text-gray-900">Run history</h3>
                <p className="text-[11px] text-gray-500 font-semibold mt-0.5">
                  {runsPlan.customer_name || runsPlan.user_id} · {describeFrequency(runsPlan)}
                </p>
              </div>
              <button type="button" onClick={() => setRunsPlan(null)} className="text-gray-400 hover:text-gray-700 text-xl leading-none">×</button>
            </div>
            <div className="flex-1 overflow-y-auto p-4">
              {loadingRuns ? (
                <p className="text-xs text-gray-400 font-semibold">Loading runs…</p>
              ) : runs.length === 0 ? (
                <p className="text-xs text-gray-400 font-semibold">No runs recorded yet.</p>
              ) : (
                <table className="w-full text-left text-[11px]">
                  <thead>
                    <tr className="text-[10px] uppercase tracking-widest text-gray-500">
                      <th className="pb-2 font-black">Scheduled</th>
                      <th className="pb-2 font-black">Status</th>
                      <th className="pb-2 font-black">Reason / error</th>
                      <th className="pb-2 font-black">Attempts</th>
                      <th className="pb-2 font-black">Booking</th>
                    </tr>
                  </thead>
                  <tbody>
                    {runs.map((run) => (
                      <tr key={run.id} className="border-t border-gray-100">
                        <td className="py-2 text-gray-700 tabular-nums">{formatInstant(run.scheduled_for)}</td>
                        <td className="py-2">
                          <span className={`inline-flex px-2 py-0.5 rounded-md border text-[10px] font-black uppercase tracking-widest ${runStatusTone[run.status]}`}>
                            {run.status}
                          </span>
                        </td>
                        <td className="py-2 text-gray-500">
                          {run.reason && <span className="font-semibold">{run.reason}</span>}
                          {run.last_error && (
                            <span className="block text-[10px] text-rose-500 font-semibold mt-0.5">{run.last_error}</span>
                          )}
                          {!run.reason && !run.last_error && <span className="text-gray-300">—</span>}
                        </td>
                        <td className="py-2 text-gray-500 tabular-nums">{run.attempt_count}</td>
                        <td className="py-2">
                          {run.booking_id ? (
                            <Link
                              href={`/admin/bookings/${run.booking_id}`}
                              className="inline-flex items-center gap-1 text-blue-600 hover:text-blue-700 font-bold"
                              onClick={() => setRunsPlan(null)}
                            >
                              View booking <ArrowUpRight size={12} />
                            </Link>
                          ) : (
                            <span className="text-gray-300">—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
            <div className="px-5 py-3 border-t border-gray-100 bg-gray-50 flex justify-end">
              <Button variant="outline" size="xs" icon={RefreshCw} onClick={() => fetchRuns(runsPlan)} isLoading={loadingRuns}>
                Reload runs
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default RecurringPlans;
