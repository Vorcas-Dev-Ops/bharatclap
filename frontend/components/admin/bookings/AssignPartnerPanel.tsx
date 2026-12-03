"use client";

import React, { useState, useMemo } from 'react';
import Button from '../common/Button';
import { API_URL } from '@/config/api';
import { authFetch } from '@/utils/authFetch';
import { Users, Search, ShieldCheck, AlertTriangle, X, UserPlus, CalendarClock } from 'lucide-react';

/** The subset of the booking document this panel reads. */
interface AssignmentBooking {
  _id?: string;
  booking_id?: string;
  status?: string;
  provider_id?: { user_id?: { name?: string } | null } | null;
}

/** One ineligibility reason returned by the admin-assign endpoint. */
interface IneligibleReason {
  code: string;
  message: string;
}

interface AssignPartnerPanelProps {
  booking: AssignmentBooking;
  onDone?: () => void;
}

/** Extracts a readable message from an unknown throwable. */
const errorText = (err: unknown): string => {
  if (err instanceof Error) return err.message;
  if (typeof err === 'object' && err !== null && 'message' in err) {
    const message = (err as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return String(err);
};

// Must mirror the backend allowed-state sets in adminAssignmentController.ts.
const ASSIGN_FROM = ['pending', 'provider_searching', 'unassigned_timeout', 'no_availability', 'payment_failed'];
const REASSIGN_FROM = ['assigned', 'provider_accepted', 'accepted', 'confirmed', 'ready_confirmed', 'on_the_way'];

interface Candidate {
  provider_id: string;
  user_id: string;
  distance_km: number | null;
  availability_status: string;
  is_online: boolean;
  rating: number | null;
  name?: string;
  photo?: string | null;
  /** Weighted dispatch score produced by the same scorer automatic dispatch uses. */
  score?: number | null;
  /** Bookings already assigned to this partner today (IST calendar day). */
  quota_used_today?: number | null;
  /** The configured daily booking limit for one partner. */
  daily_limit?: number | null;
  /** True when the partner has already reached their daily limit. */
  at_daily_limit?: boolean;
}

const AssignPartnerPanel: React.FC<AssignPartnerPanelProps> = ({ booking, onDone }) => {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<Candidate | null>(null);
  const [manualId, setManualId] = useState('');
  const [override, setOverride] = useState(false);
  const [overrideDailyLimit, setOverrideDailyLimit] = useState(false);
  const [reason, setReason] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ineligibleReasons, setIneligibleReasons] = useState<IneligibleReason[]>([]);
  const [dailyLimit, setDailyLimit] = useState<number | null>(null);

  const status: string = booking?.status || '';
  const canAssign = ASSIGN_FROM.includes(status);
  const canReassign = REASSIGN_FROM.includes(status);

  const currentProviderName = booking?.provider_id?.user_id?.name;

  const loadCandidates = async () => {
    setError(null);
    setLoading(true);
    try {
      const res = await authFetch(`${API_URL}/bookings/${booking._id}/assign-candidates`);
      if (res && res.ok) {
        const data = await res.json();
        setCandidates(data?.candidates || []);
        if (typeof data?.daily_limit === 'number') setDailyLimit(data.daily_limit);
      } else {
        const errData = await res.json().catch(() => ({}));
        setError(errData.message || 'Failed to load eligible partners.');
      }
    } catch (e) {
      setError(errorText(e) || 'Network error loading partners.');
    } finally {
      setLoading(false);
    }
  };

  const handleOpen = () => {
    setOpen(true);
    setIneligibleReasons([]);
    if (candidates.length === 0) loadCandidates();
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter(c =>
      (c.name || '').toLowerCase().includes(q) ||
      c.provider_id.toLowerCase().includes(q) ||
      c.user_id.toLowerCase().includes(q)
    );
  }, [candidates, query]);

  if (!canAssign && !canReassign) return null;
  const mode: 'assign' | 'reassign' = canReassign ? 'reassign' : 'assign';

  // Effective provider id: manual entry wins, else the picked candidate.
  const effectiveProviderId = (manualId.trim() || selected?.provider_id || '').trim();

  // Reason is mandatory for reassign (policy) and whenever either override is
  // used. The two overrides are independent: `override` covers the hard
  // assignment gate, `overrideDailyLimit` covers the daily quota.
  const reasonRequired = mode === 'reassign' || override || overrideDailyLimit;
  const canSubmit = !!effectiveProviderId && (!reasonRequired || reason.trim().length > 0);

  const resetForm = () => {
    setSelected(null);
    setManualId('');
    setOverride(false);
    setOverrideDailyLimit(false);
    setReason('');
    setConfirming(false);
    setError(null);
    setIneligibleReasons([]);
  };

  const closeModal = () => {
    setOpen(false);
    resetForm();
  };

  const submit = async () => {
    setSubmitting(true);
    setError(null);
    setIneligibleReasons([]);
    try {
      const endpoint = mode === 'reassign' ? 'admin-reassign' : 'admin-assign';
      const res = await authFetch(`${API_URL}/bookings/${booking._id}/${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          providerId: effectiveProviderId,
          reason: reason.trim() || undefined,
          override: override || undefined,
          overrideDailyLimit: overrideDailyLimit || undefined,
        }),
      });
      if (res && res.ok) {
        alert(mode === 'reassign' ? 'Partner reassigned successfully' : 'Partner assigned successfully');
        closeModal();
        if (onDone) onDone();
      } else {
        const errData = await res.json().catch(() => ({}));
        if (errData?.code === 'PROVIDER_INELIGIBLE' && Array.isArray(errData.reasons)) {
          setIneligibleReasons(errData.reasons);
          setError('This partner is not eligible. Enable override (with a reason) to force it.');
        } else if (errData?.code === 'DAILY_LIMIT_REACHED') {
          const limit = errData?.limit;
          setError(
            limit
              ? `This partner has reached their daily limit (${limit}). Enable the daily-limit override (with a reason) to force it.`
              : 'This partner has reached their daily limit. Enable the daily-limit override (with a reason) to force it.'
          );
        } else {
          setError(errData.message || 'Failed to assign partner.');
        }
      }
    } catch (e) {
      setError(errorText(e) || 'Network error.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <>
      <div className="space-y-3">
        <h3 className="text-xs font-black text-gray-400 uppercase tracking-widest ml-1">Partner Assignment</h3>
        <div className="p-4 bg-blue-50/50 rounded-2xl border border-blue-100/50">
          <Button
            variant={mode === 'reassign' ? 'warning' : 'primary'}
            size="xs"
            icon={UserPlus}
            onClick={handleOpen}
          >
            {mode === 'reassign'
              ? `Reassign Partner${currentProviderName ? ` (now: ${currentProviderName})` : ''}`
              : 'Assign Partner'}
          </Button>
          <p className="text-[10px] text-gray-400 mt-2">
            {mode === 'reassign'
              ? 'Force-reassign to another eligible partner. A reason is required and the current partner is notified.'
              : 'Directly assign an eligible partner. This reuses the normal assignment flow (masked-call session, notifications).'}
          </p>
        </div>
      </div>

      {open && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/40" onClick={closeModal} />
          <div className="relative bg-white rounded-2xl shadow-xl w-full max-w-lg max-h-[85vh] overflow-y-auto">
            <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100 sticky top-0 bg-white">
              <h3 className="text-sm font-bold text-gray-800">
                {mode === 'reassign' ? 'Reassign Partner' : 'Assign Partner'}
              </h3>
              <button type="button" onClick={closeModal} className="text-gray-400 hover:text-gray-600"><X size={18} /></button>
            </div>

            <div className="p-5 space-y-4">
              {/* Search */}
              <div className="relative">
                <Search size={15} className="absolute left-3 top-2.5 text-gray-400" />
                <input aria-label="Search eligible partners by name or ID"
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                  placeholder="Search eligible partners by name or ID"
                  className="w-full pl-9 pr-3 py-2 text-xs rounded-lg border border-gray-200 focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
              </div>

              {/* Candidate list */}
              <div className="border border-gray-100 rounded-xl overflow-hidden max-h-56 overflow-y-auto">
                {loading ? (
                  <p className="p-4 text-[11px] text-gray-400">Loading eligible partners...</p>
                ) : filtered.length === 0 ? (
                  <p className="p-4 text-[11px] text-gray-400">No eligible partners match. Use the manual provider ID below or enable override.</p>
                ) : (
                  filtered.map(c => (
                    <button
                      key={c.provider_id}
                      type="button"
                      onClick={() => { setSelected(c); setManualId(''); }}
                      className={`w-full flex items-center gap-3 px-3 py-2.5 text-left border-b border-gray-50 last:border-0 hover:bg-gray-50 ${selected?.provider_id === c.provider_id ? 'bg-blue-50' : ''}`}
                    >
                      <div className="p-2 bg-white rounded-lg border border-gray-100 flex-shrink-0">
                        <Users size={14} className="text-blue-500" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-xs font-bold text-gray-800 truncate">{c.name || 'Partner'}</p>
                        <p className="text-[10px] text-gray-400 truncate">
                          {c.distance_km != null ? `${c.distance_km} km` : 'distance n/a'}
                          {' · '}{c.availability_status || 'offline'}{c.is_online ? ' · online' : ''}
                          {c.rating != null ? ` · ★ ${c.rating}` : ''}
                        </p>
                        {/* Daily quota usage — the operator can see WHY an
                            assignment would be refused before trying it. */}
                        {c.daily_limit != null && c.daily_limit > 0 && (
                          <p className={`text-[10px] mt-0.5 font-bold flex items-center gap-1 ${c.at_daily_limit ? 'text-rose-600' : 'text-gray-400'}`}>
                            <CalendarClock size={10} />
                            {c.quota_used_today ?? 0}/{c.daily_limit} bookings today
                            {c.at_daily_limit && ' · at limit'}
                          </p>
                        )}
                      </div>
                      {c.at_daily_limit && (
                        <span className="px-1.5 py-0.5 rounded-md bg-rose-50 text-rose-600 border border-rose-100 text-[9px] font-black uppercase tracking-wider flex-shrink-0">
                          At limit
                        </span>
                      )}
                      {selected?.provider_id === c.provider_id && (
                        <ShieldCheck size={16} className="text-blue-600 flex-shrink-0" />
                      )}
                    </button>
                  ))
                )}
              </div>

              {/* Manual provider id */}
              <div>
                <label className="text-[10px] text-gray-400 font-medium uppercase tracking-wider">Manual provider ID (optional)</label>
                <input aria-label="provider / user id"
                  value={manualId}
                  onChange={e => { setManualId(e.target.value); setSelected(null); }}
                  placeholder="provider / user id"
                  className="mt-1 w-full px-3 py-2 text-xs rounded-lg border border-gray-200 focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                />
              </div>

              {/* Override — the hard assignment gate */}
              <label className="flex items-start gap-2 p-3 bg-amber-50 rounded-xl border border-amber-100 cursor-pointer">
                <input
                  type="checkbox"
                  checked={override}
                  onChange={e => setOverride(e.target.checked)}
                  className="mt-0.5"
                />
                <span className="text-[11px] text-amber-800">
                  <span className="font-bold">Override eligibility checks.</span> Requires the{' '}
                  <code className="text-[10px]">bookings.assign_override</code> permission and a reason.
                </span>
              </label>

              {/* Override — the daily booking quota (independent of the gate above) */}
              <label className="flex items-start gap-2 p-3 bg-amber-50 rounded-xl border border-amber-100 cursor-pointer">
                <input
                  type="checkbox"
                  checked={overrideDailyLimit}
                  onChange={e => setOverrideDailyLimit(e.target.checked)}
                  className="mt-0.5"
                />
                <span className="text-[11px] text-amber-800">
                  <span className="font-bold">Override daily booking limit.</span> Assign this partner even
                  though they have already been assigned{' '}
                  <span className="font-mono">{dailyLimit ?? 'N'}</span> booking(s) today. This is recorded
                  separately in the assignment audit trail.
                </span>
              </label>

              {/* Reason */}
              <div>
                <label className="text-[10px] text-gray-400 font-medium uppercase tracking-wider">
                  Reason {reasonRequired ? '(required)' : '(optional)'}
                </label>
                <textarea
                  value={reason}
                  onChange={e => setReason(e.target.value)}
                  rows={2}
                  className="mt-1 w-full px-3 py-2 text-xs rounded-lg border border-gray-200 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  placeholder={mode === 'reassign' ? 'Why is this booking being reassigned?' : 'Note for the audit trail'}
                />
              </div>

              {/* Error / ineligible reasons */}
              {error && (
                <div className="p-3 bg-rose-50 rounded-xl border border-rose-100 text-[11px] text-rose-700 flex items-start gap-2">
                  <AlertTriangle size={14} className="mt-0.5 flex-shrink-0" />
                  <div>
                    <p className="font-bold">{error}</p>
                    {ineligibleReasons.length > 0 && (
                      <ul className="mt-1 list-disc list-inside space-y-0.5">
                        {ineligibleReasons.map((r, i) => (
                          <li key={i}><span className="font-mono text-[10px]">{r.code}</span> — {r.message}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="flex items-center justify-end gap-2 px-5 py-4 border-t border-gray-100 sticky bottom-0 bg-white">
              <Button variant="outline" size="sm" onClick={closeModal} disabled={submitting}>Cancel</Button>
              {confirming ? (
                <>
                  <Button variant="outline" size="sm" onClick={() => setConfirming(false)} disabled={submitting}>Back</Button>
                  <Button variant={mode === 'reassign' ? 'danger' : 'primary'} size="sm" onClick={submit} isLoading={submitting}>
                    Confirm {mode === 'reassign' ? 'Reassign' : 'Assign'}
                  </Button>
                </>
              ) : (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!canSubmit}
                  onClick={() => { setError(null); setConfirming(true); }}
                >
                  Review &amp; Confirm
                </Button>
              )}
            </div>

            {/* Confirmation banner */}
            {confirming && (
              <div className="px-5 pb-5 -mt-1">
                <div className="p-3 bg-gray-50 rounded-xl border border-gray-200 text-[11px] text-gray-600 space-y-1">
                  <p className="font-bold text-gray-800">
                    {mode === 'reassign' ? 'Confirm reassignment' : 'Confirm assignment'}
                  </p>
                  <p>Booking: <span className="font-mono">{booking.booking_id || String(booking._id).slice(-6).toUpperCase()}</span></p>
                  <p>Partner ID: <span className="font-mono">{effectiveProviderId}</span></p>
                  {override && <p className="text-amber-700 font-semibold">Override active — eligibility checks skipped.</p>}
                  {overrideDailyLimit && <p className="text-amber-700 font-semibold">Daily-limit override active &mdash; the partner&apos;s daily quota is bypassed and recorded in the audit trail.</p>}
                  {reason.trim() && <p>Reason: {reason.trim()}</p>}
                  {mode === 'reassign' && <p className="text-gray-500">The current partner will be released and notified, and the masked-call session will be re-opened for the new partner.</p>}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
};

export default AssignPartnerPanel;
