"use client";

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { isAxiosError } from 'axios';
import {
  RefreshCw,
  Search,
  Filter,
  CalendarDays,
  Clock3,
  Lock,
  Unlock,
  ArrowUpRight,
  Inbox,
} from 'lucide-react';
import Button from '../common/Button';
import ConfirmationModal from '../common/ConfirmationModal';
import { apiClient } from '@/config/api';
import { useDebounce } from '@/hooks/useDebounce';
import ServiceIconsLoader from '@/components/common/ServiceIconsLoader';
import { DATE_WEEKDAY_SHORT } from '@/lib/format';

type HoldStatus = 'HELD' | 'BOOKED' | 'RELEASED' | 'EXPIRED';

interface SlotHold {
  id: string;
  booking_id: string;
  provider_id: string;
  slot_date: string;
  slot: string;
  status: HoldStatus;
  expires_at: string;
  released_at?: string | null;
  release_reason?: string | null;
  booking_display_id?: string;
  booking_status?: string;
  booking_payment_status?: string;
  booking_payment_method?: string;
  booking_scheduled_at?: string;
  booking_payable_amount?: number | null;
  provider_name?: string;
  provider_phone?: string;
  customer_name?: string;
  customer_phone?: string;
  subservice_name?: string;
}

interface HoldSummary {
  held: number;
  held_expired: number;
  expiring_soon: number;
  booked: number;
  released: number;
  expired: number;
}

const EMPTY_SUMMARY: HoldSummary = {
  held: 0,
  held_expired: 0,
  expiring_soon: 0,
  booked: 0,
  released: 0,
  expired: 0,
};

const ROWS_PER_PAGE = 10;
const REFRESH_INTERVAL_MS = 20000;

const formatRemaining = (ms: number): string => {
  if (ms <= 0) return 'Closed';
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, '0')}m`;
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
};

const formatSlotDate = (value?: string): string => {
  if (!value) return 'Not scheduled';
  const parsed = new Date(`${value}T00:00:00`);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleDateString('en-IN', DATE_WEEKDAY_SHORT);
};

const toLabel = (status: string): string =>
  status
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');

const statusTone: Record<HoldStatus, string> = {
  HELD: 'bg-amber-50 text-amber-700 border-amber-200',
  BOOKED: 'bg-emerald-50 text-emerald-700 border-emerald-200',
  RELEASED: 'bg-gray-50 text-gray-600 border-gray-200',
  EXPIRED: 'bg-rose-50 text-rose-700 border-rose-200',
};

const SlotHoldsPanel: React.FC = () => {
  const [holds, setHolds] = useState<SlotHold[]>([]);
  const [summary, setSummary] = useState<HoldSummary>(EMPTY_SUMMARY);
  const [total, setTotal] = useState(0);
  const [pages, setPages] = useState(1);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [serverSkewMs, setServerSkewMs] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  const [statusFilter, setStatusFilter] = useState('All');
  const [dateFilter, setDateFilter] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const debouncedSearch = useDebounce(searchTerm, 350);

  const [confirmTarget, setConfirmTarget] = useState<{ hold: SlotHold; action: 'release' | 'finalize' } | null>(null);

  const fetchHolds = useCallback(
    async (options?: { silent?: boolean }) => {
      try {
        if (options?.silent) setRefreshing(true);
        else setLoading(true);

        const response = await apiClient.get('/bookings/admin/slot-holds', {
          params: {
            page,
            limit: ROWS_PER_PAGE,
            status: statusFilter === 'All' ? undefined : statusFilter,
            date: dateFilter || undefined,
            search: debouncedSearch || undefined,
          },
        });

        const payload = response.data || {};
        const serverTime = payload.server_time ? new Date(payload.server_time).getTime() : Date.now();
        setServerSkewMs(serverTime - Date.now());
        setHolds(Array.isArray(payload.data) ? payload.data : []);
        setSummary({ ...EMPTY_SUMMARY, ...(payload.summary || {}) });
        setTotal(payload.total || 0);
        setPages(payload.pages || 1);
        setError(null);
      } catch (err) {
        const response = isAxiosError<{ message?: string }>(err) ? err.response : undefined;
        const status = response?.status;
        if (status !== 401 && status !== 403) {
          setError(response?.data?.message || 'Could not load slot holds');
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [page, statusFilter, dateFilter, debouncedSearch]
  );

  useEffect(() => {
    fetchHolds();
  }, [fetchHolds]);

  // Keep the countdown honest without refetching on every tick.
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, []);

  useEffect(() => {
    const timer = setInterval(() => fetchHolds({ silent: true }), REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [fetchHolds]);

  const runAction = async () => {
    if (!confirmTarget) return;
    const { hold, action } = confirmTarget;
    try {
      await apiClient.post(`/bookings/admin/slot-holds/${hold.id}/${action}`, {
        reason: action === 'release' ? 'Released from the slot holds console' : undefined,
      });
      await fetchHolds({ silent: true });
    } catch (err) {
      const response = isAxiosError<{ message?: string }>(err) ? err.response : undefined;
      alert(response?.data?.message || `Could not ${action === 'release' ? 'release' : 'book'} this slot`);
    } finally {
      setConfirmTarget(null);
    }
  };

  const stats = useMemo(
    () => [
      { label: 'Held now', value: summary.held, tone: 'text-gray-900' },
      { label: 'Expiring soon', value: summary.expiring_soon, tone: summary.expiring_soon > 0 ? 'text-amber-600' : 'text-gray-900' },
      { label: 'Booked', value: summary.booked, tone: 'text-emerald-600' },
      { label: 'Released', value: summary.released, tone: 'text-gray-500' },
      { label: 'Expired', value: summary.expired, tone: summary.expired > 0 ? 'text-rose-600' : 'text-gray-500' },
    ],
    [summary]
  );

  const renderRemaining = (hold: SlotHold) => {
    if (hold.status === 'BOOKED') {
      return <span className="text-emerald-600 font-semibold">Slot locked in</span>;
    }
    if (hold.status !== 'HELD') {
      return <span className="text-gray-400">{hold.release_reason ?? toLabel(hold.status)}</span>;
    }
    const remaining = new Date(hold.expires_at).getTime() - (now + serverSkewMs);
    if (remaining <= 0) {
      return <span className="text-rose-600 font-semibold">Window closed</span>;
    }
    const tone = remaining <= 5 * 60 * 1000 ? 'text-amber-600' : 'text-gray-700';
    return (
      <span className={`font-semibold tabular-nums ${tone}`}>{formatRemaining(remaining)} left</span>
    );
  };

  return (
    <div className="space-y-6">
      <ConfirmationModal
        isOpen={!!confirmTarget}
        onClose={() => setConfirmTarget(null)}
        onConfirm={runAction}
        title={confirmTarget?.action === 'release' ? 'Release this slot' : 'Book this slot'}
        message={
          confirmTarget?.action === 'release'
            ? `The ${confirmTarget?.hold.slot} reservation for ${confirmTarget?.hold.provider_name || 'this partner'} will go back to the pool and the booking stays unassigned.`
            : `The ${confirmTarget?.hold.slot} reservation will be marked as booked, so it can no longer be offered to another customer.`
        }
        variant={confirmTarget?.action === 'release' ? 'warning' : 'success'}
        confirmLabel={confirmTarget?.action === 'release' ? 'Release slot' : 'Book slot'}
      />

      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-2xl font-bold text-gray-900 tracking-tight">Slot holds</h1>
          <p className="text-sm text-gray-500 max-w-2xl">
            Every partner time reservation created when a booking is assigned. A hold keeps the slot away from
            other customers until it is booked, released, or runs out of time.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex h-14 min-w-40 items-center justify-end gap-2">
            {refreshing ? (
              <>
                <ServiceIconsLoader size={56} label="Refreshing slot holds" />
                <span aria-hidden="true" className="text-xs text-gray-400">Refreshing</span>
              </>
            ) : (
              <span className="text-xs text-gray-400">
                Auto refresh every {REFRESH_INTERVAL_MS / 1000}s
              </span>
            )}
          </div>
          <Button variant="outline" size="sm" icon={RefreshCw} onClick={() => fetchHolds({ silent: true })}>
            Refresh
          </Button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">{error}</div>
      )}

      <div className="rounded-xl border border-gray-100 bg-white divide-y divide-gray-100 md:divide-y-0 md:divide-x md:flex">
        {stats.map((stat) => (
          <div key={stat.label} className="px-5 py-4 flex-1">
            <p className="text-xs text-gray-500">{stat.label}</p>
            <p className={`mt-1 text-2xl font-bold tabular-nums ${stat.tone}`}>{stat.value}</p>
          </div>
        ))}
      </div>

      {summary.held_expired > 0 && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          {summary.held_expired} {summary.held_expired === 1 ? 'hold has' : 'holds have'} passed the reservation
          window and will be swept within 30 seconds. The booking moves to Payment failed and the customer is notified.
        </div>
      )}

      <div className="rounded-xl border border-gray-100 bg-white p-3 flex flex-col md:flex-row items-stretch md:items-center gap-3">
        <div className="relative flex-1">
          <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <input aria-label="Search booking, partner, or customer"
            type="text"
            value={searchTerm}
            onChange={(event) => {
              setSearchTerm(event.target.value);
              setPage(1);
            }}
            placeholder="Search booking, partner, or customer"
            className="w-full pl-9 pr-3 py-2 text-sm rounded-lg border border-gray-200 focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
        </div>
        <div className="relative">
          <Filter size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
          <select
            value={statusFilter}
            onChange={(event) => {
              setStatusFilter(event.target.value);
              setPage(1);
            }}
            className="pl-8 pr-8 py-2 text-sm rounded-lg border border-gray-200 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500 appearance-none"
          >
            <option value="All">All states</option>
            <option value="HELD">Held</option>
            <option value="BOOKED">Booked</option>
            <option value="RELEASED">Released</option>
            <option value="EXPIRED">Expired</option>
          </select>
        </div>
        <div className="relative">
          <CalendarDays size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
          <input
            type="date"
            value={dateFilter}
            onChange={(event) => {
              setDateFilter(event.target.value);
              setPage(1);
            }}
            className="pl-8 pr-3 py-2 text-sm rounded-lg border border-gray-200 focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
        </div>
        {(statusFilter !== 'All' || dateFilter || searchTerm) && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setStatusFilter('All');
              setDateFilter('');
              setSearchTerm('');
              setPage(1);
            }}
          >
            Clear
          </Button>
        )}
      </div>

      <div className="rounded-xl border border-gray-100 bg-white overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-gray-50/60 border-b border-gray-100 text-[11px] uppercase tracking-wider text-gray-500">
                <th className="px-5 py-3 font-semibold">Partner</th>
                <th className="px-5 py-3 font-semibold">Slot</th>
                <th className="px-5 py-3 font-semibold">Customer</th>
                <th className="px-5 py-3 font-semibold">Booking</th>
                <th className="px-5 py-3 font-semibold">Reservation</th>
                <th className="px-5 py-3 font-semibold text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 text-sm text-gray-700">
              {loading ? (
                <tr>
                  <td colSpan={6} className="px-5 py-16 text-center text-gray-400">
                    <div className="flex flex-col items-center gap-3">
                      <ServiceIconsLoader size={56} />
                      <span className="text-sm">Loading reservations</span>
                    </div>
                  </td>
                </tr>
              ) : holds.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-5 py-16">
                    <div className="flex flex-col items-center gap-3 text-center">
                      <div className="w-12 h-12 rounded-full bg-gray-50 flex items-center justify-center">
                        <Inbox size={22} className="text-gray-300" />
                      </div>
                      <div>
                        <p className="text-sm font-semibold text-gray-700">No slot reservations match this view</p>
                        <p className="text-xs text-gray-400 mt-1">
                          Holds appear here the moment a partner is assigned to a scheduled booking.
                        </p>
                      </div>
                    </div>
                  </td>
                </tr>
              ) : (
                holds.map((hold) => {
                  const isHeld = hold.status === 'HELD';
                  return (
                    <tr key={hold.id} className="hover:bg-gray-50/60 transition-colors">
                      <td className="px-5 py-3">
                        <p className="font-semibold text-gray-900">{hold.provider_name || 'Unknown partner'}</p>
                        <p className="text-xs text-gray-400 tabular-nums">{hold.provider_phone || 'No phone on record'}</p>
                      </td>
                      <td className="px-5 py-3">
                        <div className="flex items-center gap-2 text-gray-800">
                          <Clock3 size={14} className="text-gray-400" />
                          <span className="font-semibold tabular-nums">{hold.slot}</span>
                        </div>
                        <p className="text-xs text-gray-400 mt-0.5">{formatSlotDate(hold.slot_date)}</p>
                      </td>
                      <td className="px-5 py-3">
                        <p className="text-gray-800">{hold.customer_name || 'Unknown customer'}</p>
                        <p className="text-xs text-gray-400">{hold.subservice_name || 'Service not named'}</p>
                      </td>
                      <td className="px-5 py-3">
                        <Link
                          href={`/admin/bookings/${hold.booking_id}`}
                          className="inline-flex items-center gap-1 text-blue-600 hover:text-blue-700 font-semibold text-xs"
                        >
                          {hold.booking_display_id || hold.booking_id.slice(-8).toUpperCase()}
                          <ArrowUpRight size={12} />
                        </Link>
                        <p className="text-xs text-gray-400 mt-0.5">
                          {toLabel(hold.booking_status || 'unknown')}
                          {hold.booking_payment_method ? ` · ${toLabel(hold.booking_payment_method)}` : ''}
                        </p>
                      </td>
                      <td className="px-5 py-3">
                        <span className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] font-semibold ${statusTone[hold.status]}`}>
                          {hold.status === 'BOOKED' ? <Lock size={11} /> : <Unlock size={11} />}
                          {toLabel(hold.status)}
                        </span>
                        <p className="text-xs mt-1">{renderRemaining(hold)}</p>
                      </td>
                      <td className="px-5 py-3 text-right whitespace-nowrap">
                        {isHeld ? (
                          <div className="flex items-center justify-end gap-2">
                            <Button
                              variant="outline"
                              size="xs"
                              onClick={() => setConfirmTarget({ hold, action: 'release' })}
                            >
                              Release
                            </Button>
                            <Button
                              variant="primary"
                              size="xs"
                              onClick={() => setConfirmTarget({ hold, action: 'finalize' })}
                            >
                              Book slot
                            </Button>
                          </div>
                        ) : (
                          <span className="text-xs text-gray-300">No action</span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <div className="px-5 py-3 border-t border-gray-100 flex flex-col sm:flex-row items-center justify-between gap-3">
          <p className="text-xs text-gray-500">
            {total === 0
              ? 'No reservations'
              : `Showing ${(page - 1) * ROWS_PER_PAGE + 1} to ${Math.min(page * ROWS_PER_PAGE, total)} of ${total}`}
          </p>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="xs" disabled={page <= 1} onClick={() => setPage((value) => Math.max(1, value - 1))}>
              Previous
            </Button>
            <span className="text-xs text-gray-500 tabular-nums">
              Page {page} of {pages}
            </span>
            <Button variant="outline" size="xs" disabled={page >= pages} onClick={() => setPage((value) => Math.min(pages, value + 1))}>
              Next
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default SlotHoldsPanel;
