"use client";

import React, { useState, useEffect, useCallback } from 'react';
import { motion } from 'framer-motion';
import { Flame, TrendingUp, Clock } from 'lucide-react';
import { authFetch } from '@/utils/authFetch';
import { API_BASE } from '@/utils/apiBase';
import { PEAK_HOUR_LABELS, WEEKDAY_LABELS_MON_FIRST } from '@/lib/labels';


const WINDOWS = [
   { days: 30, label: '30d' },
   { days: 90, label: '90d' },
   { days: 180, label: '180d' },
];

const PeakTimeHeatmap: React.FC = () => {
   const [hours, setHours] = useState<string[]>([...PEAK_HOUR_LABELS]);
   const [days, setDays] = useState<string[]>([...WEEKDAY_LABELS_MON_FIRST]);
   const [data, setData] = useState<number[][]>([]);
   const [counts, setCounts] = useState<number[][] | null>(null);
   const [summary, setSummary] = useState<any>(null);
   const [windowDays, setWindowDays] = useState(90);
   const [loading, setLoading] = useState(true);

   useEffect(() => {
      let cancelled = false;
      const fetchData = async (attempt = 1) => {
         try {
            setLoading(true);
            const res = await authFetch(`${API_BASE}/admin/charts/peak-time-heatmap?days=${windowDays}`);

            if (!res.ok) {
               if ((res.status === 503 || res.status === 504) && attempt < 2) {
                  setTimeout(() => fetchData(attempt + 1), 1000);
                  return;
               }
               console.warn(`[PeakTimeHeatmap] Data unavailable: HTTP ${res.status}`);
               setLoading(false);
               return;
            }

            const json = await res.json();
            if (cancelled) return;
            if (json.hours) setHours(json.hours);
            if (json.days) setDays(json.days);
            if (json.data) setData(json.data);
            setCounts(Array.isArray(json.counts) ? json.counts : null);
            setSummary(json.peak ? json : null);
            setLoading(false);
         } catch (err: any) {
            console.warn('[PeakTimeHeatmap] Failed to load:', err?.message || err);
            if (!cancelled) setLoading(false);
         }
      };
      fetchData();
      return () => { cancelled = true; };
   }, [windowDays]);

   const countAt = (di: number, hi: number): number | null =>
      counts ? Number(counts[di]?.[hi] ?? 0) : null;

   const maxCount = counts ? Math.max(...counts.flat(), 1) : 1;
   const trackedTotal = summary?.trackedBookings ?? 0;

   const cellTitle = (di: number, hi: number, intensity: number) => {
      const c = countAt(di, hi);
      if (c === null) return `${days[di]} ${hours[hi]} · ${Math.round(intensity * 100)}% of peak`;
      const share = trackedTotal > 0 ? Math.round((c / trackedTotal) * 1000) / 10 : 0;
      return `${days[di]} ${hours[hi]} · ${c} booking${c === 1 ? '' : 's'} (${share}% of demand)`;
   };

   const isPeak = (di: number, hi: number) =>
      summary?.peak && summary.peak.dayIndex === di && summary.peak.hourIndex === hi;

   const busiestSlotIdx = summary?.slotTotals?.length
      ? summary.slotTotals.indexOf(Math.max(...summary.slotTotals))
      : -1;

   return (
      <div className="flex flex-col h-full">
         <div className="mb-4 flex items-start justify-between gap-3">
            <div>
               <h2 className="text-sm font-bold text-gray-500 uppercase tracking-widest">Peak Booking Times</h2>
               <p className="text-xs text-gray-400 mt-1 font-medium">
                  {summary
                     ? <>Job-time density · last {summary.windowDays} days · {summary.trackedBookings.toLocaleString('en-IN')} bookings{summary.offHoursBookings > 0 ? ` · ${summary.offHoursBookings.toLocaleString('en-IN')} outside 9am–11pm` : ''}</>
                     : 'Demand density analysis'}
               </p>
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

         {/* Peak summary chips */}
         {!loading && summary?.topSlots?.length > 0 && (
            <div className="flex flex-wrap gap-2 mb-4">
               {summary.topSlots.map((s: any, i: number) => (
                  <div key={`${s.day}-${s.hour}`}
                     className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-[10px] font-black uppercase tracking-wide ${
                        i === 0 ? 'bg-orange-50 text-orange-700 ring-1 ring-orange-200' : 'bg-gray-50 text-gray-600 ring-1 ring-gray-100'}`}>
                     {i === 0 ? <Flame size={11} className="text-orange-500" /> : <TrendingUp size={11} />}
                     {s.day} · {s.hour}
                     <span className="font-normal text-gray-400 normal-case tracking-normal">{s.count} jobs · {s.sharePct}%</span>
                  </div>
               ))}
               {summary.busiestDay && (
                  <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-[10px] font-black uppercase tracking-wide bg-blue-50 text-blue-700 ring-1 ring-blue-100">
                     <Clock size={11} /> Busiest day: {summary.busiestDay}
                  </div>
               )}
            </div>
         )}

         {loading ? (
            <div className="flex-1 flex items-center justify-center min-h-[160px]">
               <span className="text-sm text-gray-300 animate-pulse font-bold">Loading…</span>
            </div>
         ) : data.length === 0 ? (
            <div className="flex-1 flex items-center justify-center min-h-[160px]">
               <span className="text-sm text-gray-400 font-medium">No booking data in this period</span>
            </div>
         ) : (
            <div className="flex-1 flex flex-col gap-1.5">
               <div className="flex gap-2 mb-2">
                  <div className="w-8 shrink-0" />
                  {hours.map((h, hi) => (
                     <div key={h} className={`flex-1 text-[8px] font-black uppercase text-center ${hi === busiestSlotIdx ? 'text-blue-600' : 'text-gray-400'}`}>{h}</div>
                  ))}
                  <div className="w-10 shrink-0 text-[8px] font-black text-gray-400 uppercase text-center">Total</div>
               </div>

               {days.map((day, di) => (
                  <div key={day} className="flex gap-2 items-center group">
                     <div className="w-8 shrink-0 text-[9px] font-bold text-gray-500 uppercase tracking-tighter group-hover:text-blue-600 transition-colors">{day}</div>
                     <div className="flex-1 flex gap-1.5 h-7">
                        {(data[di] || []).map((val, hi) => {
                           const c = countAt(di, hi);
                           return (
                              <motion.div
                                 key={hi}
                                 initial={{ opacity: 0, scale: 0.8 }}
                                 animate={{ opacity: 1, scale: 1 }}
                                 transition={{ delay: (di * 7 + hi) * 0.008 }}
                                 className={`flex-1 rounded-md cursor-pointer transition-all hover:scale-110 hover:z-10 relative group/tile flex items-center justify-center ${isPeak(di, hi) ? 'ring-2 ring-orange-400 ring-offset-1' : ''}`}
                                 style={{
                                    backgroundColor: `rgba(37, 99, 235, ${val > 0 ? Math.max(0.08, val) : 0.04})`,
                                    border: '1px solid rgba(255, 255, 255, 0.1)'
                                 }}
                              >
                                 {c !== null && c > 0 && (
                                    <span className={`text-[8px] font-black ${val > 0.55 ? 'text-white' : 'text-blue-900/70'}`}>{c}</span>
                                 )}
                                 <div className="absolute -top-8 left-1/2 -translate-x-1/2 bg-gray-900 text-white text-[8px] font-black px-1.5 py-1 rounded opacity-0 group-hover/tile:opacity-100 pointer-events-none whitespace-nowrap z-50">
                                    {cellTitle(di, hi, val)}
                                 </div>
                              </motion.div>
                           );
                        })}
                     </div>
                     <div className="w-10 shrink-0 text-center text-[9px] font-black text-gray-400">
                        {summary?.dayTotals?.[di] != null ? summary.dayTotals[di] : ''}
                     </div>
                  </div>
               ))}

               {/* Intensity legend */}
               <div className="flex items-center justify-end gap-2 mt-3">
                  <span className="text-[8px] font-black text-gray-400 uppercase tracking-widest">Quiet</span>
                  <div className="flex gap-0.5">
                     {[0.04, 0.2, 0.4, 0.65, 0.9, 1].map(v => (
                        <div key={v} className="w-3.5 h-3.5 rounded-sm" style={{ backgroundColor: `rgba(37, 99, 235, ${v})` }} />
                     ))}
                  </div>
                  <span className="text-[8px] font-black text-gray-400 uppercase tracking-widest">Peak</span>
               </div>
            </div>
         )}
      </div>
   );
};

export default PeakTimeHeatmap;
