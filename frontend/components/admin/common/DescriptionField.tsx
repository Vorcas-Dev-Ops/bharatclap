"use client";

import React, { useMemo, useState } from 'react';
import {
  FileText,
  Sparkles,
  Eye,
  ChevronDown,
  ChevronUp,
  AlertTriangle,
  CheckCircle2,
  ListPlus,
} from 'lucide-react';

type DescriptionScope = 'category' | 'service' | 'subservice';

interface DescriptionFieldProps {
  value: string;
  onChange: (value: string) => void;
  scope: DescriptionScope;
  label?: string;
  placeholder?: string;
  rows?: number;
  maxLength?: number;
  minRecommended?: number;
  required?: boolean;
}

/**
 * Admin-side description editor for catalog entities.
 *
 * Mirrors how Urban Company structures service copy: a short summary, a
 * "What's included" bullet list and a "Please note" line. Admins get writing
 * guidance, ready-made templates, a length/quality meter and a live preview of
 * exactly what the customer app will render.
 */

const SCOPES: Record<
  DescriptionScope,
  {
    title: string;
    hint: string;
    placeholder: string;
    template: string;
    tips: string[];
  }
> = {
  category: {
    title: 'Category Description',
    hint: 'Shown on the category card and the category header in the customer app. 2–3 lines describing who the category is for and what it covers.',
    placeholder:
      'e.g. Appliance repair at home — washing machines, refrigerators, microwave ovens and chimney servicing by verified technicians.',
    template:
      'Book verified professionals for this category at your doorstep.\n\n• Trained & background-verified experts\n• Upfront pricing, no hidden charges\n• Genuine spare parts with service warranty\n\nIdeal for: homes and offices that need quick, reliable help without the hassle of searching for a technician.',
    tips: [
      'Lead with the outcome customers get, not the process.',
      'Mention coverage — what is and is not part of this category.',
      'Keep it to 2–3 sentences; details belong on the service.',
    ],
  },
  service: {
    title: 'Service Description',
    hint: 'Shown under the service card and on the service page. Explain the scope, what the professional will do and anything that changes the price.',
    placeholder:
      'e.g. Split AC deep clean — jet wash of indoor and outdoor units, filter cleaning, drain unclogging and gas pressure check.',
    template:
      'What is covered\n\n• Detailed inspection before the job starts\n• Cleaning / repair of all listed components\n• Post-service testing and a final quality check\n\nWhat is not covered\n• Spare parts and out-of-scope repairs (quoted separately)\n\nBest for: standard homes. Larger units may need an on-site quote.',
    tips: [
      'Use two blocks: "What is covered" and "What is not covered".',
      'Call out anything that changes the final price (parts, units, area).',
      'Write 3–5 bullets; customers read bullets, not paragraphs.',
    ],
  },
  subservice: {
    title: 'Sub-service Description',
    hint: 'Shown on the booking page right above the price. This is the copy customers compare before booking, so be specific and complete.',
    placeholder:
      'e.g. 2 BHK deep cleaning — kitchen degreasing, bathroom scrubbing, floor and window cleaning by a 2-member team.',
    template:
      'What is included\n\n• Kitchen degreasing, chimney and appliance exterior cleaning\n• Bathroom scrubbing, tap and tile stain removal\n• Floor scrubbing, window and balcony cleaning\n\nWhat you need to arrange\n• Power and water supply at the site\n• Access to all rooms and balconies\n\nDuration is approximate and may vary with the condition of the home.',
    tips: [
      'Start with "What is included" bullets — that is what sells.',
      'Add "What you need to arrange" so expectations are set before booking.',
      'Avoid vague words like "best", "quality" or "professional" without detail.',
    ],
  },
};

const DescriptionField: React.FC<DescriptionFieldProps> = ({
  value,
  onChange,
  scope,
  label,
  placeholder,
  rows = 5,
  maxLength = 1200,
  minRecommended = 80,
  required = true,
}) => {
  const config = SCOPES[scope];
  const [showTips, setShowTips] = useState(false);
  const text = value || '';
  const length = text.trim().length;

  const quality = useMemo(() => {
    if (length === 0) {
      return { label: 'Empty', tone: 'text-gray-400', bar: 'bg-gray-200', percent: 0, ok: false };
    }
    if (length < minRecommended * 0.5) {
      return { label: 'Too short', tone: 'text-red-500', bar: 'bg-red-400', percent: 25, ok: false };
    }
    if (length < minRecommended) {
      return { label: 'Needs more detail', tone: 'text-amber-500', bar: 'bg-amber-400', percent: 55, ok: false };
    }
    if (text.split('\n').filter((l) => l.trim().startsWith('•')).length === 0) {
      return { label: 'Good — add bullet points', tone: 'text-blue-600', bar: 'bg-blue-500', percent: 80, ok: true };
    }
    return { label: 'Complete', tone: 'text-emerald-600', bar: 'bg-emerald-500', percent: 100, ok: true };
  }, [length, minRecommended, text]);

  const applyTemplate = () => {
    const prefix = text.trim() ? `${text.trim()}\n\n` : '';
    onChange(`${prefix}${config.template}`.slice(0, maxLength));
  };

  const addBullets = () => {
    const base = text.trim() ? `${text.trim()}\n` : '';
    onChange(`${base}• \n• \n• `.slice(0, maxLength));
  };

  return (
    <div className="space-y-3">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="text-[10px] font-black text-gray-500 tracking-widest ml-1 flex items-center gap-2">
          <FileText size={12} className="text-blue-500" /> {label || config.title}
          {required && <span className="text-red-400">*</span>}
        </label>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setShowTips((v) => !v)}
            className="flex items-center gap-1 text-[9px] font-black uppercase tracking-widest text-gray-400 hover:text-blue-600 transition-colors"
          >
            <Sparkles size={11} /> Writing tips {showTips ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
          </button>
          <span className={`text-[9px] font-black uppercase tracking-widest ${quality.tone}`}>{quality.label}</span>
        </div>
      </div>

      <p className="text-[10px] text-gray-500 font-medium leading-relaxed ml-1">{config.hint}</p>

      {showTips && (
        <div className="bg-blue-50/60 border border-blue-100 rounded-2xl p-3 space-y-1.5 animate-in fade-in slide-in-from-top-1">
          {config.tips.map((tip) => (
            <p key={tip} className="text-[10px] font-semibold text-blue-900/80 flex gap-2">
              <CheckCircle2 size={12} className="text-blue-500 shrink-0 mt-[1px]" /> {tip}
            </p>
          ))}
        </div>
      )}

      {/* Editor */}
      <textarea
        required={required}
        rows={rows}
        maxLength={maxLength}
        placeholder={placeholder || config.placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="w-full px-4 py-3 bg-white border border-gray-100 rounded-2xl text-xs font-semibold leading-relaxed text-gray-700 placeholder:text-gray-300 focus:outline-none focus:ring-4 focus:ring-blue-500/10 focus:border-blue-200 transition-all resize-y"
      />

      {/* Meter + actions */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 flex-1 min-w-[140px]">
          <div className="h-1.5 flex-1 rounded-full bg-gray-100 overflow-hidden">
            <div className={`h-full ${quality.bar} transition-all duration-300`} style={{ width: `${quality.percent}%` }} />
          </div>
          <span className="text-[9px] font-black text-gray-400 tabular-nums">
            {length}/{maxLength}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={addBullets}
            className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-gray-50 hover:bg-gray-100 text-gray-600 text-[9px] font-black uppercase tracking-widest transition-colors"
          >
            <ListPlus size={11} /> Bullets
          </button>
          <button
            type="button"
            onClick={applyTemplate}
            className="flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-blue-50 hover:bg-blue-100 text-blue-600 text-[9px] font-black uppercase tracking-widest transition-colors"
          >
            <Sparkles size={11} /> Use template
          </button>
        </div>
      </div>

      {/* Live preview */}
      {text.trim() && (
        <div className="rounded-2xl border border-dashed border-gray-200 bg-white p-4">
          <div className="flex items-center gap-1.5 mb-2">
            <Eye size={11} className="text-gray-400" />
            <span className="text-[8px] font-black uppercase tracking-widest text-gray-400">
              Customer app preview
            </span>
          </div>
          <div className="space-y-1.5">
            {text.split('\n').map((line, i) => {
              const trimmed = line.trim();
              if (!trimmed) return <div key={i} className="h-1" />;
              const isBullet = trimmed.startsWith('•') || /^[•\-*]/.test(trimmed);
              if (isBullet) {
                return (
                  <div key={i} className="flex gap-2 items-start">
                    <span className="text-[#1B1464] text-[11px] leading-relaxed">•</span>
                    <span className="text-[11px] text-gray-700 leading-relaxed">
                      {trimmed.replace(/^[•\-*]\s*/, '')}
                    </span>
                  </div>
                );
              }
              return (
                <p key={i} className="text-[11px] text-gray-700 leading-relaxed">
                  {trimmed}
                </p>
              );
            })}
          </div>
        </div>
      )}

      {!quality.ok && length > 0 && (
        <p className="text-[10px] text-amber-600 font-bold flex items-center gap-1.5 ml-1">
          <AlertTriangle size={11} /> Customers see this text in the app — add a few bullet points so the scope is unambiguous.
        </p>
      )}
    </div>
  );
};

export default DescriptionField;
