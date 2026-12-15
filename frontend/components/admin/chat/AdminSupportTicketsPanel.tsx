"use client";

import React, { useState, useEffect, useCallback } from 'react';
import {
  Ticket, RefreshCw, AlertCircle, Send, ChevronDown, ChevronUp, User
} from 'lucide-react';
import { apiClient } from '@/config/api';
import { DATETIME_DAY_MONTH_TIME } from '@/lib/format';

interface TicketMsg {
  id: string;
  sender_type: 'customer' | 'admin';
  body: string;
  created_at: string;
}

interface AdminTicket {
  id: string;
  ticket_number?: string | null;
  category?: string | null;
  subject?: string | null;
  description: string;
  status: 'open' | 'in_progress' | 'resolved' | 'closed';
  created_at: string;
  user_id?: any;
  booking_id?: any;
  messages?: TicketMsg[];
}

const STATUSES = [
  { id: '', label: 'All' },
  { id: 'open', label: 'Open' },
  { id: 'in_progress', label: 'In Progress' },
  { id: 'resolved', label: 'Resolved' },
  { id: 'closed', label: 'Closed' },
];

const STATUS_CLS: Record<string, string> = {
  open: 'bg-blue-100 text-blue-700 border-blue-200',
  in_progress: 'bg-amber-100 text-amber-700 border-amber-200',
  resolved: 'bg-emerald-100 text-emerald-700 border-emerald-200',
  closed: 'bg-slate-100 text-slate-600 border-slate-200',
};

const fmt = (v?: string) => {
  if (!v) return '';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('en-IN', DATETIME_DAY_MONTH_TIME);
};

export default function AdminSupportTicketsPanel() {
  const [tickets, setTickets] = useState<AdminTicket[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [statusFilter, setStatusFilter] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<AdminTicket | null>(null);
  const [detailBusy, setDetailBusy] = useState(false);
  const [reply, setReply] = useState('');
  const [replyBusy, setReplyBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const limit = 20;
  const pages = Math.max(1, Math.ceil(total / limit));

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const params: any = { page, limit };
      if (statusFilter) params.status = statusFilter;
      const res = await apiClient.get('/complaints', { params });
      // GET /api/complaints returns { data, total, page, ... } — admin list.
      setTickets(res.data?.data || []);
      setTotal(res.data?.total || 0);
    } catch (err: any) {
      setError(err?.response?.data?.message || 'Could not load support tickets (admin access required).');
    } finally {
      setLoading(false);
    }
  }, [page, statusFilter]);

  useEffect(() => {
    load();
  }, [load]);

  const openDetail = async (t: AdminTicket) => {
    setActionError(null);
    if (expandedId === t.id) {
      setExpandedId(null);
      setDetail(null);
      return;
    }
    setExpandedId(t.id);
    setDetail(t);
    setReply('');
    setDetailBusy(true);
    try {
      const res = await apiClient.get(`/complaints/${t.id}`);
      setDetail(res.data?.data || t);
    } catch {
      setDetail(t);
    } finally {
      setDetailBusy(false);
    }
  };

  const sendReply = async () => {
    if (!detail || !reply.trim() || replyBusy) return;
    setReplyBusy(true);
    setActionError(null);
    try {
      await apiClient.post(`/complaints/${detail.id}/messages`, { body: reply.trim() });
      setReply('');
      const res = await apiClient.get(`/complaints/${detail.id}`);
      setDetail(res.data?.data || detail);
      load();
    } catch (err: any) {
      setActionError(err?.response?.data?.message || 'Could not send the reply.');
    } finally {
      setReplyBusy(false);
    }
  };

  const setStatus = async (status: string) => {
    if (!detail) return;
    setActionError(null);
    try {
      await apiClient.put(`/complaints/${detail.id}`, { status });
      const res = await apiClient.get(`/complaints/${detail.id}`);
      setDetail(res.data?.data || { ...detail, status } as any);
      load();
    } catch (err: any) {
      setActionError(err?.response?.data?.message || 'Could not update the status.');
    }
  };

  return (
    <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
      <div className="p-4 border-b border-slate-100 bg-slate-50/60 flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-black text-slate-900 flex items-center gap-2 uppercase tracking-wide">
            <Ticket className="w-4 h-4 text-indigo-600" /> Support Ticket Queue
          </h2>
          <p className="text-[11px] text-slate-500 font-medium">
            Real customer tickets from the support backend — replies and status changes persist and notify the customer.
          </p>
        </div>
        <div className="flex items-center gap-1.5 flex-wrap">
          {STATUSES.map((s) => (
            <button type="button"
              key={s.id || 'all'}
              onClick={() => { setStatusFilter(s.id); setPage(1); }}
              className={`px-2.5 py-1 rounded-lg text-[11px] whitespace-nowrap ${
                statusFilter === s.id
                  ? 'bg-indigo-600 text-white font-semibold'
                  : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-100'
              }`}
            >
              {s.label}
            </button>
          ))}
          <button type="button" onClick={load} className="p-1.5 bg-white border border-slate-200 rounded-lg text-slate-500 hover:bg-slate-100" title="Refresh">
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {error ? (
        <div className="p-6 flex items-start gap-2 text-xs font-bold text-rose-700">
          <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
          <div>
            {error}{' '}
            <button type="button" onClick={load} className="underline">Retry</button>
          </div>
        </div>
      ) : loading && tickets.length === 0 ? (
        <div className="p-6 space-y-2">
          {[...Array(3)].map((_, i) => <div key={i} className="h-12 bg-slate-50 rounded-xl animate-pulse" />)}
        </div>
      ) : tickets.length === 0 ? (
        <div className="p-8 text-center text-xs text-slate-400 font-medium">
          No {statusFilter ? statusFilter.replace('_', ' ') : ''} tickets right now.
        </div>
      ) : (
        <>
          <div className="divide-y divide-slate-100">
            {tickets.map((t) => {
              const cust = typeof t.user_id === 'object' && t.user_id ? t.user_id?.name : null;
              const booking = typeof t.booking_id === 'object' && t.booking_id ? t.booking_id?.booking_id : null;
              const isOpen = expandedId === t.id;
              return (
                <div key={t.id}>
                  <button type="button"
                    onClick={() => openDetail(t)}
                    className="w-full text-left p-4 hover:bg-slate-50/70 transition-colors flex items-center gap-3"
                  >
                    <div className="flex-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2 text-[11px]">
                        <span className="font-black text-indigo-700">{t.ticket_number || `#${t.id.slice(-6).toUpperCase()}`}</span>
                        <span className="text-slate-400 font-semibold">• {t.category || 'General'}</span>
                        {booking && <span className="px-1.5 py-0.2 bg-slate-100 rounded font-mono font-bold text-slate-600">{booking}</span>}
                        <span className="text-slate-400">• {fmt(t.created_at)}</span>
                      </div>
                      <p className="text-xs font-bold text-slate-900 truncate mt-0.5">{t.subject || t.description}</p>
                      <p className="text-[11px] text-slate-500 flex items-center gap-1 truncate">
                        <User className="w-3 h-3" /> {cust || 'Customer'}
                      </p>
                    </div>
                    <span className={`px-2.5 py-1 rounded-full text-[10px] font-black border uppercase ${STATUS_CLS[t.status] || STATUS_CLS.open}`}>
                      {t.status.replace('_', ' ')}
                    </span>
                    {isOpen ? <ChevronUp className="w-4 h-4 text-slate-400" /> : <ChevronDown className="w-4 h-4 text-slate-400" />}
                  </button>

                  {isOpen && (
                    <div className="px-4 pb-4 space-y-3 bg-slate-50/40">
                      <p className="text-xs text-slate-700 leading-relaxed whitespace-pre-wrap">{t.description}</p>

                      {detailBusy ? (
                        <p className="text-[11px] text-slate-400 font-medium">Loading thread…</p>
                      ) : (
                        <div className="space-y-2">
                          {(detail?.messages || []).map((m) => (
                            <div key={m.id} className={`p-3 rounded-xl text-xs leading-relaxed whitespace-pre-wrap ${
                              m.sender_type === 'admin' ? 'bg-indigo-50 text-indigo-900 ml-8' : 'bg-white border border-slate-200 text-slate-700 mr-8'
                            }`}>
                              <span className="block text-[10px] font-black text-slate-400 uppercase mb-1">
                                {m.sender_type === 'admin' ? 'Support (you)' : 'Customer'} • {fmt(m.created_at)}
                              </span>
                              {m.body}
                            </div>
                          ))}
                          {detail && (detail.messages || []).length === 0 && (
                            <p className="text-[11px] text-slate-400">No replies yet — the customer is waiting.</p>
                          )}
                        </div>
                      )}

                      {actionError && (
                        <p className="text-[11px] font-bold text-rose-600">{actionError}</p>
                      )}

                      <div className="flex flex-col sm:flex-row gap-2">
                        <input aria-label="Reply to the customer"
                          type="text"
                          value={reply}
                          onChange={(e) => setReply(e.target.value)}
                          onKeyDown={(e) => e.key === 'Enter' && sendReply()}
                          placeholder="Reply to the customer…"
                          className="flex-1 p-2.5 bg-white border border-slate-200 rounded-xl text-xs focus:outline-none focus:border-indigo-400"
                        />
                        <button type="button"
                          onClick={sendReply}
                          disabled={replyBusy || !reply.trim()}
                          className="px-4 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold rounded-xl flex items-center gap-1.5 disabled:opacity-50"
                        >
                          <Send className="w-3.5 h-3.5" /> Reply
                        </button>
                        <select
                          value={detail?.status || t.status}
                          onChange={(e) => setStatus(e.target.value)}
                          className="p-2.5 bg-white border border-slate-200 rounded-xl text-xs font-bold text-slate-700 focus:outline-none"
                        >
                          <option value="open">Open</option>
                          <option value="in_progress">In Progress</option>
                          <option value="resolved">Resolved</option>
                          <option value="closed">Closed</option>
                        </select>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {pages > 1 && (
            <div className="p-3 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500">
              <button type="button"
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                disabled={page <= 1}
                className="px-3 py-1.5 bg-white border border-slate-200 rounded-lg font-bold disabled:opacity-40"
              >
                ← Prev
              </button>
              <span className="font-semibold">Page {page} of {pages} · {total} tickets</span>
              <button type="button"
                onClick={() => setPage((p) => Math.min(pages, p + 1))}
                disabled={page >= pages}
                className="px-3 py-1.5 bg-white border border-slate-200 rounded-lg font-bold disabled:opacity-40"
              >
                Next →
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
