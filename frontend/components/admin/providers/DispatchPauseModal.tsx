'use client';

import React, { useState } from 'react';
import { PauseCircle, PlayCircle, AlertCircle, X, ShieldAlert } from 'lucide-react';
import { API_URL } from '@/config/api';
import { authFetch } from '@/utils/authFetch';

interface Props {
  provider: any;
  isOpen: boolean;
  onClose: () => void;
  /** Receives the new dispatch state returned by the server. */
  onSuccess: (state?: {
    dispatch_paused: boolean;
    dispatch_paused_at: string | null;
    dispatch_paused_reason: string | null;
  }) => void;
}

/**
 * Pause / Resume the DISPATCH ELIGIBILITY of one partner.
 *
 * Scope (deliberately narrow, mirrored by the backend):
 *   * new job offers stop — in every automatic dispatch tier;
 *   * an offer that was already outstanding can no longer be accepted;
 *   * existing bookings, the wallet, payouts and the partner's app access are
 *     NOT affected.
 *
 * The reason is mandatory: it is written to the immutable subscription audit
 * trail together with the acting admin and the timestamp.
 */
export default function DispatchPauseModal({ provider, isOpen, onClose, onSuccess }: Props) {
  const [reason, setReason] = useState('');
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  if (!isOpen || !provider) return null;

  const isPaused = Boolean(provider.dispatch_paused);
  const nextPaused = !isPaused;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');

    if (reason.trim().length < 3) {
      setErrorMsg('Please enter a reason (at least 3 characters). It is stored in the audit trail.');
      return;
    }

    setLoading(true);
    try {
      const res = await authFetch(`${API_URL}/providers/admin/${provider._id}/dispatch-pause`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paused: nextPaused, reason: reason.trim() }),
      });

      if (res.ok) {
        let state:
          | { dispatch_paused: boolean; dispatch_paused_at: string | null; dispatch_paused_reason: string | null }
          | undefined;
        try {
          const data = await res.json();
          const p = data?.provider;
          if (p) {
            state = {
              dispatch_paused: Boolean(p.dispatch_paused),
              dispatch_paused_at: p.dispatch_paused_at ?? null,
              dispatch_paused_reason: p.dispatch_paused_reason ?? null,
            };
          }
        } catch (_) { /* the caller refreshes from the list anyway */ }
        setReason('');
        onSuccess(state);
        onClose();
      } else {
        let message = 'Failed to update dispatch state';
        try {
          const data = await res.json();
          if (data?.message) message = data.message;
        } catch (_) { /* keep the default message */ }
        setErrorMsg(message);
      }
    } catch (err: any) {
      setErrorMsg(err?.message || 'Server error occurred');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-black/60 backdrop-blur-sm animate-fadeIn">
      <div className="bg-white dark:bg-gray-800 rounded-3xl max-w-lg w-full border border-gray-100 dark:border-gray-700 shadow-2xl space-y-5 p-6">
        <div className="flex items-center justify-between border-b border-gray-100 dark:border-gray-700/60 pb-4">
          <div className="flex items-center gap-3">
            <span className={`p-2.5 rounded-2xl ${isPaused ? 'bg-emerald-50 text-emerald-600' : 'bg-amber-50 text-amber-600'}`}>
              {isPaused ? <PlayCircle className="w-5 h-5" /> : <PauseCircle className="w-5 h-5" />}
            </span>
            <div>
              <h2 className="text-lg font-bold text-gray-900 dark:text-white">
                {isPaused ? 'Resume Dispatch' : 'Pause Dispatch'}
              </h2>
              <p className="text-[11px] text-gray-500">
                {provider.user_id?.name || 'Partner'} · {provider.provider_code || provider._id}
              </p>
            </div>
          </div>
          <button type="button"
            onClick={onClose}
            className="p-2 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 rounded-full hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className={`p-3 rounded-2xl border text-[11px] leading-relaxed ${
          isPaused
            ? 'bg-emerald-50/70 border-emerald-100 text-emerald-800'
            : 'bg-amber-50/70 border-amber-100 text-amber-800'
        }`}>
          <div className="flex items-start gap-2">
            <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
            <p>
              {isPaused
                ? 'Resuming puts this partner back into every automatic dispatch tier immediately. New job offers will start flowing again.'
                : 'Pausing removes this partner from every automatic dispatch tier and blocks any offer that is still outstanding. Existing bookings, wallet balance, payouts and the partner app keep working exactly as before.'}
            </p>
          </div>
          {isPaused && provider.dispatch_paused_reason && (
            <p className="mt-2 text-[10px] opacity-80">
              Paused reason on record: {provider.dispatch_paused_reason}
              {provider.dispatch_paused_at ? ` (${new Date(provider.dispatch_paused_at).toLocaleString('en-IN')})` : ''}
            </p>
          )}
        </div>

        {errorMsg && (
          <div className="p-3 bg-red-50 text-red-700 text-xs rounded-xl border border-red-200 flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            {errorMsg}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1">
            <label className="text-xs font-semibold text-gray-700 dark:text-gray-300">
              Reason (recorded in the immutable audit trail)
            </label>
            <textarea
              value={reason}
              onChange={e => setReason(e.target.value)}
              rows={3}
              placeholder={
                isPaused
                  ? 'e.g. Partner requested a break until Monday'
                  : 'e.g. Pause lifted after the partner confirmed availability'
              }
              className="w-full p-3 bg-gray-50 dark:bg-gray-900/50 text-xs rounded-xl border border-gray-200 dark:border-gray-700 focus:outline-none focus:ring-1 focus:ring-indigo-500 resize-none"
            />
          </div>

          <div className="flex items-center justify-end gap-3 pt-2 border-t border-gray-100 dark:border-gray-700/60">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300 text-xs font-semibold rounded-xl hover:bg-gray-200 transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={loading}
              className={`px-5 py-2 text-white text-xs font-semibold rounded-xl shadow-md transition-all disabled:opacity-50 ${
                isPaused ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-amber-600 hover:bg-amber-700'
              }`}
            >
              {loading ? 'Saving...' : isPaused ? 'Resume Dispatch' : 'Pause Dispatch'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}