"use client";

import React, { useState, useEffect } from 'react';
import { motion } from 'framer-motion';
import { TrendingUp, TrendingDown, Minus, Trophy, CheckCircle2, CalendarCheck } from 'lucide-react';
import { authFetch } from '@/utils/authFetch';
import { API_BASE } from '@/utils/apiBase';
import { WEEKDAY_LABELS_MON_FIRST } from '@/lib/labels';


const WINDOWS = [
  { days: 7, label: '7d' },
  { days: 14, label: '14d' },
  { days: 30, label: '30d' },
];

const BookingChart: React.FC = () => {
  const [days, setDays] = useState<string[]>([...WEEKDAY_LABELS_MON_FIRST]);
  const [dates, setDates] = useState<string[]>([]);
  const [currentWeek, setCurrentWeek] = useState<number[]>(Array(7).fill(0));
  const [lastWeek, setLastWeek] = useState<number[]>(Array(7).fill(0));
  const [completed, setCompleted] = useState<number[]>([]);
  const [totals, setTotals] = useState<any>(null);
  const [windowDays, setWindowDays] = useState(14);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    const fetchData = async (attempt = 1) => {
      try {
        setLoading(true);
        const res = await authFetch(`${API_BASE}/admin/charts/booking-chart?days=${windowDays}`);

        if (!res.ok) {
          const isUnavailable = res.status === 503 || res.status === 504;

          if (isUnavailable && attempt < 2) {
            setTimeout(() => fetchData(attempt + 1), 1000);
            return;
          }
          console.warn(`[BookingChart] Booking chart data unavailable: HTTP ${res.status}`);
          setLoading(false);
          return;
        }

        const data = await res.json();
        if (cancelled) return;
        if (data.days) setDays(data.days);
        if (data.currentWeek) setCurrentWeek(data.currentWeek);
        if (data.previousWeek) setLastWeek(data.previousWeek);
        setDates(Array.isArray(data.dates) ? data.dates : []);
        setCompleted(Array.isArray(data.completed) ? data.completed : []);
        setTotals(data.totals || null);
        setLoading(false);
      } catch (err: any) {
        console.warn('[BookingChart] Failed to load booking chart data:', err?.message || err);
        if (!cancelled) setLoading(false);
      }
    };
    fetchData();
    return () => { cancelled = true; };
  }, [windowDays]);

  const max = Math.max(...currentWeek, ...lastWeek, 1);

  const delta = totals?.deltaPct;
  const deltaClass = delta == null ? 'text-gray-400' : delta > 0 ? 'text-emerald-600' : delta < 0 ? 'text-rose-600' : 'text-gray-500';
  const DeltaIcon = delta == null ? Minus : delta > 0 ? TrendingUp : delta < 0 ? TrendingDown : Minus;

  const hasCompleted = completed.length === currentWeek.length && completed.some(c => c > 0);

  return (
    <div className="flex flex-col h-[350px]">
      <div className="flex items-start justify-between mb-4">
        <div>
          <h2 className="text-sm font-bold text-gray-500 uppercase tracking-widest">Booking Trend</h2>
          <p className="text-xs text-gray-400 mt-1 font-medium">
            {totals ? `Last ${windowDays} days vs previous ${windowDays}` : 'Daily volume comparison'}
          </p>
        </div>
        <div className="flex items-center gap-4">
          <div className="hidden sm:flex items-center gap-4">
            <div className="flex items-center gap-2">
              <span className="w-2.5 h-2.5 bg-blue-600 rounded-full" />
              <span className="text-[10px] font-bold text-gray-600 uppercase tracking-widest">Current</span>
            </div>
            <div className="flex items-center gap-2">
              <span className="w-2.5 h-2.5 bg-blue-100 rounded-full" />
              <span className="text-[10px] font-bold text-gray-400 uppercase tracking-widest">Previous</span>
            </div>
            {hasCompleted && (
              <div className="flex items-center gap-2">
                <span className="w-2.5 h-2.5 bg-emerald-500 rounded-full" />
                <span className="text-[10px] font-bold text-gray-400 uppercase tracking-widest">Completed</span>
              </div>
            )}
          </div>
          <div className="flex items-center gap-1 shrink-0 bg-gray-100 rounded-lg p-0.5">
            {WINDOWS.map(w => (
              <button type="button" key={w.days} onClick={() => setWindowDays(w.days)}
                className={`px-2.5 py-1 rounded-md text-[9px] font-black uppercase tracking-wider transition-all ${windowDays === w.days ? 'bg-white text-blue-600 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}>
                {w.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Summary stat strip */}
      {!loading && totals && (
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1 pb-4 mb-2 border-b border-gray-50">
          <span className="flex items-center gap-1.5 text-[10px] font-bold text-gray-500 uppercase tracking-wider">
            <CalendarCheck size={12} className="text-blue-500" />
            {totals.current.toLocaleString('en-IN')} bookings
          </span>
          <span className={`flex items-center gap-1 text-[10px] font-black uppercase tracking-wider ${deltaClass}`}>
            <DeltaIcon size={12} />
            {delta == null ? '—' : `${delta > 0 ? '+' : ''}${delta}%`}
            <span className="font-bold text-gray-400">vs prev {windowDays}d</span>
          </span>
          <span className="flex items-center gap-1.5 text-[10px] font-bold text-gray-500 uppercase tracking-wider">
            <CheckCircle2 size={12} className="text-emerald-500" />
            {totals.completionRatePct}% completed
          </span>
          <span className="flex items-center gap-1.5 text-[10px] font-bold text-gray-500 uppercase tracking-wider">
            <Trophy size={12} className="text-amber-500" />
            {totals.bestDay ? `${totals.bestDay.label} · ${totals.bestDay.count}` : '—'}
          </span>
          <span className="ml-auto text-[10px] font-bold text-gray-400 uppercase tracking-wider">
            Avg {totals.dailyAvg}/day
          </span>
        </div>
      )}

      {loading ? (
        <div className="flex-1 flex items-center justify-center">
          <span className="text-sm text-gray-300 animate-pulse font-bold">Loading chart…</span>
        </div>
      ) : (
        <div className="flex-1 flex items-end gap-1.5 sm:gap-3 relative">
          {/* Background Grid Lines */}
          <div className="absolute inset-0 flex flex-col justify-between pointer-events-none opacity-[0.03]">
            {[...Array(5)].map((_, i) => (
              <div key={i} className="w-full h-[1px] bg-gray-900" />
            ))}
          </div>

          {days.map((day, i) => {
            const currentHeight = Math.round((currentWeek[i] / max) * 100);
            const lastHeight = Math.round((lastWeek[i] / max) * 100);
            // Completed share of this day's created bookings (inner overlay).
            const completedShare = hasCompleted && currentWeek[i] > 0
              ? Math.min(100, Math.round((completed[i] / currentWeek[i]) * 100))
              : 0;
            const label = dates[i] || day;

            return (
              <div key={`${label}-${i}`} className="flex-1 flex flex-col items-center gap-2 group h-full relative z-10">
                <div className="flex-1 flex items-end gap-1 w-full relative pt-8">
                  {/* Previous Period Bar */}
                  <div className="flex-1 h-full relative group/prev">
                    <span className="absolute -top-4 left-1/2 -translate-x-1/2 text-[9px] font-black text-blue-400 opacity-0 group-hover/prev:opacity-100 transition-opacity">
                      {lastWeek[i]}
                    </span>
                    <motion.div
                      initial={{ height: 0 }}
                      animate={{ height: `${lastHeight}%` }}
                      transition={{ duration: 1 }}
                      className="absolute bottom-0 w-full bg-blue-100 rounded-sm hover:bg-blue-200 transition-colors"
                    />
                  </div>

                  {/* Current Bar (with completion overlay) */}
                  <div className="flex-1 h-full relative group/curr">
                    <span className="absolute -top-4 left-1/2 -translate-x-1/2 text-[9px] font-black text-blue-600 opacity-0 group-hover/curr:opacity-100 transition-opacity">
                      {currentWeek[i]}
                    </span>
                    <motion.div
                      initial={{ height: 0 }}
                      animate={{ height: `${currentHeight}%` }}
                      transition={{ duration: 1.2, ease: "easeOut" }}
                      className="absolute bottom-0 w-full bg-blue-600 rounded-sm shadow-sm hover:scale-x-110 transition-transform overflow-hidden"
                    >
                      {hasCompleted && currentHeight > 0 && (
                        <motion.div
                          initial={{ height: 0 }}
                          animate={{ height: `${completedShare}%` }}
                          transition={{ duration: 1.4, ease: 'easeOut', delay: 0.2 }}
                          className="absolute bottom-0 w-full bg-emerald-500/80"
                        />
                      )}
                    </motion.div>
                    {/* Hover tooltip */}
                    <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-1 bg-gray-900 text-white text-[8px] font-bold px-2 py-1 rounded opacity-0 group-hover/curr:opacity-100 pointer-events-none whitespace-nowrap z-50">
                      {label}: {currentWeek[i]} created
                      {hasCompleted ? ` · ${completed[i]} done (${completedShare}%)` : ''}
                      {' · '}prev {lastWeek[i]}
                    </div>
                  </div>
                </div>
                <span className={`text-[8px] sm:text-[10px] uppercase tracking-widest font-bold transition-colors ${
                  totals?.bestDay && currentWeek[i] === totals.bestDay.count ? 'text-amber-500' : 'text-gray-400'
                }`}>
                  {windowDays > 14 ? day.charAt(0) : day}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default BookingChart;
