"use client";

import React, { useCallback, useEffect, useState } from 'react';
import { Modal, Button as AntButton, Tag, message, Popconfirm, Spin } from 'antd';
import { Repeat, Pause, Play, XOctagon, History, BadgeCheck, BadgeX } from 'lucide-react';
import { apiClient } from '@/config/api';
import { DATE_DAY_MONTH } from '@/lib/format';
import { WEEKDAY_LABELS_SUN_FIRST, type RecurringPlanAction } from '@/lib/labels';

/**
 * Customer-facing recurring plan management: view, pause, resume, cancel,
 * run history, and the per-occurrence AWAITING_PRICE_APPROVAL confirm /
 * decline flow. Approving a held occurrence authorises ONLY that occurrence
 * (server-side, migration 063) — it never raises the plan's price cap.
 */

interface PlanRun {
  id: string;
  scheduled_for: string;
  status: string;
  reason?: string | null;
  booking_id?: string | null;
  attempt_count?: number;
  computed_price?: number | null;
  price_approved_for_occurrence?: boolean;
  price_confirmed_at?: string | null;
}

interface Plan {
  id: string;
  frequency: string;
  days_of_week?: number[] | null;
  day_of_month?: number | null;
  time_of_day?: string;
  start_date?: string;
  end_date?: string | null;
  total_occurrences?: number | null;
  occurrences_done?: number;
  occurrences_scheduled?: number;
  payment_method: string;
  max_authorized_price?: number | null;
  status: string;
  next_run_at?: string | null;
  subservice_name?: string | null;
}

const DAY_LABELS: string[] = [...WEEKDAY_LABELS_SUN_FIRST];

const RUN_STATUS_COLOR: Record<string, string> = {
  CREATED: 'green',
  SKIPPED: 'default',
  FAILED: 'red',
  PENDING: 'blue',
  PROCESSING: 'gold',
  AWAITING_PRICE_APPROVAL: 'orange',
};

const describeSchedule = (p: Plan): string => {
  if (p.frequency === 'weekly') {
    const days = (p.days_of_week || []).map((d) => DAY_LABELS[d] ?? d).join(', ');
    return `Weekly · ${days} · ${p.time_of_day || ''}`;
  }
  if (p.frequency === 'monthly') return `Monthly · day ${p.day_of_month} · ${p.time_of_day || ''}`;
  return `Daily · ${p.time_of_day || ''}`;
};

const UserRecurringPlans: React.FC = () => {
  const [messageApi, msgHolder] = message.useMessage();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [plans, setPlans] = useState<Plan[]>([]);
  const [busyPlan, setBusyPlan] = useState<string | null>(null);
  const [runsByPlan, setRunsByPlan] = useState<Record<string, PlanRun[]>>({});
  const [runsOpen, setRunsOpen] = useState<Record<string, boolean>>({});
  const [busyRun, setBusyRun] = useState<string | null>(null);

  const fetchPlans = useCallback(async () => {
    try {
      setLoading(true);
      const res = await apiClient.get('/bookings/recurring-plans/my');
      setPlans(Array.isArray(res.data?.plans) ? res.data.plans : []);
    } catch (err: any) {
      messageApi.error(err?.response?.data?.error || 'Could not load your recurring plans');
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (open) fetchPlans();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const toggleRuns = async (planId: string) => {
    const next = !runsOpen[planId];
    setRunsOpen((m) => ({ ...m, [planId]: next }));
    if (!next || runsByPlan[planId]) return;
    try {
      const res = await apiClient.get(`/bookings/recurring-plans/${planId}/runs`);
      setRunsByPlan((m) => ({ ...m, [planId]: Array.isArray(res.data?.runs) ? res.data.runs : [] }));
    } catch {
      setRunsByPlan((m) => ({ ...m, [planId]: [] }));
    }
  };

  const transition = async (planId: string, verb: RecurringPlanAction) => {
    try {
      setBusyPlan(planId);
      await apiClient.post(`/bookings/recurring-plans/${planId}/${verb}`, {});
      messageApi.success(`Plan ${verb === 'resume' ? 'resumed' : verb + 'd'}.`);
      await fetchPlans();
      setRunsByPlan((m) => { const c = { ...m }; delete c[planId]; return c; });
    } catch (err: any) {
      messageApi.error(err?.response?.data?.error || `Could not ${verb} the plan`);
    } finally {
      setBusyPlan(null);
    }
  };

  const decidePrice = async (planId: string, runId: string, verb: 'confirm-price' | 'decline-price') => {
    try {
      setBusyRun(runId);
      await apiClient.post(`/bookings/recurring-plans/${planId}/runs/${runId}/${verb}`, {});
      messageApi.success(
        verb === 'confirm-price'
          ? 'Price confirmed for this visit only. It will be booked shortly.'
          : 'You declined this occurrence. No booking was made and no charge applies.'
      );
      // Refresh the run list (and plan counters) after the decision.
      setRunsByPlan((m) => { const c = { ...m }; delete c[planId]; return c; });
      setRunsOpen((m) => ({ ...m, [planId]: true }));
      await fetchPlans();
      const res = await apiClient.get(`/bookings/recurring-plans/${planId}/runs`);
      setRunsByPlan((m) => ({ ...m, [planId]: Array.isArray(res.data?.runs) ? res.data.runs : [] }));
    } catch (err: any) {
      messageApi.error(err?.response?.data?.error || 'Could not record your decision');
    } finally {
      setBusyRun(null);
    }
  };

  const openPlan = plans.filter((p) => ['active', 'paused'].includes(p.status));
  const closedPlan = plans.filter((p) => !['active', 'paused'].includes(p.status));

  return (
    <>
      {msgHolder}
      <div className="flex justify-end mb-3">
        <AntButton
          size="small"
          className="h-10 rounded-xl font-black text-[10px] uppercase tracking-widest"
          icon={<Repeat size={13} />}
          onClick={() => setOpen(true)}
        >
          Recurring Plans
        </AntButton>
      </div>

      <Modal
        title={<span className="font-black uppercase tracking-wider text-[13px] flex items-center gap-2"><Repeat size={14} /> Your recurring plans</span>}
        open={open}
        onCancel={() => setOpen(false)}
        footer={<AntButton onClick={() => setOpen(false)}>Close</AntButton>}
        width={640}
      >
        <Spin spinning={loading}>
          {plans.length === 0 && !loading && (
            <p className="text-xs text-gray-500 font-semibold py-6 text-center">
              No recurring plans yet. Use “Make Recurring” on a completed or running booking.
            </p>
          )}
          <div className="space-y-3">
            {[...openPlan, ...closedPlan].map((p) => {
              const runs = runsByPlan[p.id];
              const held = (runs || []).filter((r) => r.status === 'AWAITING_PRICE_APPROVAL');
              return (
                <div key={p.id} className="rounded-xl border border-slate-200 p-3 space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="text-[13px] font-bold text-gray-800">{p.subservice_name || 'Recurring service'}</p>
                      <p className="text-[11px] text-gray-500 font-semibold">{describeSchedule(p)}</p>
                      <p className="text-[10px] text-gray-400">
                        {p.occurrences_done ?? 0} of {p.occurrences_scheduled ?? 0}{p.total_occurrences ? ` / ${p.total_occurrences}` : ''} visits booked
                        {p.next_run_at ? ` · next ${new Date(p.next_run_at).toLocaleDateString('en-IN')}` : ''}
                        {p.max_authorized_price != null ? ` · cap ₹${p.max_authorized_price}` : ''}
                      </p>
                    </div>
                    <Tag color={p.status === 'active' ? 'green' : p.status === 'paused' ? 'gold' : 'default'} className="m-0">
                      {p.status}
                    </Tag>
                  </div>

                  {held.length > 0 && (
                    <p className="text-[11px] font-bold text-orange-600">
                      {held.length} visit{held.length > 1 ? 's' : ''} waiting for your price confirmation.
                    </p>
                  )}

                  <div className="flex flex-wrap gap-1.5">
                    {p.status === 'active' && (
                      <Popconfirm title="Pause this plan? Bookings already created are unaffected." onConfirm={() => transition(p.id, 'pause')} okText="Pause">
                        <AntButton size="small" loading={busyPlan === p.id} icon={<Pause size={12} />}>Pause</AntButton>
                      </Popconfirm>
                    )}
                    {p.status === 'paused' && (
                      <AntButton size="small" type="primary" loading={busyPlan === p.id} icon={<Play size={12} />} onClick={() => transition(p.id, 'resume')}>
                        Resume
                      </AntButton>
                    )}
                    {['active', 'paused'].includes(p.status) && (
                      <Popconfirm
                        title="Cancel this plan? Future visits stop; created bookings stay as they are."
                        onConfirm={() => transition(p.id, 'cancel')}
                        okText="Cancel plan"
                        okButtonProps={{ danger: true }}
                      >
                        <AntButton size="small" danger loading={busyPlan === p.id} icon={<XOctagon size={12} />}>Cancel plan</AntButton>
                      </Popconfirm>
                    )}
                    <AntButton size="small" loading={busyPlan === p.id} icon={<History size={12} />} onClick={() => toggleRuns(p.id)}>
                      {runsOpen[p.id] ? 'Hide visits' : 'Visits'}
                    </AntButton>
                  </div>

                  {runsOpen[p.id] && (
                    <div className="border-t border-slate-100 pt-2 space-y-1.5">
                      {!runs && <Spin size="small" />}
                      {runs && runs.length === 0 && <p className="text-[11px] text-gray-400">No occurrences scheduled yet.</p>}
                      {(runs || []).map((r) => (
                        <div key={r.id} className="flex items-center justify-between gap-2 text-[11px]">
                          <span className="font-semibold text-gray-600">
                            {new Date(r.scheduled_for).toLocaleDateString('en-IN', DATE_DAY_MONTH)}
                            {' '}
                            <Tag color={RUN_STATUS_COLOR[r.status] || 'default'} className="m-0 ml-1">{r.status}</Tag>
                            {r.reason && <span className="text-gray-400 ml-1">({r.reason.replace(/_/g, ' ')})</span>}
                          </span>
                          {r.status === 'AWAITING_PRICE_APPROVAL' ? (
                            <span className="flex items-center gap-1.5">
                              <span className="font-black text-orange-600">₹{r.computed_price ?? '—'}</span>
                              <AntButton
                                size="small"
                                type="primary"
                                loading={busyRun === r.id}
                                icon={<BadgeCheck size={12} />}
                                onClick={() => decidePrice(p.id, r.id, 'confirm-price')}
                              >
                                Confirm
                              </AntButton>
                              <AntButton
                                size="small"
                                danger
                                loading={busyRun === r.id}
                                icon={<BadgeX size={12} />}
                                onClick={() => decidePrice(p.id, r.id, 'decline-price')}
                              >
                                Decline
                              </AntButton>
                            </span>
                          ) : (
                            r.price_approved_for_occurrence && <span className="text-gray-400">price confirmed for this visit</span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </Spin>
      </Modal>
    </>
  );
};

export default UserRecurringPlans;
