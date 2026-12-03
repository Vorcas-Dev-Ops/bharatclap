"use client";

import React, { useState, useEffect } from 'react';
import Modal from '../common/Modal';
import Button from '../common/Button';
import StatusBadge from './StatusBadge';
import AssignPartnerPanel from './AssignPartnerPanel';
import { User, Briefcase, Calendar, DollarSign, Hash, ShieldAlert, RefreshCw, FileText, Save, Lock, Unlock, Clock3, GitBranch, ArrowUpRight, ScrollText, AlertTriangle } from 'lucide-react';
import Link from 'next/link';
import { API_URL } from '@/config/api';
import { authFetch } from '@/utils/authFetch';

interface BookingDetailsProps {
  booking: any | null;
  onClose: () => void;
  onRefresh?: () => void;
}

const BookingDetails: React.FC<BookingDetailsProps> = ({ booking, onClose, onRefresh }) => {
  const [loadingAction, setLoadingAction] = useState<string | null>(null);
  const [activities, setActivities] = useState<any[]>([]);
  const [loadingActivities, setLoadingActivities] = useState(false);
  const [dispatchHistory, setDispatchHistory] = useState<any[]>([]);
  const [loadingDispatch, setLoadingDispatch] = useState(false);
  const [orderDescription, setOrderDescription] = useState('');
  const [savingDescription, setSavingDescription] = useState(false);
  const [holdNow, setHoldNow] = useState(() => Date.now());
  // Amendment lineage (parent/child + immutable event history from 060/061).
  // Fetched best-effort so a legacy booking without the new columns still renders.
  const [amendments, setAmendments] = useState<any[]>([]);
  const [loadingAmendments, setLoadingAmendments] = useState(false);

  useEffect(() => {
    if (booking?._id) {
      fetchActivities();
      fetchDispatchHistory();
      fetchAmendments();
      setOrderDescription(booking.order_description || '');
    }
  }, [booking]);

  useEffect(() => {
    if (booking?.slot_hold?.status !== 'HELD') return;
    const tick = setInterval(() => setHoldNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [booking]);

  const fetchActivities = async () => {
    try {
      setLoadingActivities(true);
      const res = await authFetch(`${API_URL}/bookings/${booking._id}/activity`);
      if (res && res.ok) {
        const data = await res.json();
        setActivities(data || []);
      }
    } catch (e: any) {
      console.warn('[BookingDetails] Notice fetching activity logs:', e?.message || e);
    } finally {
      setLoadingActivities(false);
    }
  };

  const fetchDispatchHistory = async () => {
    try {
      setLoadingDispatch(true);
      const res = await authFetch(`${API_URL}/providers/dispatch-history/${booking._id}`);
      if (res && res.ok) {
        const data = await res.json();
        setDispatchHistory(data || []);
      }
    } catch (e: any) {
      console.warn('[BookingDetails] Notice fetching dispatch history:', e?.message || e);
    } finally {
      setLoadingDispatch(false);
    }
  };

  const fetchAmendments = async () => {
    try {
      setLoadingAmendments(true);
      const res = await authFetch(`${API_URL}/bookings/${booking._id}/amendments`);
      if (res && res.ok) {
        const data = await res.json();
        setAmendments(Array.isArray(data?.amendments) ? data.amendments : []);
      } else {
        setAmendments([]);
      }
    } catch (e: any) {
      console.warn('[BookingDetails] Notice fetching amendment history:', e?.message || e);
      setAmendments([]);
    } finally {
      setLoadingAmendments(false);
    }
  };

  if (!booking) return null;

  const getOtpDisplay = (type: 'start' | 'end') => {
    const isUnfulfilled = ['pending', 'provider_searching', 'unassigned_timeout', 'no_availability', 'payment_failed', 'HIGH_DEMAND_TIMEOUT', 'cancelled', 'rejected', 'expired'].includes(booking.status);
    if (isUnfulfilled) {
      return { text: 'N/A (Job Not Started)', color: 'text-gray-400' };
    }
    if (booking.status === 'completed') {
      return { text: '✓ Verified', color: 'text-emerald-600' };
    }
    if (type === 'start') {
      if (booking.startOtpVerified || ['in_progress', 'waiting_end_otp', 'service_completed'].includes(booking.status)) {
        return { text: '✓ Verified', color: 'text-emerald-600' };
      }
      return booking.startOtpGeneratedAt
        ? { text: 'Generated (Pending)', color: 'text-amber-600' }
        : { text: 'Not Generated', color: 'text-gray-400' };
    } else {
      if (booking.endOtpVerified || booking.status === 'completed') {
        return { text: '✓ Verified', color: 'text-emerald-600' };
      }
      return booking.endOtpGeneratedAt
        ? { text: 'Generated (Pending)', color: 'text-amber-600' }
        : { text: 'Not Started', color: 'text-gray-400' };
    }
  };

  const startOtpDisp = getOtpDisplay('start');
  const endOtpDisp = getOtpDisplay('end');

  const slotHold = booking.slot_hold || null;
  const holdRemainingMs = slotHold?.status === 'HELD' ? new Date(slotHold.expires_at).getTime() - holdNow : 0;
  const holdUrgent = holdRemainingMs > 0 && holdRemainingMs <= 5 * 60 * 1000;
  const holdCountdown = holdRemainingMs > 0
    ? `${Math.floor(holdRemainingMs / 60000)}m ${String(Math.floor((holdRemainingMs % 60000) / 1000)).padStart(2, '0')}s left`
    : 'Window closed';

  const handleSlotHoldAction = async (action: 'release' | 'finalize') => {
    if (!slotHold) return;
    setLoadingAction(`hold-${action}`);
    try {
      const res = await authFetch(`${API_URL}/bookings/admin/slot-holds/${slotHold.id}/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: action === 'release' ? 'Released from booking details' : undefined }),
      });
      if (res && res.ok) {
        if (onRefresh) onRefresh();
        onClose();
      } else {
        const errData = await res.json().catch(() => ({}));
        alert(errData.message || `Could not ${action === 'release' ? 'release' : 'book'} this slot`);
      }
    } catch (err: any) {
      alert((err.message || 'Network error'));
    } finally {
      setLoadingAction(null);
    }
  };

  const effectivePayStatus = (booking.payment_status?.toLowerCase() === 'paid' || (booking.payment_status?.toLowerCase() === 'completed' && booking.status === 'completed')) ? 'PAID' : (booking.payment_status?.toLowerCase() === 'failed' ? 'FAILED' : 'PENDING');
  const payStatusColor = effectivePayStatus === 'PAID' ? 'text-emerald-600' : (effectivePayStatus === 'FAILED' ? 'text-rose-600' : 'text-amber-600');

  const handleRedispatch = async () => {
    if (!booking) return;
    setLoadingAction('redispatch');
    try {
      const res = await authFetch(`${API_URL}/bookings/debug-redispatch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ booking_id: booking.booking_id }),
      });
      if (res && res.ok) {
        const data = await res.json();
        alert('Re-dispatch triggered: ' + JSON.stringify(data.dispatch_results || data));
        if (onRefresh) onRefresh();
        onClose();
      } else {
        const errData = await res.json().catch(() => ({}));
        alert('Failed to re-dispatch: ' + (errData.message || 'Server error'));
      }
    } catch (err: any) {
      console.warn('[BookingDetails] Redispatch notice:', err?.message || err);
      alert('Failed to re-dispatch: ' + (err.message || 'Network error'));
    } finally {
      setLoadingAction(null);
    }
  };

  const handleForceCancel = async () => {
    if (!booking) return;
    setLoadingAction('cancel');
    try {
      const res = await authFetch(`${API_URL}/bookings/${booking._id}/status`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'cancelled' }),
      });
      if (res && res.ok) {
        alert('Booking cancelled successfully');
        if (onRefresh) onRefresh();
        onClose();
      } else {
        const errData = await res.json().catch(() => ({}));
        alert('Failed to cancel: ' + (errData.message || 'Server error'));
      }
    } catch (err: any) {
      console.warn('[BookingDetails] Cancel notice:', err?.message || err);
      alert('Failed to cancel: ' + (err.message || 'Network error'));
    } finally {
      setLoadingAction(null);
    }
  };

  const handleForceTransition = async (targetStatus: string) => {
    if (!booking) return;
    setLoadingAction(targetStatus);
    try {
      const res = await authFetch(`${API_URL}/bookings/${booking._id}/status`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: targetStatus }),
      });
      if (res && res.ok) {
        alert(`Booking transitioned to ${targetStatus} successfully`);
        if (onRefresh) onRefresh();
        onClose();
      } else {
        const errData = await res.json().catch(() => ({}));
        alert(`Failed to transition to ${targetStatus}: ` + (errData.message || 'Server error'));
      }
    } catch (err: any) {
      console.warn('[BookingDetails] Transition notice:', err?.message || err);
      alert(`Failed to transition to ${targetStatus}: ` + (err.message || 'Network error'));
    } finally {
      setLoadingAction(null);
    }
  };

  const handleSaveOrderDescription = async () => {
    if (!booking) return;
    setSavingDescription(true);
    try {
      const res = await authFetch(`${API_URL}/bookings/${booking._id}/order-description`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ description: orderDescription.trim() }),
      });
      if (res && res.ok) {
        alert(orderDescription.trim() ? 'Order description saved' : 'Order description cleared');
        if (onRefresh) onRefresh();
      } else {
        const errData = await res.json().catch(() => ({}));
        alert('Failed to save order description: ' + (errData.message || 'Server error'));
      }
    } catch (err: any) {
      alert('Failed to save order description: ' + (err.message || 'Network error'));
    } finally {
      setSavingDescription(false);
    }
  };

  const fields = [
    { icon: Hash,       label: 'Booking ID', value: booking.booking_id || (booking._id ? String(booking._id).slice(-6).toUpperCase() : '') },
    { icon: Clock3,     label: 'Lifecycle',  value: booking.lifecycle_label || String(booking.lifecycle_state || booking.status || '').replace(/_/g, ' ') },
    { icon: User,       label: 'Customer',   value: booking.user_id?.name || 'Unknown' },
    { icon: Briefcase,  label: 'Provider',   value: booking.provider_id?.user_id?.name 
        ? `${booking.provider_id.user_id.name} (${booking.provider_id.availability_status || 'offline'})` 
        : 'Unassigned' },
    { icon: Briefcase,  label: 'Service',    value: booking.subservice_id?.service_id?.service_name || booking.subservice_id?.name || 'N/A' },
    { icon: Calendar,   label: 'Date',       value: `${booking.scheduled_at ? new Date(booking.scheduled_at).toLocaleDateString() : 'N/A'} ${booking.booking_time || ''}` },
    { icon: DollarSign, label: 'Amount',     value: `₹${booking.payable_amount || booking.service_price || 0}` },
  ];

  const showCommission = booking.status === 'completed' || booking.commission_percentage != null;

  return (
    <Modal
      isOpen={!!booking}
      onClose={onClose}
      title="Booking Details & Operations"
      size="md"
      footer={<Button variant="outline" size="sm" onClick={onClose}>Close</Button>}
    >
      <div className="grid grid-cols-1 gap-6">
        {/* Order description — authored here by the admin, rendered in the mobile app */}
        <div className="space-y-3">
          <h3 className="text-xs font-black text-gray-400 uppercase tracking-widest ml-1">Order Description</h3>
          <div className="p-4 bg-blue-50/40 rounded-2xl border border-blue-100/60 space-y-3">
            <div className="flex items-center gap-2">
              <FileText size={14} className="text-blue-500 flex-shrink-0" />
              <p className="text-[10px] text-gray-500 font-medium">
                Customers see this text on the booking details screen of the mobile app. Leave it empty to hide it.
              </p>
            </div>
            <textarea
              value={orderDescription}
              onChange={(e) => setOrderDescription(e.target.value)}
              rows={3}
              maxLength={1000}
              placeholder="e.g. Split AC deep clean — 2 indoor units + outdoor jet wash. Please keep a ladder accessible."
              className="w-full px-3 py-2 text-xs rounded-lg border border-gray-200 focus:outline-none focus:ring-2 focus:ring-blue-500 resize-none"
            />
            <div className="flex items-center justify-between gap-3">
              <span className="text-[10px] text-gray-400 font-medium">{orderDescription.trim().length}/1000</span>
              <Button
                variant="primary"
                size="xs"
                icon={Save}
                isLoading={savingDescription}
                disabled={savingDescription || orderDescription.trim() === (booking.order_description || '').trim()}
                onClick={handleSaveOrderDescription}
              >
                Save Description
              </Button>
            </div>
          </div>
        </div>

        <div className="space-y-4">
          <div className="flex items-center justify-between p-4 bg-gray-50 rounded-2xl border border-gray-100">
            <div>
              <p className="text-xs text-gray-500 font-medium mb-1">Status</p>
              <StatusBadge status={booking.status} />
            </div>
            <div className="text-right">
              <p className="text-xs text-gray-500 font-medium mb-1">Total Payable</p>
              <span className="text-xl font-bold text-gray-900">₹{booking.payable_amount || booking.service_price || 0}</span>
            </div>
          </div>

          <div className="space-y-3">
            <h3 className="text-xs font-black text-gray-400 uppercase tracking-widest ml-1">General Info</h3>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {fields.map(({ icon: Icon, label, value }) => (
                <div key={label} className="flex items-center gap-4 p-3 bg-gray-50 rounded-xl border border-gray-100/50">
                  <div className="p-2 bg-white rounded-lg border border-gray-100 shadow-sm flex-shrink-0">
                    <Icon size={15} className="text-blue-500" />
                  </div>
                  <div className="min-w-0">
                    <p className="text-[10px] text-gray-400 font-medium leading-none mb-1">{label}</p>
                    <p className="text-xs text-gray-800 font-bold truncate">{value}</p>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>

        {slotHold && (
          <div className="space-y-3">
            <h3 className="text-xs font-black text-gray-400 uppercase tracking-widest ml-1">Slot Reservation</h3>
            <div
              className={`p-4 rounded-2xl border space-y-3 ${
                slotHold.status === 'BOOKED'
                  ? 'bg-emerald-50/40 border-emerald-100'
                  : slotHold.status === 'HELD'
                  ? 'bg-amber-50/50 border-amber-100'
                  : 'bg-gray-50 border-gray-100'
              }`}
            >
              <div className="flex items-center justify-between gap-3 flex-wrap">
                <div className="flex items-center gap-2">
                  {slotHold.status === 'BOOKED' ? (
                    <Lock size={14} className="text-emerald-600" />
                  ) : (
                    <Unlock size={14} className="text-amber-600" />
                  )}
                  <span className="text-[10px] font-black uppercase tracking-widest text-gray-800">
                    {slotHold.status === 'BOOKED' ? 'Slot booked' : slotHold.status === 'HELD' ? 'Slot held' : slotHold.status}
                  </span>
                  <span className="inline-flex items-center gap-1 text-[10px] font-bold text-gray-600 tabular-nums">
                    <Clock3 size={12} className="text-gray-400" />
                    {slotHold.slot} ·{' '}
                    {new Date(`${slotHold.slot_date}T00:00:00`).toLocaleDateString('en-IN', {
                      day: '2-digit',
                      month: 'short',
                      year: 'numeric',
                    })}
                  </span>
                </div>
                {slotHold.status === 'HELD' && (
                  <span className={`text-[10px] font-black uppercase tracking-widest tabular-nums ${holdUrgent ? 'text-rose-600' : 'text-amber-600'}`}>
                    {holdCountdown}
                  </span>
                )}
                {booking.lifecycle_state === 'PAYMENT_PENDING' && (
                  <span className="text-[10px] font-black uppercase tracking-widest text-blue-600">
                    Payment in progress
                  </span>
                )}
              </div>

              <p className="text-[10px] text-gray-500 font-medium">
                {slotHold.status === 'BOOKED'
                  ? 'This partner slot is locked for the booking and can no longer be offered to another customer.'
                  : slotHold.status === 'HELD'
                  ? 'The slot stays reserved only until the countdown ends. When it runs out the booking moves to Payment failed if a payment was attempted, or to Expired if the customer never started paying, and the partner is told the slot is free again.'
                  : 'The reservation is no longer active, so the slot is open to other customers.'}
              </p>

              {slotHold.status === 'HELD' && (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="primary"
                    size="xs"
                    icon={Lock}
                    isLoading={loadingAction === 'hold-finalize'}
                    onClick={() => handleSlotHoldAction('finalize')}
                  >
                    Book slot now
                  </Button>
                  <Button
                    variant="outline"
                    size="xs"
                    icon={Unlock}
                    isLoading={loadingAction === 'hold-release'}
                    onClick={() => handleSlotHoldAction('release')}
                  >
                    Release slot
                  </Button>
                </div>
              )}
            </div>
          </div>
        )}

        <div className="space-y-6">
          {/* OTP Status Checkpoints */}
          <div className="space-y-3">
            <h3 className="text-xs font-black text-gray-400 uppercase tracking-widest ml-1">OTP Checkpoints</h3>
            <div className="p-4 bg-gray-50 rounded-2xl border border-gray-100 grid grid-cols-2 gap-4 text-xs font-bold">
              <div>
                <span className="text-gray-400 block mb-1 text-[10px] uppercase">Start OTP Status</span>
                <span className={startOtpDisp.color}>
                  {startOtpDisp.text}
                </span>
                {booking.startOtpAttempts > 0 && !booking.startOtpVerified && booking.status !== 'completed' && (
                  <span className="text-[9px] text-gray-400 block mt-0.5 font-medium">Attempts: {booking.startOtpAttempts}/5</span>
                )}
              </div>
              <div>
                <span className="text-gray-400 block mb-1 text-[10px] uppercase">End OTP Status</span>
                <span className={endOtpDisp.color}>
                  {endOtpDisp.text}
                </span>
                {booking.endOtpAttempts > 0 && !booking.endOtpVerified && booking.status !== 'completed' && (
                  <span className="text-[9px] text-gray-400 block mt-0.5 font-medium">Attempts: {booking.endOtpAttempts}/5</span>
                )}
              </div>
            </div>
          </div>

          {/* Payment & Payouts */}
          <div className="space-y-3">
            <h3 className="text-xs font-black text-gray-400 uppercase tracking-widest ml-1">Payment & Commission</h3>
            <div className="p-4 bg-gray-50 rounded-2xl border border-gray-100 space-y-3 text-xs">
              <div className="flex justify-between">
                <span className="text-gray-500">Payment Status</span>
                <span className={`font-black uppercase tracking-wider ${payStatusColor}`}>{effectivePayStatus}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-gray-500">Payment Method</span>
                <span className="font-bold uppercase tracking-wider text-gray-700">{booking.payment_method || 'Online'}</span>
              </div>
              {showCommission && (
                <>
                  <div className="border-t border-gray-200/50 pt-2 flex justify-between">
                    <span className="text-gray-500">Commission Rate</span>
                    <span className="font-bold text-gray-700">{booking.commission_percentage ?? 15}%</span>
                  </div>
                  <div className="flex justify-between">
                    <span className="text-gray-500">Commission Cut</span>
                    <span className="font-bold text-red-600">₹{booking.commission_amount ?? 0}</span>
                  </div>
                  <div className="flex justify-between text-sm font-bold pt-1 border-t border-gray-200">
                    <span className="text-gray-800">Partner Payout</span>
                    <span className="text-green-600">₹{booking.provider_payout ?? 0}</span>
                  </div>
                </>
              )}
            </div>
          </div>

          {/* Lineage: parent/child booking relationships and any pending extend banner. */}
          {(() => {
            const parentRef = booking.parent_booking_id || booking.parentBookingId || booking.parent?.id || booking.parent?._id || null;
            const parentLabel = booking.parent?.booking_id || parentRef;
            const children = Array.isArray(booking.children) ? booking.children : [];
            const kind = booking.booking_kind || booking.bookingKind || 'standard';
            const recurringId = booking.recurring_plan_id || booking.recurringPlanId || null;
            const pendingExtend = amendments.find((a: any) =>
              a?.kind === 'extend_time' && (a?.status === 'requested' || a?.status === 'quoted'),
            );
            const hasLineage = !!(parentRef || children.length || recurringId || kind !== 'standard');
            if (!hasLineage && !pendingExtend) return null;
            return (
              <div className="space-y-3">
                <h3 className="text-xs font-black text-gray-400 uppercase tracking-widest ml-1 flex items-center gap-2">
                  <GitBranch size={13} className="text-blue-500" /> Lineage &amp; Pending Changes
                </h3>
                {pendingExtend && (
                  <div className="p-4 bg-amber-50 border border-amber-200 rounded-2xl flex items-start gap-3">
                    <AlertTriangle size={16} className="text-amber-600 flex-shrink-0 mt-0.5" />
                    <div className="min-w-0 flex-1">
                      <p className="text-[10px] font-black uppercase tracking-widest text-amber-700">
                        Extend quote awaiting customer approval
                      </p>
                      <p className="text-[11px] text-gray-700 font-semibold mt-1">
                        +{pendingExtend.extra_minutes ?? '—'} min · ₹{pendingExtend.delta_amount ?? '—'} · status {String(pendingExtend.status).replace(/_/g, ' ')}
                      </p>
                      <p className="text-[10px] text-gray-500 mt-1">
                        The booking is unchanged until the customer approves. Payable amount will increase by the quoted delta only on approval.
                      </p>
                    </div>
                  </div>
                )}
                {hasLineage && (
                  <div className="p-4 bg-gray-50 rounded-2xl border border-gray-100 flex flex-wrap gap-2">
                    <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-white border border-gray-200 text-[10px] font-black uppercase tracking-widest text-gray-700">
                      kind: {kind.replace(/_/g, ' ')}
                    </span>
                    {parentRef && (
                      <Link
                        href={`/admin/bookings/${parentRef}`}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-blue-50 border border-blue-200 text-[10px] font-black uppercase tracking-widest text-blue-700 hover:bg-blue-100"
                        onClick={onClose}
                      >
                        parent {String(parentLabel || parentRef).slice(0, 8)} <ArrowUpRight size={11} />
                      </Link>
                    )}
                    {recurringId && (
                      <Link
                        href="/admin/recurring"
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-purple-50 border border-purple-200 text-[10px] font-black uppercase tracking-widest text-purple-700 hover:bg-purple-100"
                        onClick={onClose}
                      >
                        recurring <ArrowUpRight size={11} />
                      </Link>
                    )}
                    {children.map((c: any) => (
                      <Link
                        key={c.id || c._id}
                        href={`/admin/bookings/${c.id || c._id}`}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-emerald-50 border border-emerald-200 text-[10px] font-black uppercase tracking-widest text-emerald-700 hover:bg-emerald-100"
                        onClick={onClose}
                      >
                        child {String(c.booking_id || c.id || c._id || '').slice(0, 8)} <ArrowUpRight size={11} />
                      </Link>
                    ))}
                  </div>
                )}
              </div>
            );
          })()}

          {/* Immutable amendment history (booking_amendments + events). */}
          {(loadingAmendments || amendments.length > 0) && (
            <div className="space-y-3">
              <h3 className="text-xs font-black text-gray-400 uppercase tracking-widest ml-1 flex items-center gap-2">
                <ScrollText size={13} className="text-indigo-500" /> Amendment History
              </h3>
              <div className="p-4 bg-gray-50 rounded-2xl border border-gray-100">
                {loadingAmendments && amendments.length === 0 ? (
                  <p className="text-[10px] text-gray-400">Loading amendments...</p>
                ) : amendments.length === 0 ? (
                  <p className="text-[10px] text-gray-400">No amendments on this booking.</p>
                ) : (
                  <div className="space-y-4">
                    {amendments.map((a: any) => (
                      <div key={a.id} className="border-l-2 border-indigo-200 pl-3 space-y-1.5">
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <p className="text-[11px] font-black text-gray-800 uppercase tracking-wider">
                            {String(a.kind || '').replace(/_/g, ' ')}
                          </p>
                          <span className="text-[10px] font-black uppercase tracking-widest text-gray-500">
                            {String(a.status || '').replace(/_/g, ' ')}
                          </span>
                        </div>
                        <p className="text-[10px] text-gray-500 font-semibold">
                          requested by {a.requested_by || '—'}
                          {a.extra_minutes ? ` · +${a.extra_minutes} min` : ''}
                          {a.delta_amount != null ? ` · ₹${a.delta_amount}` : ''}
                        </p>
                        {Array.isArray(a.events) && a.events.length > 0 && (
                          <ul className="mt-1 space-y-0.5">
                            {a.events.map((e: any, i: number) => (
                              <li key={i} className="text-[10px] text-gray-500 flex items-center justify-between gap-2">
                                <span>
                                  <span className="font-black uppercase tracking-wider text-gray-600">{String(e.event || '').replace(/_/g, ' ')}</span>
                                  {e.actor ? ` · ${e.actor}` : ''}
                                </span>
                                <span className="text-gray-400 tabular-nums">
                                  {e.created_at ? new Date(e.created_at).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : ''}
                                </span>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Dispatch attempts history */}
          {dispatchHistory.length > 0 && (
            <div className="space-y-3">
              <h3 className="text-xs font-black text-gray-400 uppercase tracking-widest ml-1">Dispatch History</h3>
              <div className="p-4 bg-gray-50 rounded-2xl border border-gray-100 overflow-hidden">
                <table className="w-full text-left border-collapse text-[10px] font-bold text-gray-500">
                  <thead>
                    <tr className="border-b border-gray-200/50 pb-2">
                      <th className="pb-2 font-black text-gray-400 uppercase tracking-wider">Expert</th>
                      <th className="pb-2 font-black text-gray-400 uppercase tracking-wider">Rank</th>
                      <th className="pb-2 font-black text-gray-400 uppercase tracking-wider">Distance</th>
                      <th className="pb-2 font-black text-gray-400 uppercase tracking-wider">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {dispatchHistory.map((jr, idx) => (
                      <tr key={idx} className="border-b border-gray-100 last:border-0 hover:bg-gray-100/50">
                        <td className="py-2 text-gray-800">{jr.provider_name}</td>
                        <td className="py-2 text-gray-400">#{jr.provider_rank}</td>
                        <td className="py-2 text-gray-400">{jr.distance}</td>
                        <td className="py-2">
                          <span className={`px-1.5 py-0.5 rounded text-[8px] uppercase tracking-widest ${
                            jr.status === 'accepted' ? 'bg-emerald-50 text-emerald-600' :
                            jr.status === 'rejected' ? 'bg-rose-50 text-rose-600' :
                            'bg-amber-50 text-amber-600'
                          }`}>
                            {jr.status}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Lifecycle timeline */}
          <div className="space-y-3">
            <h3 className="text-xs font-black text-gray-400 uppercase tracking-widest ml-1">Lifecycle Timeline</h3>
            <div className="p-4 bg-gray-50 rounded-2xl border border-gray-100 space-y-4">
              {loadingActivities ? (
                <p className="text-[10px] text-gray-400">Loading timeline...</p>
              ) : activities.length > 0 ? (
                activities.map((act, idx) => (
                  <div key={idx} className="flex gap-3 items-start relative">
                    {idx !== activities.length - 1 && (
                      <div className="absolute left-[7px] top-[14px] bottom-[-20px] w-[2px] bg-blue-100" />
                    )}
                    <div className="w-4 h-4 rounded-full bg-blue-500 border-4 border-white flex-shrink-0 z-10 shadow-sm" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-xs font-bold text-gray-800 uppercase tracking-wide">
                          {act.action.replace(/_/g, ' ')}
                        </p>
                        <span className="text-[9px] text-gray-400 font-bold whitespace-nowrap">
                          {new Date(act.timestamp).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}
                        </span>
                      </div>
                      <p className="text-[10px] text-gray-400 mt-0.5">
                        by <span className="font-bold text-gray-500 uppercase">{act.actor}</span>
                      </p>
                      {act.details && Object.keys(act.details).length > 0 && (
                        <div className="mt-1.5 p-2 bg-white border border-gray-100 rounded-lg text-[9px] text-gray-500 space-y-0.5 font-semibold">
                          {Object.entries(act.details).map(([key, val]: any) => (
                            <div key={key} className="flex justify-between">
                              <span className="text-gray-400 capitalize">{key.replace(/_/g, ' ')}:</span>
                              <span>{String(val)}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                ))
              ) : (
                <p className="text-[10px] text-gray-400">No activity logged yet.</p>
              )}
            </div>
          </div>

          {/* Admin direct partner assignment / reassignment */}
          <AssignPartnerPanel booking={booking} onDone={() => { if (onRefresh) onRefresh(); onClose(); }} />

          {/* Actions for stuck bookings */}
          <div className="space-y-3">
            <h3 className="text-xs font-black text-gray-400 uppercase tracking-widest ml-1">Operator Actions</h3>
            <div className="p-4 bg-red-50/50 rounded-2xl border border-red-100/50 flex flex-wrap gap-2">
              {/* Show Re-dispatch if stuck */}
              {(booking.status === 'provider_searching' || booking.status === 'pending' || booking.status === 'accepted') && (
                <Button 
                  variant="outline" 
                  size="xs" 
                  icon={RefreshCw}
                  onClick={handleRedispatch} 
                  isLoading={loadingAction === 'redispatch'}
                >
                  Re-dispatch Job
                </Button>
              )}

              {/* Show Force Cancel if booking isn't ended */}
              {booking.status !== 'completed' && booking.status !== 'cancelled' && (
                <Button 
                  variant="danger" 
                  size="xs" 
                  icon={ShieldAlert}
                  onClick={handleForceCancel} 
                  isLoading={loadingAction === 'cancel'}
                >
                  Force Cancel
                </Button>
              )}

              {/* Show Force transition to In Progress if stuck waiting start OTP */}
              {booking.status === 'waiting_start_otp' && (
                <Button 
                  variant="success" 
                  size="xs" 
                  onClick={() => handleForceTransition('in_progress')} 
                  isLoading={loadingAction === 'in_progress'}
                >
                  Bypass OTP (Force Start)
                </Button>
              )}

              {/* Show Force transition to Completed if stuck waiting end OTP */}
              {booking.status === 'waiting_end_otp' && (
                <Button 
                  variant="success" 
                  size="xs" 
                  onClick={() => handleForceTransition('completed')} 
                  isLoading={loadingAction === 'completed'}
                >
                  Bypass OTP (Force Complete)
                </Button>
              )}
            </div>
          </div>
        </div>
      </div>
    </Modal>
  );
};

export default BookingDetails;
