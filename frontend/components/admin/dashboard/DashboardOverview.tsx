"use client";

import React, { useState, useEffect, useRef } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import StatCard from './StatCard';
import { API_BASE } from '@/utils/apiBase';
import BookingChart from './BookingChart';
import ServicePieChart from './ServicePieChart';
import OrderPipeline from './OrderPipeline';
import ProviderPerformanceChart from './ProviderPerformanceChart';
import PeakTimeHeatmap from './PeakTimeHeatmap';
import ReviewsSnapshot from './ReviewsSnapshot';
import BookingDetails from '../bookings/BookingDetails';
import {
   Users,
   Briefcase,
   CalendarCheck,
   IndianRupee,
   XCircle,
   RefreshCw,
   ChevronDown,
   Calendar,
   MapPin,
   LayoutGrid,
   ShieldAlert,
   Activity,
   TrendingUp,
   TrendingDown,
   CheckCircle2,
   Percent,
   Clock,
   Siren,
   Send,
   X,
   Wallet,
   Signal,
   Users2,
   Inbox,
   UserPlus,
   ArrowRight,
} from 'lucide-react';
import { authFetch } from '@/utils/authFetch';
import { DATE_SHORT } from '@/lib/format';


const formatINR = (val: number) => {
   if (val >= 10000000) return `₹${(val / 10000000).toFixed(2)}Cr`;
   if (val >= 100000) return `₹${(val / 100000).toFixed(2)}L`;
   if (val >= 1000) return `₹${Math.round(val).toLocaleString('en-IN')}`;
   if (val > 0) return `₹${Math.round(val)}`;
   return '₹0';
};

const fmtDay = (iso?: string) => {
   if (!iso) return '';
   const d = new Date(iso);
   if (isNaN(d.getTime())) return '';
   return d.toLocaleDateString('en-IN', DATE_SHORT);
};

// "How long this job has been waiting to be assigned". Only ever rendered on the
// client (the list is empty during SSR), so Date.now() here is hydration-safe.
const waitingLabel = (iso?: string) => {
   if (!iso) return null;
   const t = new Date(iso).getTime();
   if (isNaN(t)) return null;
   const m = Math.max(0, Math.round((Date.now() - t) / 60000));
   if (m < 60) return `${m}m ago`;
   const h = Math.floor(m / 60);
   return `${h}h ${m % 60}m ago`;
};

export default function DashboardOverview() {
   // Filter state
   const [activeDropdown, setActiveDropdown] = useState<string | null>(null);
   const [selectedDate, setSelectedDate] = useState('Last 7 Days');
   const [selectedCategory, setSelectedCategory] = useState('All Categories');
   const [selectedLocation, setSelectedLocation] = useState('All Locations');
   const [startDate, setStartDate] = useState('');
   const [endDate, setEndDate] = useState('');

   const [categoryOptions, setCategoryOptions] = useState<string[]>(['All Categories']);
   const [locationOptions, setLocationOptions] = useState<string[]>(['All Locations']);
   const [subStats, setSubStats] = useState<any>(null);

   // Unassigned-jobs widget + the shared booking drawer (reuses BookingDetails,
   // which hosts AssignPartnerPanel). No filters needed: assignment is a live
   // operation, so this always shows the current provider_searching queue.
   const [unassigned, setUnassigned] = useState<any[]>([]);
   const [loadingUnassigned, setLoadingUnassigned] = useState(false);
   const [selectedUnassigned, setSelectedUnassigned] = useState<any | null>(null);

   // Dashboard + live data (live KPIs are folded into the stats payload)
   const [dashboardData, setDashboardData] = useState<any>(null);
   const [loading, setLoading] = useState(true);
   const [errorState, setErrorState] = useState<string | null>(null);

   // Emergency broadcast
   const [emergencyOpen, setEmergencyOpen] = useState(false);
   const [emergencyAudience, setEmergencyAudience] = useState<'everyone' | 'customers' | 'providers'>('everyone');
   const [emergencyTitle, setEmergencyTitle] = useState('');
   const [emergencyMessage, setEmergencyMessage] = useState('');
   const [emergencySending, setEmergencySending] = useState(false);
   const [emergencyResult, setEmergencyResult] = useState<{ ok: boolean; text: string } | null>(null);
   // One key per compose session: a double-click or a network retry replays the
   // same campaign instead of fanning a second nationwide alert out.
   const emergencyKeyRef = useRef<string>('');

   const filterRef = useRef<HTMLDivElement>(null);

   const toggleDropdown = (name: string) => setActiveDropdown(activeDropdown === name ? null : name);
   const handleSelect = (setter: (val: string) => void, value: string) => { setter(value); setActiveDropdown(null); };

   const handleApplyCustomDate = () => {
      if (startDate && endDate) { setSelectedDate('Custom Range'); setActiveDropdown(null); }
   };

   const handleQuickSelect = (days: number, label: string) => {
      const end = new Date();
      const start = new Date();
      if (days === 1) { start.setDate(end.getDate() - 1); end.setDate(end.getDate() - 1); }
      else { start.setDate(end.getDate() - (days - 1)); }
      const formatDate = (d: Date) => d.toISOString().split('T')[0];
      setStartDate(formatDate(start));
      setEndDate(formatDate(end));
      setSelectedDate(label);
      setActiveDropdown(null);
   };

   // Resolve the active period into concrete dates so the backend always gets a window.
   const resolveRange = (): { start: string; end: string } => {
      const fmt = (d: Date) => d.toISOString().split('T')[0];
      if (startDate && endDate) return { start: startDate, end: endDate };
      const today = new Date();
      const st = new Date(today);
      st.setDate(st.getDate() - 6); // default: last 7 days
      return { start: fmt(st), end: fmt(today) };
   };

   // ── Reference data (categories, areas, subscriptions) ──
   useEffect(() => {
      const fetchCategories = async () => {
         try {
            const res = await authFetch(`${API_BASE}/categories`);
            if (res.ok) {
               const data = await res.json();
               const cats = (Array.isArray(data) ? data : data.categories || [])
                  .map((c: any) => c.category_name || c.name).filter(Boolean);
               setCategoryOptions(['All Categories', ...(Array.from(new Set(cats)) as string[])]);
            }
         } catch (err) { console.error('Failed to fetch categories:', err); }
      };
      const fetchAreas = async () => {
         try {
            const res = await authFetch(`${API_BASE}/locations?type=area`);
            if (res.ok) {
               const data = await res.json();
               const areaNames = data.map((loc: any) => loc.name).filter(Boolean);
               setLocationOptions(['All Locations', ...Array.from(new Set(areaNames)) as string[]]);
            }
         } catch (err) { console.error('Failed to fetch areas:', err); }
      };
      fetchCategories();
      fetchAreas();
   }, []);

   // ── Subscription plan mix (refreshed with the dashboard poll) ──
   const fetchSubStats = async () => {
      try {
         const res = await authFetch(`${API_BASE}/providers/admin/subscription-stats`);
         if (res.ok) setSubStats(await res.json());
      } catch (err) { console.error('Failed to fetch subscription stats:', err); }
   };

   // Current unassigned queue (bookings actively searching for a partner).
   const fetchUnassigned = async () => {
      try {
         setLoadingUnassigned(true);
         const res = await authFetch(`${API_BASE}/bookings?status=provider_searching&page=1&limit=6`);
         if (res.ok) {
            const data = await res.json();
            const rows = Array.isArray(data) ? data : (data?.data || []);
            setUnassigned(rows);
         }
      } catch (err) { console.error('Failed to fetch unassigned jobs:', err); }
      finally { setLoadingUnassigned(false); }
   };

   // ── Period-scoped stats (honors date + category + location) ──
   const fetchDashboardStats = async () => {
      try {
         setLoading(true);
         setErrorState(null);
         fetchSubStats();
         fetchUnassigned();
         const { start, end } = resolveRange();
         const queryParams = new URLSearchParams();
         queryParams.append('startDate', start);
         queryParams.append('endDate', end);
         if (selectedCategory && selectedCategory !== 'All Categories') queryParams.append('category', selectedCategory);
         if (selectedLocation && selectedLocation !== 'All Locations') queryParams.append('location', selectedLocation);
         const res = await authFetch(`${API_BASE}/admin/dashboard/stats?${queryParams.toString()}`);
         if (res && res.ok) setDashboardData(await res.json());
         else setErrorState(`HTTP ${res.status}: Failed loading dashboard statistics`);
      } catch (error: any) {
         console.error('Failed to fetch dashboard stats', error);
         setErrorState(error?.message || 'Network error loading metrics');
      } finally {
         setLoading(false);
      }
   };

   useEffect(() => { fetchDashboardStats(); }, [selectedCategory, selectedLocation, startDate, endDate, selectedDate]);
   useEffect(() => {
      const iv = setInterval(fetchDashboardStats, 60000);
      const handleClickOutside = (e: MouseEvent) => {
         if (filterRef.current && !filterRef.current.contains(e.target as Node)) setActiveDropdown(null);
      };
      document.addEventListener('mousedown', handleClickOutside);
      return () => { clearInterval(iv); document.removeEventListener('mousedown', handleClickOutside); };
      // eslint-disable-next-line react-hooks/exhaustive-deps
   }, [selectedCategory, selectedLocation, startDate, endDate, selectedDate]);

   const rawData = dashboardData?.data || dashboardData;
   const period = rawData?.period;
   const kpis = rawData?.live || {};
   const health = rawData?.healthMetrics || {};
   const payments = rawData?.payments || {};
   const topAreas: any[] = rawData?.topAreas || [];

   const vsYesterday = (kpis.yesterdayRevenue > 0)
      ? Math.round(((kpis.todayRevenue - kpis.yesterdayRevenue) / kpis.yesterdayRevenue) * 100)
      : undefined;

   const stuckBookings = rawData?.stuckBookings || {};
   const hasAlerts = Object.values(stuckBookings).some((v: any) => Number(v) > 0);
   const attentionCount =
      Number(stuckBookings.acceptedOver2h || 0) +
      Number(stuckBookings.waitingStartOver30m || 0) +
      Number(stuckBookings.waitingEndOver3h || 0) +
      Number(stuckBookings.searchingOver10m || 0) +
      Number(stuckBookings.pendingReleaseRequests || 0);

   // Period KPI row — driven by the active filters
   const kpiRow = [
      { title: 'Platform Revenue', value: formatINR(rawData?.platformRevenue || 0), icon: IndianRupee, description: 'Commission earned in period', link: '/admin/finance' },
      { title: 'Bookings', value: String(rawData?.totalBookings || 0), icon: CalendarCheck, description: 'Created in period', link: '/admin/bookings' },
      { title: 'Active Now', value: String(kpis.runningJobs ?? rawData?.activeBookings ?? 0), icon: Activity, description: 'Live in the field', link: '/admin/live-tracking' },
      { title: 'Completion Rate', value: `${rawData?.completionRate ?? health.completionRate ?? 0}%`, icon: Percent, description: 'Completed vs eligible' },
   ];

   const quickActions = [
      { label: 'Unassigned Jobs', value: stuckBookings.searchingOver10m || 0, href: '/admin/bookings?filter=provider_searching', tone: 'blue' },
      { label: 'Approve KYC', value: rawData?.pendingVerification || 0, href: '/admin/providers?filter=pending', tone: 'indigo' },
      { label: 'Pending Refunds', value: stuckBookings.pendingRefunds || 0, href: '/admin/refunds?tab=pending', tone: 'orange' },
      { label: 'Pending Payouts', value: stuckBookings.pendingPayouts || 0, href: '/admin/payouts?filter=pending', tone: 'amber' },
      { label: 'COD Collections', value: rawData?.pendingCodCollections || 0, href: '/admin/cod-collections?filter=pending', tone: 'teal' },
      { label: 'Live Tracking', value: kpis.runningJobs ?? rawData?.activeBookings ?? 0, href: '/admin/live-tracking', tone: 'emerald' },
      { label: 'Support Chat', value: 0, href: '/admin/chat', tone: 'sky', hideBadge: true },
      { label: 'Send Notification', value: 0, href: '/admin/notifications', tone: 'violet', hideBadge: true },
   ];
   const toneClass: Record<string, string> = {
      blue: 'bg-blue-50 text-blue-700 hover:ring-blue-200',
      indigo: 'bg-indigo-50 text-indigo-700 hover:ring-indigo-200',
      orange: 'bg-orange-50 text-orange-700 hover:ring-orange-200',
      amber: 'bg-amber-50 text-amber-700 hover:ring-amber-200',
      teal: 'bg-teal-50 text-teal-700 hover:ring-teal-200',
      emerald: 'bg-emerald-50 text-emerald-700 hover:ring-emerald-200',
      sky: 'bg-sky-50 text-sky-700 hover:ring-sky-200',
      violet: 'bg-violet-50 text-violet-700 hover:ring-violet-200',
   };

   const queueHealth = kpis.queueHealth || 'GREEN';
   const queueHealthClass = queueHealth === 'RED' ? 'bg-rose-100 text-rose-700' : queueHealth === 'YELLOW' ? 'bg-amber-100 text-amber-700' : 'bg-emerald-100 text-emerald-700';

   const newEmergencyKey = () => {
      if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
      return `emg-${Date.now()}-${Math.random().toString(16).slice(2)}`;
   };

   const sendEmergencyBroadcast = async () => {
      if (!emergencyTitle.trim() || !emergencyMessage.trim()) {
         setEmergencyResult({ ok: false, text: 'Title and message are both required.' });
         return;
      }
      if (!emergencyKeyRef.current) emergencyKeyRef.current = newEmergencyKey();
      try {
         setEmergencySending(true);
         setEmergencyResult(null);
         const app = emergencyAudience === 'customers' ? 'customer' : emergencyAudience === 'providers' ? 'partner' : 'both';
         const res = await authFetch(`${API_BASE}/notifications/campaigns`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Idempotency-Key': emergencyKeyRef.current },
            body: JSON.stringify({
               title: emergencyTitle.trim(),
               message: emergencyMessage.trim(),
               app,
               audience_type: 'all',
               // EMERGENCY routes to the dedicated bharatclap_emergency_v2 channel
               // and can never be sent silent.
               type: 'EMERGENCY',
               action_type: 'open_home',
               sound_enabled: true,
               sound: 'bharatclap_alert',
               expires_in_minutes: 360,
            }),
         });
         const body = await res.json().catch(() => ({} as any));
         if (res.ok) {
            const audienceLabel = emergencyAudience === 'everyone' ? 'all customers and partners' : emergencyAudience;
            if (body?.queued || res.status === 202) {
               // The server returns as soon as the fan-out is queued; per-device
               // delivery is confirmed afterwards in Notification Campaigns.
               setEmergencyResult({
                  ok: true,
                  text: `Emergency alert queued for ${audienceLabel}. Dispatch is running in the background — verify the delivered counts in Notification Campaigns before assuming everyone received it.`,
               });
            } else if (body?.idempotent_replay) {
               setEmergencyResult({ ok: true, text: 'This alert was already submitted; the existing campaign was reused (no duplicate sent).' });
            } else {
               setEmergencyResult({ ok: true, text: `Emergency alert saved for ${audienceLabel} with status “${body?.status || 'unknown'}”.` });
            }
            setEmergencyTitle(''); setEmergencyMessage('');
            emergencyKeyRef.current = newEmergencyKey();
         } else {
            setEmergencyResult({ ok: false, text: body?.message || `Broadcast failed (HTTP ${res.status})` });
         }
      } catch (err: any) {
         setEmergencyResult({ ok: false, text: err?.message || 'Network error sending broadcast' });
      } finally {
         setEmergencySending(false);
      }
   };

   return (
      <div className="space-y-6 pb-10">
         {/* ── Header + Filters ── */}
         <div className="flex flex-col lg:flex-row justify-between items-start lg:items-end gap-4">
            <div className="min-w-0">
               <h1 className="text-3xl font-black text-gray-900 tracking-tight">Executive Dashboard</h1>
               <p className="text-[11px] text-gray-400 mt-1.5 font-semibold tracking-wide">
                  {period ? <>Period: <span className="text-gray-600 font-bold">{fmtDay(period.from)} – {fmtDay(period.to)}</span></> : selectedDate}
                  {period?.category ? <span className="mx-1.5 text-gray-300">&middot;</span> : null}
                  {period?.category ? <span className="text-gray-600 font-bold">{period.category}</span> : null}
                  {period?.location ? <span className="mx-1.5 text-gray-300">&middot;</span> : null}
                  {period?.location ? <span className="text-gray-600 font-bold">{period.location}</span> : null}
               </p>
            </div>

            <div ref={filterRef} className="flex items-center gap-2 shrink-0">
               {/* Date */}
               <div className="relative">
                  <div onClick={() => toggleDropdown('calendar')}
                     className={`flex items-center gap-2 px-3 py-2 border rounded-xl cursor-pointer transition-all ${activeDropdown === 'calendar' ? 'bg-white border-blue-200 shadow-sm' : 'bg-white border-gray-200 hover:border-gray-300'}`}>
                     <Calendar size={13} className="text-blue-600" />
                     <span className="text-xs font-bold text-gray-700">{selectedDate}</span>
                     <ChevronDown size={12} className={`text-gray-400 transition-transform duration-200 ${activeDropdown === 'calendar' ? 'rotate-180' : ''}`} />
                  </div>
                  <AnimatePresence>
                     {activeDropdown === 'calendar' && (
                        <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 4 }} exit={{ opacity: 0, y: 8 }}
                           className="absolute top-full right-0 mt-1 w-64 bg-white border border-gray-200 rounded-xl shadow-xl z-50">
                           <div className="p-4 space-y-4">
                              <span className="text-[9px] font-black text-gray-400 uppercase tracking-[0.2em]">Select Period</span>
                              <div className="flex flex-wrap gap-2">
                                 {[{ label: 'Today', days: 0 }, { label: 'Yesterday', days: 1 }, { label: 'Last 7 Days', days: 7 }, { label: 'Last 30 Days', days: 30 }, { label: 'Last 90 Days', days: 90 }].map(p => (
                                    <button type="button" key={p.label} onClick={() => handleQuickSelect(p.days, p.label)}
                                       className="px-2.5 py-1 bg-blue-50 text-blue-600 text-[9px] font-bold rounded-lg hover:bg-blue-600 hover:text-white transition-colors">{p.label}</button>
                                 ))}
                              </div>
                              <div className="space-y-2 pt-2">
                                 <div><label className="text-[8px] font-black text-gray-400 uppercase tracking-widest">From</label>
                                    <input type="date" value={startDate} onChange={e => setStartDate(e.target.value)} className="w-full mt-1 px-3 py-2 bg-gray-50 border border-gray-200 rounded-lg text-xs font-bold text-gray-700 focus:outline-none focus:ring-2 focus:ring-blue-500/20" /></div>
                                 <div><label className="text-[8px] font-black text-gray-400 uppercase tracking-widest">To</label>
                                    <input type="date" value={endDate} onChange={e => setEndDate(e.target.value)} className="w-full mt-1 px-3 py-2 bg-gray-50 border border-gray-200 rounded-lg text-xs font-bold text-gray-700 focus:outline-none focus:ring-2 focus:ring-blue-500/20" /></div>
                              </div>
                              <button type="button" onClick={handleApplyCustomDate} disabled={!startDate || !endDate}
                                 className="w-full py-2 bg-blue-600 text-white rounded-lg text-[9px] font-black uppercase tracking-widest disabled:opacity-50 transition-all">Apply Range</button>
                           </div>
                        </motion.div>
                     )}
                  </AnimatePresence>
               </div>
               {/* Category */}
               <div className="relative">
                  <div onClick={() => toggleDropdown('category')}
                     className={`flex items-center gap-2 px-3 py-2 border rounded-xl cursor-pointer transition-all ${activeDropdown === 'category' ? 'bg-white border-blue-200 shadow-sm' : 'bg-white border-gray-200 hover:border-gray-300'}`}>
                     <LayoutGrid size={13} className="text-blue-600" />
                     <span className="text-xs font-bold text-gray-700 max-w-[120px] truncate">{selectedCategory}</span>
                     <ChevronDown size={12} className={`text-gray-400 transition-transform duration-200 ${activeDropdown === 'category' ? 'rotate-180' : ''}`} />
                  </div>
                  <AnimatePresence>
                     {activeDropdown === 'category' && (
                        <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 4 }} exit={{ opacity: 0, y: 8 }}
                           className="absolute top-full right-0 mt-1 w-48 bg-white border border-gray-200 rounded-xl shadow-xl z-50 max-h-60 overflow-y-auto">
                           {categoryOptions.map(option => (
                              <div key={option} onClick={() => handleSelect(setSelectedCategory, option)}
                                 className="px-4 py-2.5 text-xs font-bold text-gray-600 hover:bg-blue-600 hover:text-white cursor-pointer transition-colors">{option}</div>
                           ))}
                        </motion.div>
                     )}
                  </AnimatePresence>
               </div>
               {/* Location */}
               <div className="relative">
                  <div onClick={() => toggleDropdown('location')}
                     className={`flex items-center gap-2 px-3 py-2 border rounded-xl cursor-pointer transition-all ${activeDropdown === 'location' ? 'bg-white border-blue-200 shadow-sm' : 'bg-white border-gray-200 hover:border-gray-300'}`}>
                     <MapPin size={13} className="text-blue-600" />
                     <span className="text-xs font-bold text-gray-700 max-w-[120px] truncate">{selectedLocation}</span>
                     <ChevronDown size={12} className={`text-gray-400 transition-transform duration-200 ${activeDropdown === 'location' ? 'rotate-180' : ''}`} />
                  </div>
                  <AnimatePresence>
                     {activeDropdown === 'location' && (
                        <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 4 }} exit={{ opacity: 0, y: 8 }}
                           className="absolute top-full right-0 mt-1 w-44 bg-white border border-gray-200 rounded-xl shadow-xl z-50 max-h-60 overflow-y-auto">
                           {locationOptions.map(option => (
                              <div key={option} onClick={() => handleSelect(setSelectedLocation, option)}
                                 className="px-4 py-2.5 text-xs font-bold text-gray-600 hover:bg-blue-600 hover:text-white cursor-pointer transition-colors">{option}</div>
                           ))}
                        </motion.div>
                     )}
                  </AnimatePresence>
               </div>
               <div className="h-7 w-px bg-gray-200 mx-1" />
               <button type="button" onClick={() => { fetchDashboardStats(); }} disabled={loading}
                  className="p-2.5 bg-blue-600 text-white rounded-xl shadow-lg shadow-blue-200/50 hover:scale-105 active:scale-95 transition-transform flex items-center gap-2 disabled:opacity-50">
                  <RefreshCw size={14} className={loading ? 'animate-spin' : ''} />
                  <span className="text-[10px] font-bold uppercase tracking-widest hidden sm:inline">Refresh</span>
               </button>
            </div>
         </div>

         {errorState && (
            <div className="bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold px-4 py-3 rounded-xl flex items-center justify-between">
               <span>Could not load dashboard metrics: {errorState}</span>
               <button type="button" onClick={fetchDashboardStats} className="underline hover:no-underline">Retry</button>
            </div>
         )}

         {/* ── Live Operations Strip (always-now) ── */}
         <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-8 gap-4">
            <div className="bg-white border border-gray-100 rounded-2xl p-4 shadow-sm">
               <div className="flex items-center justify-between">
                  <span className="text-[9px] font-black text-gray-400 uppercase tracking-widest">Today Revenue</span>
                  <IndianRupee size={13} className="text-emerald-500" />
               </div>
               <p className="text-xl font-black text-gray-900 mt-2">{loading ? '…' : formatINR(kpis.todayRevenue || 0)}</p>
               {vsYesterday !== undefined && (
                  <span className={`inline-flex items-center gap-0.5 text-[9px] font-black mt-1 ${vsYesterday >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>
                     {vsYesterday >= 0 ? <TrendingUp size={10} /> : <TrendingDown size={10} />}
                     {Math.abs(vsYesterday)}% vs yesterday
                  </span>
               )}
            </div>
            <div className="bg-white border border-gray-100 rounded-2xl p-4 shadow-sm">
               <div className="flex items-center justify-between">
                  <span className="text-[9px] font-black text-gray-400 uppercase tracking-widest">MTD Revenue</span>
                  <Wallet size={13} className="text-blue-500" />
               </div>
               <p className="text-xl font-black text-gray-900 mt-2">{loading ? '…' : formatINR(kpis.mtdRevenue || 0)}</p>
               <span className="text-[9px] font-bold text-gray-400 mt-1">This month to date</span>
            </div>
            <div className="bg-white border border-gray-100 rounded-2xl p-4 shadow-sm">
               <div className="flex items-center justify-between">
                  <span className="text-[9px] font-black text-gray-400 uppercase tracking-widest">Jobs Waiting</span>
                  <Clock size={13} className="text-amber-500" />
               </div>
               <p className="text-xl font-black text-gray-900 mt-2">{loading ? '…' : (kpis.jobsWaiting ?? 0)}</p>
               <span className={`inline-block text-[9px] font-black mt-1 px-1.5 py-0.5 rounded ${queueHealthClass}`}>Queue {queueHealth}</span>
            </div>
            <div className="bg-white border border-gray-100 rounded-2xl p-4 shadow-sm">
               <div className="flex items-center justify-between">
                  <span className="text-[9px] font-black text-gray-400 uppercase tracking-widest">Running Jobs</span>
                  <Activity size={13} className="text-violet-500" />
               </div>
               <p className="text-xl font-black text-gray-900 mt-2">{loading ? '…' : (kpis.runningJobs ?? 0)}</p>
               <span className="text-[9px] font-bold text-gray-400 mt-1">In the field now</span>
            </div>
            <div className="bg-white border border-gray-100 rounded-2xl p-4 shadow-sm">
               <div className="flex items-center justify-between">
                  <span className="text-[9px] font-black text-gray-400 uppercase tracking-widest">Providers Live</span>
                  <Users2 size={13} className="text-indigo-500" />
               </div>
               <p className="text-xl font-black text-gray-900 mt-2">{loading ? '…' : (kpis.liveProviders ?? 0)}</p>
               <span className="text-[9px] font-bold text-gray-400 mt-1">{kpis.availableProviders ?? 0} available</span>
            </div>
            <div className="bg-white border border-gray-100 rounded-2xl p-4 shadow-sm">
               <div className="flex items-center justify-between">
                  <span className="text-[9px] font-black text-gray-400 uppercase tracking-widest">Cancellations</span>
                  <Signal size={13} className="text-rose-500" />
               </div>
               <p className="text-xl font-black text-gray-900 mt-2">{loading ? '…' : `${health.cancellationPercent ?? 0}%`}</p>
               <span className="text-[9px] font-bold text-gray-400 mt-1">{kpis.cancelledToday ?? 0} cancelled today</span>
            </div>
            <div className="bg-white border border-gray-100 rounded-2xl p-4 shadow-sm">
               <div className="flex items-center justify-between">
                  <span className="text-[9px] font-black text-gray-400 uppercase tracking-widest">Payment Success</span>
                  <CheckCircle2 size={13} className="text-emerald-500" />
               </div>
               <p className="text-xl font-black text-gray-900 mt-2">{loading ? '…' : (payments.successRate == null ? '—' : `${payments.successRate}%`)}</p>
               <span className="text-[9px] font-bold text-gray-400 mt-1">Captured vs terminal attempts</span>
            </div>
            <div className="bg-white border border-gray-100 rounded-2xl p-4 shadow-sm">
               <div className="flex items-center justify-between">
                  <span className="text-[9px] font-black text-gray-400 uppercase tracking-widest">COD At Risk</span>
                  <IndianRupee size={13} className="text-amber-500" />
               </div>
               <p className="text-xl font-black text-gray-900 mt-2">{loading ? '…' : (payments.codHeldAmount == null ? '—' : formatINR(payments.codHeldAmount))}</p>
               <span className="text-[9px] font-bold text-gray-400 mt-1">Cash not yet remitted</span>
            </div>
         </div>

         {/* ── Emergency & Operations Command ── */}
         <div className={`border p-6 rounded-2xl shadow-sm space-y-4 ${hasAlerts ? 'bg-red-50/40 border-red-200' : 'bg-emerald-50/40 border-emerald-200'}`}>
            <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
               <div className={`flex items-center gap-2 ${hasAlerts ? 'text-red-600' : 'text-emerald-600'}`}>
                  <ShieldAlert size={18} />
                  <div>
                     <h2 className="text-sm font-black uppercase tracking-wider">{hasAlerts ? 'Requires Operational Attention' : 'All Systems Normal'}</h2>
                     <p className="text-[10px] font-bold text-gray-400 uppercase tracking-widest mt-0.5">
                        {attentionCount} job{attentionCount === 1 ? '' : 's'} needing action now
                     </p>
                  </div>
               </div>
               <button type="button" onClick={() => { setEmergencyOpen(true); setEmergencyResult(null); emergencyKeyRef.current = newEmergencyKey(); }}
                  className="flex items-center gap-2 px-4 py-2.5 bg-red-600 text-white rounded-xl text-[10px] font-black uppercase tracking-widest shadow-lg shadow-red-200/50 hover:bg-red-700 hover:scale-105 active:scale-95 transition-all shrink-0">
                  <Siren size={14} /> Emergency Broadcast
               </button>
            </div>
            <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-7 gap-3">
               {[
                  { label: 'Accepted > 2h', value: stuckBookings.acceptedOver2h || 0, link: '/admin/bookings?filter=accepted' },
                  { label: 'Start OTP > 30m', value: stuckBookings.waitingStartOver30m || 0, link: '/admin/bookings?filter=waiting_start_otp' },
                  { label: 'End OTP > 3h', value: stuckBookings.waitingEndOver3h || 0, link: '/admin/bookings?filter=waiting_end_otp' },
                  { label: 'Searching > 10m', value: stuckBookings.searchingOver10m || 0, link: '/admin/bookings?filter=provider_searching' },
                  { label: 'Release Requests', value: stuckBookings.pendingReleaseRequests || 0, link: '/admin/bookings?view=release-requests' },
                  { label: 'Pending Refunds', value: stuckBookings.pendingRefunds || 0, link: '/admin/refunds?tab=pending' },
                  { label: 'Pending Payouts', value: stuckBookings.pendingPayouts || 0, link: '/admin/payouts?filter=pending' },
               ].map(item => (
                  <a key={item.label} href={item.link}
                     className={`p-3 rounded-xl border transition-all text-center flex flex-col justify-center items-center gap-1 cursor-pointer ${item.value > 0 ? 'bg-rose-50 border-rose-300 hover:scale-[1.03]' : 'bg-white border-gray-100 hover:border-blue-200'}`}>
                     <span className={`text-[9px] font-black uppercase tracking-wider ${item.value > 0 ? 'text-rose-600' : 'text-gray-400'}`}>{item.label}</span>
                     <span className={`text-xl font-black ${item.value > 0 ? 'text-rose-700' : 'text-gray-900'}`}>{item.value}</span>
                  </a>
               ))}
            </div>
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 pt-1">
               {quickActions.map(action => (
                  <a key={action.label} href={action.href}
                     className={`flex items-center justify-between px-4 py-3 rounded-xl border border-transparent ring-1 ring-gray-100 transition-all hover:ring-2 ${toneClass[action.tone]}`}>
                     <span className="text-[11px] font-black uppercase tracking-wide">{action.label}</span>
                     {!action.hideBadge ? <span className="text-sm font-black">{Number(action.value)}</span> : null}
                  </a>
               ))}
            </div>
         </div>

         {/* ── Period KPI Cards ── */}
         <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            {kpiRow.map((stat, i) => (
               <a key={stat.title} href={stat.link || '#'} className={stat.link ? 'cursor-pointer' : 'cursor-default'}>
                  <StatCard {...stat} index={i} />
               </a>
            ))}
         </div>

         {/* ── Order Pipeline (10 stages, clickable) ── */}
         <div className="bg-white border border-gray-100 p-6 rounded-2xl shadow-sm">
            <OrderPipeline breakdown={rawData?.statusBreakdown} loading={loading} />
         </div>

         {/* ── Unassigned Jobs — assign a partner without leaving the dashboard ── */}
         <div className="bg-white border border-gray-100 rounded-2xl shadow-sm overflow-hidden">
            <div className="px-6 py-4 border-b border-gray-100 flex justify-between items-center">
               <div className="flex items-center gap-2">
                  <Inbox size={16} className="text-blue-500" />
                  <h3 className="text-sm font-bold text-gray-900 uppercase tracking-widest">Unassigned Jobs</h3>
                  {unassigned.length > 0 && (
                     <span className="ml-1 px-2 py-0.5 rounded-full bg-blue-100 text-blue-700 text-[10px] font-black">{unassigned.length}</span>
                  )}
               </div>
               <a href="/admin/bookings?filter=provider_searching" className="text-[10px] font-black text-blue-600 uppercase tracking-widest hover:translate-x-1 transition-transform">View All &rarr;</a>
            </div>
            {loadingUnassigned && unassigned.length === 0 ? (
               <div className="px-6 py-6 space-y-2">
                  {[0, 1, 2].map(i => <div key={i} className="h-12 w-full bg-gray-50 rounded-xl animate-pulse" />)}
               </div>
            ) : unassigned.length === 0 ? (
               <div className="px-6 py-10 text-center">
                  <CheckCircle2 size={30} className="mx-auto text-emerald-300 mb-2" />
                  <p className="text-sm text-gray-400 font-medium">No jobs waiting for a partner</p>
                  <p className="text-xs text-gray-300 mt-1">Every active booking is assigned or in progress</p>
               </div>
            ) : (
               <ul className="divide-y divide-gray-50">
                  {unassigned.map((b: any) => {
                     const id = b._id || b.id;
                     const bid = b.booking_id || (id ? String(id).slice(-6).toUpperCase() : '—');
                     const customer = b.user_id?.name || b.client || 'Unknown';
                     const service = b.subservice_id?.name || b.subservice_id?.service_id?.service_name || b.service || 'N/A';
                     const wait = waitingLabel(b.created_at);
                     const amount = Number(b.payable_amount || b.service_price || 0);
                     return (
                        <li key={id || bid}
                           className="px-6 py-3.5 flex items-center justify-between gap-4 hover:bg-gray-50/60 transition-colors">
                           <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                 <span className="text-[13px] font-bold text-gray-800 truncate">{customer}</span>
                                 <span className="text-[10px] font-black text-gray-300 uppercase tracking-tight shrink-0">#{bid}</span>
                                 {wait && <span className="text-[9px] font-black text-amber-600 uppercase tracking-wider shrink-0">{wait}</span>}
                              </div>
                              <p className="text-[11px] text-gray-500 font-medium truncate mt-0.5">
                                 {service}
                                 {b.scheduled_at ? <> · {fmtDay(b.scheduled_at)}{b.booking_time ? ` ${b.booking_time}` : ''}</> : null}
                              </p>
                           </div>
                           <div className="flex items-center gap-3 shrink-0">
                              <span className="text-xs font-black text-gray-900">₹{amount.toLocaleString('en-IN')}</span>
                              <button type="button"
                                 onClick={() => setSelectedUnassigned(b)}
                                 className="flex items-center gap-1.5 px-3 py-1.5 bg-blue-600 text-white rounded-lg text-[10px] font-black uppercase tracking-wider shadow-sm hover:bg-blue-700 active:scale-95 transition-all">
                                 <UserPlus size={13} /> Assign
                              </button>
                           </div>
                        </li>
                     );
                  })}
               </ul>
            )}
            {unassigned.length >= 6 && (
               <div className="px-6 py-3 border-t border-gray-50">
                  <a href="/admin/bookings?filter=provider_searching" className="text-[10px] font-black text-blue-600 uppercase tracking-widest inline-flex items-center gap-1 hover:gap-2 transition-all">View all unassigned jobs <ArrowRight size={12} /></a>
               </div>
            )}
         </div>

         {/* ── Revenue Split + Service Distribution + Top Areas ── */}
         <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-6">
            <div className="bg-white border border-gray-100 p-6 rounded-2xl shadow-sm">
               <div className="flex items-center justify-between mb-6">
                  <h3 className="text-[10px] font-black text-gray-400 uppercase tracking-widest">Revenue Split</h3>
                  <a href="/admin/finance" className="text-[10px] font-black text-blue-600 uppercase tracking-widest hover:translate-x-1 transition-transform">Finance &rarr;</a>
               </div>
               <div className="space-y-5">
                  {[
                     { label: 'Gross Booking Value', value: formatINR(rawData?.grossRevenue || 0), p: 100, color: 'bg-blue-500' },
                     { label: 'Platform Revenue', value: formatINR(rawData?.platformRevenue || 0), p: rawData?.grossRevenue > 0 ? Math.round((rawData.platformRevenue / rawData.grossRevenue) * 100) : 0, color: 'bg-emerald-500' },
                     { label: 'Provider Earnings', value: formatINR(rawData?.providerEarnings || 0), p: rawData?.grossRevenue > 0 ? Math.round((rawData.providerEarnings / rawData.grossRevenue) * 100) : 0, color: 'bg-purple-500' },
                  ].map(item => (
                     <div key={item.label}>
                        <div className="flex justify-between items-end mb-2">
                           <span className="text-[11px] font-bold text-gray-500 uppercase tracking-wide">{item.label}</span>
                           <span className="text-xs font-black text-gray-900">{item.value}</span>
                        </div>
                        <div className="h-2 w-full bg-gray-100 rounded-full overflow-hidden">
                           <motion.div initial={{ width: 0 }} animate={{ width: `${item.p}%` }} transition={{ duration: 1.5, ease: "easeOut" }}
                              className={`h-full ${item.color} rounded-full`} />
                        </div>
                     </div>
                  ))}
               </div>
            </div>
            <div className="bg-white border border-gray-100 p-6 rounded-2xl shadow-sm">
               <ServicePieChart />
            </div>
            <div className="bg-white border border-gray-100 p-6 rounded-2xl shadow-sm">
               <div className="flex items-center justify-between mb-4">
                  <h3 className="text-[10px] font-black text-gray-400 uppercase tracking-widest">Top Areas</h3>
                  <MapPin size={13} className="text-blue-500" />
               </div>
               {topAreas.length === 0 ? (
                  <div className="py-10 text-center">
                     <p className="text-xs text-gray-400 font-medium">{loading ? 'Loading…' : 'No area data in the selected period'}</p>
                  </div>
               ) : (() => {
                  const maxOrders = Number(topAreas[0]?.orders) || 1;
                  return (
                     <ol className="space-y-3">
                        {topAreas.map((a, i) => (
                           <li key={`${a.name}-${i}`}>
                              <div className="flex items-center justify-between mb-1">
                                 <span className="text-[11px] font-bold text-gray-700 truncate flex items-center gap-2">
                                    <span className="text-[9px] font-black text-gray-300 w-3 shrink-0">{i + 1}</span>
                                    <span className="truncate">{a.name}</span>
                                 </span>
                                 <span className="text-[10px] font-black text-gray-900 shrink-0 ml-2">{formatINR(a.revenue)}</span>
                              </div>
                              <div className="h-1.5 w-full bg-gray-100 rounded-full overflow-hidden">
                                 <div className="h-full bg-blue-500 rounded-full transition-all" style={{ width: `${Math.max(8, Math.round((Number(a.orders) / maxOrders) * 100))}%` }} />
                              </div>
                              <span className="text-[9px] font-bold text-gray-400">{a.orders} order{a.orders === 1 ? '' : 's'}</span>
                           </li>
                        ))}
                     </ol>
                  );
               })()}
            </div>
         </div>

         {/* ── Booking Trends + Subscriptions ── */}
         <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
            <div className="xl:col-span-2 bg-white border border-gray-100 p-6 rounded-2xl shadow-sm overflow-hidden">
               <BookingChart />
            </div>
            <div className="bg-white border border-gray-100 p-6 rounded-2xl shadow-sm space-y-4">
               <div className="flex items-center justify-between">
                  <div className="flex items-center gap-2 text-indigo-600">
                     <Briefcase size={16} />
                     <h2 className="text-[10px] font-black uppercase tracking-widest">Subscriptions</h2>
                  </div>
                  <div className="flex items-center gap-3">
                     <span className="text-[10px] font-black text-gray-400 uppercase tracking-widest">{subStats ? `${subStats.total ?? 0} partners` : '…'}</span>
                     <a href="/admin/providers/subscriptions" className="text-[10px] text-indigo-600 font-bold hover:underline">Manage &rarr;</a>
                  </div>
               </div>
               {/* Plan mix — share of each subscription/access model across partners */}
               {(() => {
                  const mix = [
                     { label: 'Standard Wallet', value: subStats?.walletBased ?? 0, color: 'bg-gray-400' },
                     { label: 'Free Trial', value: subStats?.freeTrial ?? 0, color: 'bg-emerald-500' },
                     { label: 'Premium', value: subStats?.premium ?? 0, color: 'bg-indigo-500' },
                     { label: 'Sponsored', value: subStats?.sponsored ?? 0, color: 'bg-purple-500' },
                  ];
                  const mixTotal = mix.reduce((s, m) => s + Number(m.value || 0), 0);
                  // Pulse only while loading: an empty mix used to animate forever when
                  // no partner had a plan assigned.
                  if (!subStats) return <div className="h-2 w-full bg-gray-100 rounded-full animate-pulse" />;
                  if (mixTotal === 0) {
                     return (
                        <div className="space-y-1.5">
                           <div className="h-2 w-full bg-gray-100 rounded-full" />
                           <p className="text-[8px] font-black uppercase tracking-widest text-gray-400">No plans assigned yet</p>
                        </div>
                     );
                  }
                  return (
                     <div className="space-y-1.5">
                        <div className="flex h-2 w-full rounded-full overflow-hidden bg-gray-100">
                           {mix.map(m => (
                              <div key={m.label} className={`${m.color} h-full transition-all`} style={{ width: `${(m.value / mixTotal) * 100}%` }} title={`${m.label}: ${m.value}`} />
                           ))}
                        </div>
                        <div className="flex flex-wrap gap-x-3 gap-y-1">
                           {mix.map(m => (
                              <span key={m.label} className="flex items-center gap-1 text-[8px] font-black text-gray-400 uppercase tracking-widest">
                                 <span className={`w-1.5 h-1.5 rounded-full ${m.color}`} /> {m.label} {Math.round((m.value / mixTotal) * 100)}%
                              </span>
                           ))}
                        </div>
                     </div>
                  );
               })()}
               <div className="grid grid-cols-2 gap-3">
                  {[
                     { label: 'Standard Wallet', value: subStats?.walletBased ?? 0, bg: 'bg-gray-50', text: 'text-gray-600', val: 'text-gray-900', link: '/admin/providers/subscriptions?filter=wallet_based', alert: '' },
                     { label: 'Free Trial', value: subStats?.freeTrial ?? 0, bg: 'bg-emerald-50', text: 'text-emerald-600', val: 'text-emerald-700', link: '/admin/providers/subscriptions?filter=free_trial', alert: '' },
                     { label: 'Premium', value: subStats?.premium ?? 0, bg: 'bg-indigo-50', text: 'text-indigo-600', val: 'text-indigo-700', link: '/admin/providers/subscriptions?filter=premium', alert: '' },
                     { label: 'Sponsored', value: subStats?.sponsored ?? 0, bg: 'bg-purple-50', text: 'text-purple-600', val: 'text-purple-700', link: '/admin/providers/subscriptions?filter=sponsored', alert: '' },
                     { label: 'Expiring', value: subStats?.expiringThisWeek ?? 0, bg: 'bg-amber-50', text: 'text-amber-600', val: 'text-amber-700', link: '/admin/providers/subscriptions?filter=expiring', alert: 'ring-2 ring-amber-300' },
                     { label: 'Grace Period', value: subStats?.gracePeriod ?? 0, bg: 'bg-orange-50', text: 'text-orange-600', val: 'text-orange-700', link: '/admin/providers/subscriptions?filter=grace_period', alert: 'ring-2 ring-orange-300' },
                     { label: 'Expired', value: subStats?.expired ?? 0, bg: 'bg-red-50', text: 'text-red-600', val: 'text-red-700', link: '/admin/providers/subscriptions?filter=expired', alert: 'ring-2 ring-red-300' },
                  ].map(s => (
                     <a key={s.label} href={s.link} className={`${s.bg} p-3 rounded-xl border border-transparent ${Number(s.value) > 0 && s.alert ? s.alert : 'hover:ring-2 hover:ring-gray-200'} transition-all text-center block`}>
                        <span className={`text-[9px] font-bold ${s.text} block uppercase tracking-wider`}>{s.label}</span>
                        <span className={`text-lg font-extrabold ${s.val}`}>{s.value}</span>
                     </a>
                  ))}
               </div>
            </div>
         </div>

         {/* ── Provider Performance + Reviews ── */}
         <div className="grid grid-cols-1 xl:grid-cols-3 gap-6">
            <div className="xl:col-span-2 bg-white border border-gray-100 p-6 rounded-2xl shadow-sm">
               <ProviderPerformanceChart />
            </div>
            <ReviewsSnapshot />
         </div>

         {/* ── Peak Time Heatmap ── */}
         <div className="bg-white border border-gray-100 p-6 rounded-2xl shadow-sm">
            <PeakTimeHeatmap />
         </div>

         {/* ── Recent Bookings ── */}
         <div className="bg-white border border-gray-100 rounded-2xl shadow-sm overflow-hidden">
            <div className="px-6 py-4 border-b border-gray-100 flex justify-between items-center">
               <h3 className="text-sm font-bold text-gray-900 uppercase tracking-widest">Recent Bookings</h3>
               <a href="/admin/bookings" className="text-[10px] font-black text-blue-600 uppercase tracking-widest hover:translate-x-1 transition-transform">View All &rarr;</a>
            </div>
            {(rawData?.recentBookings || []).length === 0 ? (
               <div className="px-6 py-12 text-center">
                  <CalendarCheck size={32} className="mx-auto text-gray-300 mb-3" />
                  <p className="text-sm text-gray-400 font-medium">No bookings in the selected period</p>
                  <p className="text-xs text-gray-300 mt-1">Try widening the date range or clearing filters</p>
               </div>
            ) : (
               <table className="w-full text-left border-collapse">
                  <thead className="bg-gray-50/60">
                     <tr>
                        <th className="px-6 py-3 text-[10px] font-bold text-gray-400 uppercase tracking-widest">Customer</th>
                        <th className="px-6 py-3 text-[10px] font-bold text-gray-400 uppercase tracking-widest">Service</th>
                        <th className="px-6 py-3 text-[10px] font-bold text-gray-400 uppercase tracking-widest text-center">Status</th>
                        <th className="px-6 py-3 text-[10px] font-bold text-gray-400 uppercase tracking-widest text-right">Amount</th>
                     </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-50">
                     {(rawData?.recentBookings || []).slice(0, 8).map((booking: any) => (
                        <tr key={booking.id || booking._id || booking.booking_id}
                           className="hover:bg-gray-50/50 transition-colors group cursor-pointer"
                           onClick={() => window.location.href = `/admin/bookings/${booking.id || booking._id || booking.booking_id}`}>
                           <td className="px-6 py-3.5">
                              <div className="flex items-center gap-3">
                                 <div className="w-8 h-8 rounded-full bg-blue-50 flex items-center justify-center text-blue-600 font-bold text-[10px] group-hover:bg-blue-600 group-hover:text-white transition-colors uppercase">
                                    {booking.client?.[0] || '?'}
                                 </div>
                                 <div className="flex flex-col">
                                    <span className="text-[13px] font-bold text-gray-800">{booking.client}</span>
                                    <span className="text-[10px] text-gray-400 font-medium tracking-tight uppercase">{booking.id}</span>
                                 </div>
                              </div>
                           </td>
                           <td className="px-6 py-3.5">
                              <span className="text-xs font-semibold text-gray-600">{booking.service}</span>
                           </td>
                           <td className="px-6 py-3.5 text-center">
                              <span className={`px-2.5 py-1 rounded-full text-[9px] font-black uppercase tracking-wider ${
                                 booking.color === 'green' ? 'bg-green-100/80 text-green-700' :
                                 booking.color === 'blue' ? 'bg-blue-100/80 text-blue-700' :
                                 'bg-red-100/80 text-red-700'}`}>
                                 {booking.status}
                              </span>
                           </td>
                           <td className="px-6 py-3.5 text-right">
                              <span className="text-xs font-black text-gray-900">₹{booking.price?.toLocaleString('en-IN') || 0}</span>
                           </td>
                        </tr>
                     ))}
                  </tbody>
               </table>
            )}
         </div>

         {/* ── Booking drawer (reused verbatim from the bookings list) ── */}
         <BookingDetails
            booking={selectedUnassigned}
            onClose={() => setSelectedUnassigned(null)}
            onRefresh={() => { fetchUnassigned(); fetchDashboardStats(); }}
         />

         {/* ── Emergency Broadcast Modal ── */}
         <AnimatePresence>
            {emergencyOpen && (
               <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
                  className="fixed inset-0 z-[100] bg-gray-900/50 backdrop-blur-sm flex items-center justify-center p-4"
                  onClick={() => setEmergencyOpen(false)}>
                  <motion.div initial={{ scale: 0.95, y: 16 }} animate={{ scale: 1, y: 0 }} exit={{ scale: 0.95, y: 16 }}
                     className="bg-white rounded-2xl shadow-2xl w-full max-w-lg p-6 space-y-4"
                     onClick={e => e.stopPropagation()}>
                     <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2 text-red-600">
                           <Siren size={18} />
                           <h3 className="text-sm font-black uppercase tracking-widest">Emergency Broadcast</h3>
                        </div>
                        <button type="button" onClick={() => setEmergencyOpen(false)} className="p-1.5 text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded-lg transition-colors">
                           <X size={16} />
                        </button>
                     </div>
                     <p className="text-[11px] text-gray-400 font-medium -mt-2">
                        Sends an instant SYSTEM push notification to selected apps. Use for outages, safety alerts, or operational emergencies.
                     </p>
                     <div>
                        <label className="text-[9px] font-black text-gray-400 uppercase tracking-widest">Audience</label>
                        <div className="grid grid-cols-3 gap-2 mt-1.5">
                           {(['everyone', 'customers', 'providers'] as const).map(a => (
                              <button type="button" key={a} onClick={() => setEmergencyAudience(a)}
                                 className={`py-2 rounded-xl text-[10px] font-black uppercase tracking-wider border transition-all ${
                                    emergencyAudience === a ? 'bg-red-600 text-white border-red-600' : 'bg-white text-gray-500 border-gray-200 hover:border-red-200'}`}>
                                 {a}
                              </button>
                           ))}
                        </div>
                     </div>
                     <div>
                        <label className="text-[9px] font-black text-gray-400 uppercase tracking-widest">Title</label>
                        <input aria-label="e.g. Service Disruption Alert" value={emergencyTitle} onChange={e => setEmergencyTitle(e.target.value)} placeholder="e.g. Service Disruption Alert"
                           className="w-full mt-1 px-3 py-2.5 bg-gray-50 border border-gray-200 rounded-xl text-sm font-bold text-gray-800 focus:outline-none focus:ring-2 focus:ring-red-500/20" />
                     </div>
                     <div>
                        <label className="text-[9px] font-black text-gray-400 uppercase tracking-widest">Message</label>
                        <textarea value={emergencyMessage} onChange={e => setEmergencyMessage(e.target.value)} rows={3}
                           placeholder="Short, clear instruction for all users..."
                           className="w-full mt-1 px-3 py-2.5 bg-gray-50 border border-gray-200 rounded-xl text-sm font-medium text-gray-800 focus:outline-none focus:ring-2 focus:ring-red-500/20 resize-none" />
                     </div>
                     {emergencyResult && (
                        <div className={`px-3 py-2.5 rounded-xl text-[11px] font-bold ${emergencyResult.ok ? 'bg-emerald-50 text-emerald-700' : 'bg-red-50 text-red-700'}`}>
                           {emergencyResult.text}
                        </div>
                     )}
                     <button type="button" onClick={sendEmergencyBroadcast} disabled={emergencySending || !emergencyTitle.trim() || !emergencyMessage.trim()}
                        className="w-full py-3 bg-red-600 text-white rounded-xl text-[11px] font-black uppercase tracking-widest hover:bg-red-700 disabled:opacity-50 transition-colors flex items-center justify-center gap-2">
                        <Send size={14} /> {emergencySending ? 'Broadcasting...' : 'Broadcast Now'}
                     </button>
                  </motion.div>
               </motion.div>
            )}
         </AnimatePresence>
      </div>
   );
}
