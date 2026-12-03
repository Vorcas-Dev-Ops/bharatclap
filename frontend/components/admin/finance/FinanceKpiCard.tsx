"use client";

import React from 'react';

interface Props {
  label: string;
  value: string;
  sublabel?: string;
  dateBasis?: string;
  tone?: 'default' | 'revenue' | 'liability' | 'warning' | 'provider';
  unavailable?: boolean;
  icon?: React.ReactNode;
  drillTo?: string;
  drillLabel?: string;
}

const TONES: Record<NonNullable<Props['tone']>, string> = {
  default: 'text-slate-900',
  revenue: 'text-emerald-600',
  liability: 'text-amber-600',
  warning: 'text-rose-600',
  provider: 'text-indigo-600',
};

// A single KPI tile. When a value is genuinely unavailable (a missing source),
// it renders "Not calculated" in a muted state — never ₹0 — so an operator can
// distinguish "no data" from "zero" (acceptance gates 8/9 mirrored in the UI).
export default function FinanceKpiCard({
  label,
  value,
  sublabel,
  dateBasis,
  tone = 'default',
  unavailable,
  icon,
  drillTo,
  drillLabel,
}: Props) {
  return (
    <div className="p-4 bg-white border border-slate-100 rounded-2xl shadow-xs space-y-1.5 relative">
      <div className="flex items-center justify-between">
        <span className="text-[10px] font-black uppercase tracking-widest text-slate-400">{label}</span>
        {icon && <span className="text-slate-300">{icon}</span>}
      </div>
      <p className={`text-2xl font-black tracking-tight ${unavailable ? 'text-slate-400 italic' : TONES[tone]}`}>
        {value}
      </p>
      {sublabel && !unavailable && (
        <p className="text-[11px] font-bold text-slate-500">{sublabel}</p>
      )}
      {dateBasis && (
        <p className="text-[9px] font-semibold text-slate-400 pt-1 border-t border-slate-50">
          Basis: {dateBasis}
        </p>
      )}
      {drillTo && (
        <a
          href={drillTo}
          className="inline-flex items-center gap-1 text-[10px] font-black text-indigo-600 uppercase tracking-widest hover:translate-x-0.5 transition-transform pt-1"
        >
          {drillLabel || 'View'} →
        </a>
      )}
    </div>
  );
}
