"use client";

import React, { useState, useEffect, useCallback } from 'react';
import { API_URL } from '@/config/api';
import { authFetch } from '@/utils/authFetch';
import Button from '../common/Button';
import { Inbox, CheckCircle2, XCircle, RefreshCw } from 'lucide-react';

interface ReleaseRequest {
  id: string;
  booking_id: string;
  booking_display_id: string;
  provider_id: string;
  requested_by: string;
  reason: string;
  status: string;
  handled_by: string | null;
  resolution_note: string | null;
  created_at: string;
  recent_week_count?: number;
}

const ReleaseRequestQueue: React.FC = () => {
  const [rows, setRows] = useState<ReleaseRequest[]>([]);
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState<'pending' | 'all'>('pending');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [noteFor, setNoteFor] = useState<string | null>(null);
  const [note, setNote] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await authFetch(`${API_URL}/bookings/release-requests?status=${status}`);
      if (res && res.ok) {
        setRows(await res.json());
      }
    } catch {
      // non-fatal
    } finally {
      setLoading(false);
    }
  }, [status]);

  useEffect(() => { load(); }, [load]);

  const approve = async (id: string) => {
    setBusyId(id);
    try {
      const res = await authFetch(`${API_URL}/bookings/release-requests/${id}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'approve', note: note.trim() || undefined }),
      });
      const data = await res.json().catch(() => ({}));
      if (res && res.ok) {
        setNote(''); setNoteFor(null);
        load();
      } else {
        alert('Failed: ' + (data.message || 'Server error'));
      }
    } catch (e: any) {
      alert('Failed: ' + (e?.message || 'Network error'));
    } finally {
      setBusyId(null);
    }
  };

  const reject = async (id: string) => {
    if (!note.trim()) { alert('A note is required when rejecting.'); return; }
    setBusyId(id);
    try {
      const res = await authFetch(`${API_URL}/bookings/release-requests/${id}/resolve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision: 'reject', note: note.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (res && res.ok) {
        setNote(''); setNoteFor(null);
        load();
      } else {
        alert('Failed: ' + (data.message || 'Server error'));
      }
    } catch (e: any) {
      alert('Failed: ' + (e?.message || 'Network error'));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <button type="button"
            onClick={() => setStatus('pending')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold ${status === 'pending' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'}`}
          >Pending</button>
          <button type="button"
            onClick={() => setStatus('all')}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold ${status === 'all' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'}`}
          >All</button>
        </div>
        <Button variant="outline" size="xs" icon={RefreshCw} onClick={load} isLoading={loading}>Refresh</Button>
      </div>

      {rows.length === 0 && !loading ? (
        <div className="p-8 text-center text-slate-400 text-xs flex flex-col items-center gap-2">
          <Inbox className="w-6 h-6" />
          No {status === 'pending' ? 'pending ' : ''}release requests.
        </div>
      ) : (
        <div className="space-y-3">
          {rows.map(rr => (
            <div key={rr.id} className="p-4 bg-white border border-slate-200 rounded-2xl shadow-sm space-y-3">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="text-xs font-bold text-slate-800">
                    Booking {rr.booking_display_id}
                    <span className="ml-2 px-1.5 py-0.5 rounded text-[9px] uppercase tracking-widest bg-slate-100 text-slate-500">{rr.status}</span>
                  </p>
                  <p className="text-[10px] text-slate-400 mt-0.5 font-mono">partner {String(rr.requested_by).slice(0, 8)} · {new Date(rr.created_at).toLocaleString('en-IN')}</p>
                  {typeof rr.recent_week_count === 'number' && (
                    <p className={`text-[10px] font-bold mt-0.5 ${rr.recent_week_count >= 3 ? 'text-rose-600' : 'text-slate-500'}`}>
                      {rr.recent_week_count} release request{rr.recent_week_count === 1 ? '' : 's'} this week
                    </p>
                  )}
                </div>
              </div>
              <p className="text-[11px] text-slate-600 bg-slate-50 rounded-lg p-2">Reason: {rr.reason}</p>
              {rr.resolution_note && (
                <p className="text-[11px] text-slate-500">Note: {rr.resolution_note}</p>
              )}

              {rr.status === 'pending' && (
                <div className="space-y-2">
                  <input aria-label="Optional note (required to reject)"
                    value={noteFor === rr.id ? note : ''}
                    onFocus={() => { setNoteFor(rr.id); }}
                    onChange={e => { setNoteFor(rr.id); setNote(e.target.value); }}
                    placeholder="Optional note (required to reject)"
                    className="w-full px-3 py-2 text-xs rounded-lg border border-slate-200 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                  <div className="flex gap-2">
                    <Button variant="success" size="xs" icon={CheckCircle2} onClick={() => approve(rr.id)} isLoading={busyId === rr.id}>
                      Approve release
                    </Button>
                    <Button variant="danger" size="xs" icon={XCircle} onClick={() => reject(rr.id)} disabled={busyId === rr.id}>
                      Reject
                    </Button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

export default ReleaseRequestQueue;
