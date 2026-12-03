"use client";

import React from 'react';
import { Calendar } from 'lucide-react';
import {
  FinanceDateFilter,
  FinancePreset,
  PRESET_LABELS,
} from '@/lib/finance';

interface Props {
  value: FinanceDateFilter;
  onChange: (next: FinanceDateFilter) => void;
}

const ORDER: FinancePreset[] = ['today', 'yesterday', 'week', 'month', 'prev_month', 'fy', 'custom'];

// One shared range control used by every Finance & Revenue page so "which
// period" is answered identically across cards. The backend still applies each
// metric's OWN event timestamp inside its owning service (Correction D); this
// only picks the window. The active date basis is surfaced per-card on the pages.
export default function FinanceDateFilterBar({ value, onChange }: Props) {
  const setPreset = (preset: FinancePreset) =>
    onChange({ ...value, preset, from: preset === 'custom' ? value.from : undefined, to: preset === 'custom' ? value.to : undefined });

  return (
    <div className="bg-white border border-slate-200 rounded-2xl p-3 flex flex-col lg:flex-row lg:items-center gap-3 shadow-sm">
      <div className="flex items-center gap-2 text-slate-500 shrink-0">
        <Calendar size={15} />
        <span className="text-[11px] font-black uppercase tracking-widest">Period</span>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {ORDER.map((p) => (
          <button type="button"
            key={p}
            onClick={() => setPreset(p)}
            className={`px-3 py-1.5 rounded-lg text-[11px] font-bold transition-colors ${
              value.preset === p
                ? 'bg-indigo-600 text-white shadow-sm'
                : 'bg-slate-50 text-slate-600 hover:bg-slate-100 border border-slate-200'
            }`}
          >
            {PRESET_LABELS[p]}
          </button>
        ))}
      </div>

      {value.preset === 'custom' && (
        <div className="flex items-center gap-2 ml-auto">
          <input
            type="date"
            value={value.from || ''}
            onChange={(e) => onChange({ ...value, from: e.target.value })}
            className="px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-bold text-slate-700 bg-slate-50 focus:bg-white outline-none"
          />
          <span className="text-slate-400 text-xs font-bold">to</span>
          <input
            type="date"
            value={value.to || ''}
            onChange={(e) => onChange({ ...value, to: e.target.value })}
            className="px-3 py-1.5 rounded-lg border border-slate-200 text-xs font-bold text-slate-700 bg-slate-50 focus:bg-white outline-none"
          />
        </div>
      )}
    </div>
  );
}
