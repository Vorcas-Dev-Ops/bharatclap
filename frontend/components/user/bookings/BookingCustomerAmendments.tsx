"use client";

import React, { useEffect, useMemo, useState } from 'react';
import { Modal, Button as AntButton, InputNumber, Select, Input, Tag, message } from 'antd';
import { PlusCircle, Repeat, Sparkles, Clock3 } from 'lucide-react';
import { apiClient } from '@/config/api';

interface BookingLike {
  _id: string;
  booking_id?: string;
  status: string;
  payment_method?: string;
  payable_amount?: number;
  subservice_id?: any;
  address_id?: any;
  scheduled_at?: string;
  planned_end_time?: string;
  estimated_duration?: number;
  booking_kind?: string;
}

interface PendingAmendment {
  id: string;
  kind: string;
  status: string;
  extra_minutes?: number | null;
  delta_amount?: number | null;
  expires_at?: string | null;
  proposed_snapshot?: any;
}

interface Props {
  booking: BookingLike;
  onChanged?: () => void;
}

const EXTEND_CHOICES = [15, 30, 45, 60, 90, 120];
const EXTENDABLE_STATUSES = ['in_progress', 'waiting_end_otp'];
const RECURRENCE_ELIGIBLE = ['in_progress', 'waiting_end_otp', 'service_completed', 'completed'];

const BookingCustomerAmendments: React.FC<Props> = ({ booking, onChanged }) => {
  const [messageApi, msgHolder] = message.useMessage();

  const [extendOpen, setExtendOpen] = useState(false);
  const [extendMinutes, setExtendMinutes] = useState<number>(30);
  const [extendQuote, setExtendQuote] = useState<PendingAmendment | null>(null);
  const [extendBusy, setExtendBusy] = useState(false);

  const [addWorkOpen, setAddWorkOpen] = useState(false);
  const [addWorkSubservice, setAddWorkSubservice] = useState<string>('');
  const [addWorkQuantity, setAddWorkQuantity] = useState<number>(1);
  const [addWorkQuote, setAddWorkQuote] = useState<PendingAmendment | null>(null);
  const [addWorkBusy, setAddWorkBusy] = useState(false);

  const [recurringOpen, setRecurringOpen] = useState(false);
  const [recurringBusy, setRecurringBusy] = useState(false);
  const [recurringForm, setRecurringForm] = useState({
    frequency: 'weekly' as 'daily' | 'weekly' | 'monthly',
    days_of_week: [1, 2, 3, 4, 5] as number[],
    day_of_month: 1,
    time_of_day: (booking.scheduled_at ? new Date(booking.scheduled_at).toTimeString().slice(0, 5) : '09:00'),
    start_date: new Date().toISOString().slice(0, 10),
    end_date: '' as string,
    total_occurrences: 8,
    // COD is discontinued for new bookings: plans are always online.
    payment_method: 'online' as 'online',
    // Customer price authorization: occurrences priced above this amount park
    // for per-occurrence confirmation instead of auto-booking. The booking's
    // own payable is a natural starting suggestion.
    max_authorized_price: booking.payable_amount != null ? Number(booking.payable_amount) : null as number | null,
  });

  // Refresh the "pending quote" panel for the currently-in-progress booking.
  const refreshPending = async () => {
    try {
      const res = await apiClient.get(`/bookings/${booking._id}/amendments/pending`);
      const list: PendingAmendment[] = Array.isArray(res.data?.amendments) ? res.data.amendments : [];
      const q = list.find((a) => a.kind === 'extend_time' && a.status === 'quoted') || null;
      setExtendQuote(q);
      const wq = list.find((a) => a.kind === 'additional_work' && a.status === 'quoted') || null;
      setAddWorkQuote(wq);
    } catch {
      // 404 (no permission / unknown) is fine: silently no pending quote.
      setExtendQuote(null);
      setAddWorkQuote(null);
    }
  };

  useEffect(() => {
    refreshPending();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [booking._id, booking.status]);

  const canExtend = EXTENDABLE_STATUSES.includes(booking.status);
  const canAddWork = ['in_progress', 'waiting_end_otp', 'completed'].includes(booking.status);
  const canRecurring = RECURRENCE_ELIGIBLE.includes(booking.status) && !booking.booking_kind;

  // ---------- Extend flow ----------
  const openExtend = async () => {
    setExtendOpen(true);
    setExtendQuote(null);
  };

  const requestExtend = async () => {
    try {
      setExtendBusy(true);
      await apiClient.post(`/bookings/${booking._id}/extend/request`, { extra_minutes: extendMinutes });
      messageApi.info('Extension requested — waiting for the provider to quote the extra time.');
      // The customer cannot see a price until the provider quotes it server-side.
      await refreshPending();
    } catch (err: any) {
      messageApi.error(err?.response?.data?.message || 'Could not request the extension');
    } finally {
      setExtendBusy(false);
    }
  };

  const approveExtend = async () => {
    if (!extendQuote) return;
    try {
      setExtendBusy(true);
      await apiClient.post(`/bookings/${booking._id}/extend/approve`, {});
      messageApi.success('Extension applied — your booking now runs longer.');
      setExtendOpen(false);
      setExtendQuote(null);
      if (onChanged) onChanged();
    } catch (err: any) {
      const code = err?.response?.data?.code;
      if (code === 'PROVIDER_SLOT_CONFLICT') {
        messageApi.error('The provider is not free for the extended time. Please pick a smaller window.');
      } else if (code === 'TERMINAL' || err?.response?.status === 409) {
        messageApi.error('The booking changed while you were approving. Refresh and try again.');
      } else {
        messageApi.error(err?.response?.data?.message || 'Could not approve the extension');
      }
      await refreshPending();
    } finally {
      setExtendBusy(false);
    }
  };

  const declineExtend = async () => {
    if (!extendQuote) return;
    try {
      setExtendBusy(true);
      await apiClient.post(`/bookings/${booking._id}/extend/decline`, {});
      messageApi.info('You declined the extension. Your booking is unchanged and no charge was made.');
      setExtendOpen(false);
      setExtendQuote(null);
    } catch (err: any) {
      messageApi.error(err?.response?.data?.message || 'Could not decline');
    } finally {
      setExtendBusy(false);
    }
  };

  // ---------- Additional-work flow ----------
  const openAddWork = () => {
    setAddWorkOpen(true);
    setAddWorkQuote(null);
    const sub = booking.subservice_id?._id || booking.subservice_id?.id || booking.subservice_id || '';
    setAddWorkSubservice(String(sub));
  };

  const requestAddWork = async () => {
    try {
      setAddWorkBusy(true);
      await apiClient.post(`/bookings/${booking._id}/additional-work/request`, {
        subservice_id: addWorkSubservice,
        quantity: addWorkQuantity,
      });
      messageApi.info('Additional work requested — waiting for the provider to quote.');
      await refreshPending();
    } catch (err: any) {
      messageApi.error(err?.response?.data?.message || 'Could not request additional work');
    } finally {
      setAddWorkBusy(false);
    }
  };

  const approveAddWork = async () => {
    if (!addWorkQuote) return;
    try {
      setAddWorkBusy(true);
      await apiClient.post(`/bookings/${booking._id}/additional-work/approve`, {});
      messageApi.success('Additional work approved — a linked child booking has been created.');
      setAddWorkOpen(false);
      setAddWorkQuote(null);
      if (onChanged) onChanged();
    } catch (err: any) {
      messageApi.error(err?.response?.data?.message || 'Could not approve additional work');
      await refreshPending();
    } finally {
      setAddWorkBusy(false);
    }
  };

  const declineAddWork = async () => {
    if (!addWorkQuote) return;
    try {
      setAddWorkBusy(true);
      await apiClient.post(`/bookings/${booking._id}/additional-work/decline`, {});
      messageApi.info('Additional work declined. No child booking was created.');
      setAddWorkOpen(false);
      setAddWorkQuote(null);
    } catch (err: any) {
      messageApi.error(err?.response?.data?.message || 'Could not decline');
    } finally {
      setAddWorkBusy(false);
    }
  };

  // ---------- Recurring flow ----------
  const submitRecurring = async () => {
    try {
      setRecurringBusy(true);
      const subservice = booking.subservice_id?._id || booking.subservice_id?.id || booking.subservice_id;
      const address = booking.address_id?._id || booking.address_id?.id || booking.address_id;
      if (!subservice || !address) {
        messageApi.error('This booking does not carry a service or address yet.');
        return;
      }
      const payload: any = {
        subservice_id: subservice,
        address_id: address,
        frequency: recurringForm.frequency,
        time_of_day: recurringForm.time_of_day,
        timezone: 'Asia/Kolkata',
        start_date: recurringForm.start_date,
        payment_method: recurringForm.payment_method,
      };
      if (recurringForm.frequency === 'weekly') payload.days_of_week = recurringForm.days_of_week;
      if (recurringForm.frequency === 'monthly') payload.day_of_month = recurringForm.day_of_month;
      if (recurringForm.end_date) payload.end_date = recurringForm.end_date;
      if (recurringForm.total_occurrences) payload.total_occurrences = Number(recurringForm.total_occurrences);
      if (recurringForm.max_authorized_price != null && Number(recurringForm.max_authorized_price) > 0) {
        payload.max_authorized_price = Number(recurringForm.max_authorized_price);
      }

      const res = await apiClient.post('/bookings/recurring-plans', payload);
      const next = Array.isArray(res.data?.next_occurrences) ? res.data.next_occurrences : [];
      messageApi.success(`Recurring plan created. Next run: ${next[0] ? new Date(next[0]).toLocaleString('en-IN') : '—'}`);
      setRecurringOpen(false);
    } catch (err: any) {
      messageApi.error(err?.response?.data?.message || err?.response?.data?.error || 'Could not create the recurring plan');
    } finally {
      setRecurringBusy(false);
    }
  };

  // ---------- Render ----------
  const showBar = canExtend || canAddWork || canRecurring;
  if (!showBar) return <>{msgHolder}</>;

  return (
    <>
      {msgHolder}
      <div className="w-full flex flex-wrap gap-1.5">
        {canExtend && (
          <AntButton
            size="small"
            className="flex-1 h-10 rounded-xl font-black text-[10px] uppercase tracking-widest"
            icon={<Clock3 size={13} />}
            onClick={openExtend}
          >
            {extendQuote ? 'Review Extension' : 'Extend Time'}
          </AntButton>
        )}
        {canAddWork && (
          <AntButton
            size="small"
            className="flex-1 h-10 rounded-xl font-black text-[10px] uppercase tracking-widest"
            icon={<Sparkles size={13} />}
            onClick={openAddWork}
          >
            {addWorkQuote ? 'Review Add-on' : 'Additional Work'}
          </AntButton>
        )}
        {canRecurring && (
          <AntButton
            size="small"
            className="flex-1 h-10 rounded-xl font-black text-[10px] uppercase tracking-widest"
            icon={<Repeat size={13} />}
            onClick={() => setRecurringOpen(true)}
          >
            Make Recurring
          </AntButton>
        )}
      </div>

      {/* Extend modal */}
      <Modal
        title={<span className="font-black uppercase tracking-wider text-[13px] flex items-center gap-2"><Clock3 size={14} /> Extend this job</span>}
        open={extendOpen}
        onCancel={() => setExtendOpen(false)}
        footer={
          extendQuote ? (
            <div className="flex gap-2 justify-end">
              <AntButton onClick={declineExtend} disabled={extendBusy}>Decline</AntButton>
              <AntButton type="primary" loading={extendBusy} onClick={approveExtend}>
                Approve · {extendQuote.delta_amount != null ? `+₹${extendQuote.delta_amount}` : 'see quote'}
              </AntButton>
            </div>
          ) : (
            <div className="flex gap-2 justify-end">
              <AntButton onClick={() => setExtendOpen(false)}>Close</AntButton>
              <AntButton type="primary" loading={extendBusy} onClick={requestExtend}>
                <PlusCircle size={13} className="inline mr-1" /> Request Quote
              </AntButton>
            </div>
          )
        }
      >
        {extendQuote ? (
          <div className="space-y-3">
            <p className="text-xs text-gray-600 font-semibold">
              The provider has quoted the extension. Approving amends your existing booking: the duration and payable amount both change on this record.
            </p>
            <div className="p-3 rounded-xl bg-amber-50 border border-amber-100 space-y-1">
              <p className="text-[11px] font-black uppercase tracking-widest text-amber-700">
                +{extendQuote.extra_minutes ?? '—'} minutes
              </p>
              <p className="text-sm font-bold text-gray-800">
                Price impact: ₹{extendQuote.delta_amount ?? '—'}
              </p>
              {extendQuote.expires_at && (
                <p className="text-[10px] text-gray-500">
                  Quote expires {new Date(extendQuote.expires_at).toLocaleString('en-IN')}
                </p>
              )}
            </div>
            <p className="text-[10px] text-gray-500">
              No charge is applied until you approve. Declining keeps your current booking unchanged.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            <p className="text-xs text-gray-600 font-semibold">
              Pick how much extra time you may need. The provider confirms availability and the server computes the exact price before you approve anything.
            </p>
            <div className="flex flex-wrap gap-2">
              {EXTEND_CHOICES.map((m) => (
                <Tag.CheckableTag
                  key={m}
                  checked={extendMinutes === m}
                  onChange={() => setExtendMinutes(m)}
                >
                  +{m} min
                </Tag.CheckableTag>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-bold text-gray-500 uppercase tracking-wider">Custom</span>
              <InputNumber min={15} max={240} step={15} value={extendMinutes} onChange={(v) => setExtendMinutes(Number(v) || 30)} />
              <span className="text-[11px] text-gray-500">minutes</span>
            </div>
          </div>
        )}
      </Modal>

      {/* Additional-work modal */}
      <Modal
        title={<span className="font-black uppercase tracking-wider text-[13px] flex items-center gap-2"><Sparkles size={14} /> Request additional work</span>}
        open={addWorkOpen}
        onCancel={() => setAddWorkOpen(false)}
        footer={
          addWorkQuote ? (
            <div className="flex gap-2 justify-end">
              <AntButton onClick={declineAddWork} disabled={addWorkBusy}>Decline</AntButton>
              <AntButton type="primary" loading={addWorkBusy} onClick={approveAddWork}>
                Approve · {addWorkQuote.proposed_snapshot?.payable_amount != null ? `₹${addWorkQuote.proposed_snapshot.payable_amount}` : 'create child'}
              </AntButton>
            </div>
          ) : (
            <div className="flex gap-2 justify-end">
              <AntButton onClick={() => setAddWorkOpen(false)}>Close</AntButton>
              <AntButton type="primary" loading={addWorkBusy} onClick={requestAddWork}>
                Request Quote
              </AntButton>
            </div>
          )
        }
      >
        {addWorkQuote ? (
          <div className="space-y-3">
            <p className="text-xs text-gray-600 font-semibold">
              The provider has quoted the extra work. Approving creates a <b>new child booking</b> linked to this one — the parent stays unchanged.
            </p>
            <div className="p-3 rounded-xl bg-indigo-50 border border-indigo-100 space-y-1">
              <p className="text-[11px] font-black uppercase tracking-widest text-indigo-700">
                {addWorkQuote.proposed_snapshot?.subservice_name || 'Additional service'}
              </p>
              <p className="text-sm font-bold text-gray-800">
                Quoted price: ₹{addWorkQuote.proposed_snapshot?.payable_amount ?? addWorkQuote.delta_amount ?? '—'}
              </p>
              {addWorkQuote.expires_at && (
                <p className="text-[10px] text-gray-500">
                  Quote expires {new Date(addWorkQuote.expires_at).toLocaleString('en-IN')}
                </p>
              )}
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <p className="text-xs text-gray-600 font-semibold">
              Describe the extra work you want. This never edits the current job — approving creates a separate child booking with its own provider dispatch and OTP.
            </p>
            <div>
              <label className="text-[10px] font-black uppercase tracking-widest text-gray-500 block mb-1">Sub-service</label>
              <Input
                value={addWorkSubservice}
                onChange={(e) => setAddWorkSubservice(e.target.value)}
                placeholder="Sub-service id (from catalog)"
              />
            </div>
            <div>
              <label className="text-[10px] font-black uppercase tracking-widest text-gray-500 block mb-1">Quantity</label>
              <InputNumber min={1} max={20} value={addWorkQuantity} onChange={(v) => setAddWorkQuantity(Number(v) || 1)} />
            </div>
          </div>
        )}
      </Modal>

      {/* Recurring modal */}
      <Modal
        title={<span className="font-black uppercase tracking-wider text-[13px] flex items-center gap-2"><Repeat size={14} /> Make this recurring</span>}
        open={recurringOpen}
        onCancel={() => setRecurringOpen(false)}
        footer={
          <div className="flex gap-2 justify-end">
            <AntButton onClick={() => setRecurringOpen(false)}>Cancel</AntButton>
            <AntButton type="primary" loading={recurringBusy} onClick={submitRecurring}>Create Plan</AntButton>
          </div>
        }
      >
        <div className="space-y-3">
          <p className="text-xs text-gray-600 font-semibold">
            Each occurrence creates a fresh booking on the schedule below. Pausing or cancelling the plan never touches bookings already created.
          </p>
          <div>
            <label className="text-[10px] font-black uppercase tracking-widest text-gray-500 block mb-1">Frequency</label>
            <Select
              value={recurringForm.frequency}
              onChange={(v) => setRecurringForm((f) => ({ ...f, frequency: v }))}
              options={[
                { value: 'daily', label: 'Daily' },
                { value: 'weekly', label: 'Weekly' },
                { value: 'monthly', label: 'Monthly' },
              ]}
            />
          </div>
          {recurringForm.frequency === 'weekly' && (
            <div>
              <label className="text-[10px] font-black uppercase tracking-widest text-gray-500 block mb-1">Days</label>
              <Select
                mode="multiple"
                value={recurringForm.days_of_week}
                onChange={(v) => setRecurringForm((f) => ({ ...f, days_of_week: v.map(Number) }))}
                options={[
                  { value: 0, label: 'Sun' }, { value: 1, label: 'Mon' }, { value: 2, label: 'Tue' },
                  { value: 3, label: 'Wed' }, { value: 4, label: 'Thu' }, { value: 5, label: 'Fri' }, { value: 6, label: 'Sat' },
                ]}
              />
            </div>
          )}
          {recurringForm.frequency === 'monthly' && (
            <div>
              <label className="text-[10px] font-black uppercase tracking-widest text-gray-500 block mb-1">Day of month (1–31; months without that day are skipped)</label>
              <InputNumber min={1} max={31} value={recurringForm.day_of_month} onChange={(v) => setRecurringForm((f) => ({ ...f, day_of_month: Number(v) || 1 }))} />
            </div>
          )}
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-[10px] font-black uppercase tracking-widest text-gray-500 block mb-1">Time (24h)</label>
              <Input value={recurringForm.time_of_day} onChange={(e) => setRecurringForm((f) => ({ ...f, time_of_day: e.target.value }))} placeholder="HH:MM" />
            </div>
            <div>
              <label className="text-[10px] font-black uppercase tracking-widest text-gray-500 block mb-1">Start date</label>
              <Input type="date" value={recurringForm.start_date} onChange={(e) => setRecurringForm((f) => ({ ...f, start_date: e.target.value }))} />
            </div>
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-[10px] font-black uppercase tracking-widest text-gray-500 block mb-1">End date (optional)</label>
              <Input type="date" value={recurringForm.end_date} onChange={(e) => setRecurringForm((f) => ({ ...f, end_date: e.target.value }))} />
            </div>
            <div>
              <label className="text-[10px] font-black uppercase tracking-widest text-gray-500 block mb-1">Total occurrences (optional)</label>
              <InputNumber min={1} max={365} value={recurringForm.total_occurrences} onChange={(v) => setRecurringForm((f) => ({ ...f, total_occurrences: Number(v) || 0 }))} />
            </div>
          </div>
          <div>
            <label className="text-[10px] font-black uppercase tracking-widest text-gray-500 block mb-1">Payment</label>
            <Select
              value={recurringForm.payment_method}
              onChange={(v) => setRecurringForm((f) => ({ ...f, payment_method: v }))}
              options={[
                { value: 'online', label: 'Online (pay per occurrence, we will send a link)' },
              ]}
            />
          </div>
          <div>
            <label className="text-[10px] font-black uppercase tracking-widest text-gray-500 block mb-1">Max price per visit (₹, optional)</label>
            <InputNumber
              min={0}
              style={{ width: '100%' }}
              value={recurringForm.max_authorized_price}
              onChange={(v) => setRecurringForm((f) => ({ ...f, max_authorized_price: v == null ? null : Number(v) }))}
              placeholder="e.g. 1500"
            />
            <p className="text-[10px] text-gray-500 mt-1">
              If a future visit ever costs more than this, it will wait for your confirmation instead of being booked automatically.
            </p>
          </div>
        </div>
      </Modal>
    </>
  );
};

export default BookingCustomerAmendments;
