"use client";

import React from 'react';
import { motion } from 'framer-motion';
import { ArrowRight } from 'lucide-react';

// The real booking lifecycle. Each stage deep-links into the bookings table
// pre-filtered to the matching status, so "100s of orders" become actionable
// instead of being hidden inside a 3-slice donut.
const STAGES: { key: string; label: string; filter: string; color: string; ring: string }[] = [
  { key: 'pending',         label: 'Pending',        filter: 'pending',           color: 'text-slate-600',   ring: 'ring-slate-200 bg-slate-50' },
  { key: 'searching',       label: 'Searching',      filter: 'provider_searching', color: 'text-blue-600',    ring: 'ring-blue-200 bg-blue-50' },
  { key: 'assigned',        label: 'Assigned',       filter: 'assigned',          color: 'text-indigo-600',  ring: 'ring-indigo-200 bg-indigo-50' },
  { key: 'accepted',        label: 'Accepted',       filter: 'accepted',          color: 'text-violet-600',  ring: 'ring-violet-200 bg-violet-50' },
  { key: 'travelling',      label: 'On the way',     filter: 'on_the_way',        color: 'text-sky-600',     ring: 'ring-sky-200 bg-sky-50' },
  { key: 'arrived',         label: 'Arrived',        filter: 'arrived',           color: 'text-cyan-600',    ring: 'ring-cyan-200 bg-cyan-50' },
  { key: 'running',         label: 'In progress',    filter: 'in_progress',       color: 'text-amber-600',   ring: 'ring-amber-200 bg-amber-50' },
  { key: 'payment_pending', label: 'Payment',        filter: 'waiting_end_otp',   color: 'text-orange-600',  ring: 'ring-orange-200 bg-orange-50' },
  { key: 'completed',       label: 'Completed',      filter: 'completed',         color: 'text-emerald-600', ring: 'ring-emerald-200 bg-emerald-50' },
  { key: 'cancelled',       label: 'Cancelled',      filter: 'cancelled',         color: 'text-rose-600',    ring: 'ring-rose-200 bg-rose-50' },
];

interface OrderPipelineProps {
  breakdown?: Record<string, number>;
  loading?: boolean;
}

const OrderPipeline: React.FC<OrderPipelineProps> = ({ breakdown, loading }) => {
  const counts = breakdown || {};
  const total = STAGES.reduce((sum, s) => sum + (Number(counts[s.key]) || 0), 0);

  return (
    <div className="flex flex-col h-full">
      <div className="mb-5 flex items-start justify-between">
        <div>
          <h2 className="text-sm font-bold text-gray-500 uppercase tracking-widest">Order Pipeline</h2>
          <p className="text-xs text-gray-400 mt-1 font-medium">Live lifecycle · click a stage to drill in</p>
        </div>
        <div className="text-right shrink-0">
          <span className="text-2xl font-black text-gray-900 leading-none">{loading ? '…' : total.toLocaleString('en-IN')}</span>
          <p className="text-[9px] font-bold text-gray-400 uppercase tracking-widest mt-1">Orders</p>
        </div>
      </div>

      {loading ? (
        <div className="flex-1 flex items-center justify-center min-h-[120px]">
          <span className="text-sm text-gray-300 animate-pulse font-bold">Loading…</span>
        </div>
      ) : total === 0 ? (
        <div className="flex-1 flex items-center justify-center min-h-[120px]">
          <span className="text-sm text-gray-400 font-medium">No bookings in the selected period</span>
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2">
          {STAGES.map((stage, i) => {
            const value = Number(counts[stage.key]) || 0;
            const pct = total > 0 ? Math.round((value / total) * 100) : 0;
            return (
              <motion.a
                key={stage.key}
                href={`/admin/bookings?filter=${stage.filter}`}
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: i * 0.03 }}
                className={`group relative flex flex-col gap-1.5 p-3 rounded-xl ring-1 ${stage.ring} transition-all hover:scale-[1.03] hover:shadow-md ${value === 0 ? 'opacity-60' : ''}`}
                title={`${stage.label}: ${value} orders`}
              >
                <div className="flex items-center justify-between">
                  <span className={`text-[9px] font-black uppercase tracking-wider ${stage.color}`}>{stage.label}</span>
                  <ArrowRight size={11} className={`${stage.color} opacity-0 group-hover:opacity-100 transition-opacity`} />
                </div>
                <span className={`text-xl font-black leading-none ${stage.color}`}>{value.toLocaleString('en-IN')}</span>
                <div className="h-1 w-full bg-white/70 rounded-full overflow-hidden">
                  <div className={`h-full rounded-full ${stage.color.replace('text-', 'bg-')}`} style={{ width: `${pct}%` }} />
                </div>
                <span className="text-[8px] font-bold text-gray-400 uppercase tracking-widest">{pct}%</span>
              </motion.a>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default OrderPipeline;
