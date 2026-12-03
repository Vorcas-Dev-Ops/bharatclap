"use client";

import React, { useEffect, useMemo, useState } from 'react';
import { apiClient } from '@/config/api';
import { entityId, serviceName } from '@/utils/entity';
import { fileToOptimizedDataUrl } from '@/utils/imageCompressor';
import { catalogImageUrl } from '@/utils/catalogImage';
import Modal from '../common/Modal';
import Button from '../common/Button';
import {
  ArrowDown,
  ArrowUp,
  Eye,
  EyeOff,
  ImageIcon,
  Loader2,
  Plus,
  Save,
  Trash2,
} from 'lucide-react';

/**
 * Authors the content shown on the customer service sheet: the "How it works"
 * walkthrough, "Aftercare tips" and the FAQ.
 *
 * Unlike the related-services rail (which writes on every click), this is
 * draft-then-save: free text is too easy to half-type, and a half-typed step
 * published live would be read by customers straight away. Nothing leaves this
 * modal until Save.
 */

type Tab = 'steps' | 'aftercare' | 'faqs';

interface Row {
  key: string;
  title: string;
  description: string;
  image: string;
  tip: string;
  question: string;
  answer: string;
  is_active: boolean;
}

const TABS: { id: Tab; label: string; hint: string }[] = [
  {
    id: 'steps',
    label: 'How it works',
    hint: 'Numbered steps shown on the sheet, in order. A short line each reads best.',
  },
  {
    id: 'aftercare',
    label: 'Aftercare tips',
    hint: 'Advice the customer sees after booking. Optional headline, then the tip.',
  },
  {
    id: 'faqs',
    label: 'FAQ',
    hint: 'Questions customers ask before booking. Answered in an accordion.',
  },
];

const MAX_ROWS = 20;
const MAX_TITLE = 120;
const MAX_BODY = 1000;

const emptyRow = (): Row => ({
  key: crypto.randomUUID(),
  title: '',
  description: '',
  image: '',
  tip: '',
  question: '',
  answer: '',
  is_active: true,
});

/** One content row as the catalog returns it: every field is optional there. */
interface RawRow {
  id?: string | number;
  title?: string | null;
  description?: string | null;
  image?: string | null;
  tip?: string | null;
  question?: string | null;
  answer?: string | null;
  is_active?: boolean;
}

/** Rows are keyed client-side; the server only ever receives the fields it owns. */
const toRow = (item: RawRow): Row => ({
  key: String(item?.id ?? crypto.randomUUID()),
  title: String(item?.title ?? ''),
  description: String(item?.description ?? ''),
  image: String(item?.image ?? ''),
  tip: String(item?.tip ?? ''),
  question: String(item?.question ?? ''),
  answer: String(item?.answer ?? ''),
  is_active: item?.is_active === undefined ? true : Boolean(item.is_active),
});

const toPayload = (section: Tab, rows: Row[]) =>
  rows.map((row) => {
    if (section === 'steps') {
      return {
        title: row.title,
        description: row.description,
        image: row.image,
        is_active: row.is_active,
      };
    }
    if (section === 'aftercare') {
      return { title: row.title, tip: row.tip, is_active: row.is_active };
    }
    return { question: row.question, answer: row.answer, is_active: row.is_active };
  });

/** Server rows back into client rows, keeping the per-section defaults sane. */
const readSections = (data: Partial<Record<Tab, RawRow[]>> | null): Record<Tab, Row[]> => {
  const next: Record<Tab, Row[]> = { steps: [], aftercare: [], faqs: [] };
  (Object.keys(next) as Tab[]).forEach((section) => {
    next[section] = (Array.isArray(data?.[section]) ? data[section] : []).map(toRow);
  });
  return next;
};

const requiredField = (section: Tab, row: Row): string | null => {
  if (section === 'steps' && !row.title.trim()) return 'Every step needs a title';
  if (section === 'aftercare' && !row.tip.trim()) return 'Every tip needs the tip itself';
  if (section === 'faqs' && (!row.question.trim() || !row.answer.trim())) {
    return 'Every FAQ needs both a question and an answer';
  }
  return null;
};

const textTooLong = (row: Row): boolean =>
  [row.title, row.question].some((v) => v.length > MAX_TITLE) ||
  [row.description, row.tip, row.answer].some((v) => v.length > MAX_BODY);

/** The message the catalog sent with a failed call, or a plain fallback. */
const apiMessage = (error: unknown, fallback: string): string => {
  const data = (error as { response?: { data?: { message?: string } } })?.response?.data;
  return data?.message || fallback;
};

/** Only the fields this editor reads off the row it was opened from. */
interface ContentService {
  id?: string;
  _id?: string;
  service_name?: string;
  name?: string;
}

export default function ServiceContentModal({
  isOpen,
  onClose,
  service,
  onChanged,
}: {
  isOpen: boolean;
  onClose: () => void;
  service: ContentService;
  onChanged?: () => void;
}) {
  const serviceId = entityId(service);
  const mainName = serviceName(service) || 'this service';

  const [tab, setTab] = useState<Tab>('steps');
  const [rows, setRows] = useState<Record<Tab, Row[]>>({ steps: [], aftercare: [], faqs: [] });
  const [saved, setSaved] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen || !serviceId) return;
    let cancelled = false;

    (async () => {
      setLoading(true);
      setError(null);
      setTab('steps');
      try {
        const { data } = await apiClient.get(`/services/${serviceId}/content/admin`);
        if (cancelled) return;
        const next = readSections(data);
        setRows(next);
        setSaved(JSON.stringify(next));
      } catch (error: unknown) {
        if (!cancelled) {
          setError(apiMessage(error, 'Could not load the service content.'));
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();

    return () => { cancelled = true; };
  }, [isOpen, serviceId]);

  const dirty = useMemo(() => JSON.stringify(rows) !== saved, [rows, saved]);

  const activeTab = TABS.find((item) => item.id === tab)!;
  const list = rows[tab];

  const patchRow = (index: number, patch: Partial<Row>) =>
    setRows((prev) => ({
      ...prev,
      [tab]: prev[tab].map((row, position) => (position === index ? { ...row, ...patch } : row)),
    }));

  const addRow = () =>
    setRows((prev) => ({ ...prev, [tab]: [...prev[tab], emptyRow()] }));

  const removeRow = (index: number) =>
    setRows((prev) => ({ ...prev, [tab]: prev[tab].filter((_, position) => position !== index) }));

  const moveRow = (index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= list.length) return;
    setRows((prev) => {
      const next = [...prev[tab]];
      [next[index], next[target]] = [next[target], next[index]];
      return { ...prev, [tab]: next };
    });
  };

  const handleSave = async () => {
    const firstInvalid = list.map((row) => requiredField(tab, row)).find(Boolean);
    if (firstInvalid) {
      setError(firstInvalid);
      return;
    }
    if (list.some(textTooLong)) {
      setError(
        `Keep titles under ${MAX_TITLE} and body text under ${MAX_BODY} characters.`
      );
      return;
    }

    setSaving(true);
    setError(null);
    try {
      const body: Record<Tab, ReturnType<typeof toPayload>> = { steps: [], aftercare: [], faqs: [] };
      (Object.keys(rows) as Tab[]).forEach((section) => {
        body[section] = toPayload(section, rows[section]);
      });
      const { data } = await apiClient.put(`/services/${serviceId}/content/admin`, body);
      const next = readSections(data);
      setRows(next);
      setSaved(JSON.stringify(next));
      onChanged?.();
    } catch (error: unknown) {
      setError(apiMessage(error, 'That content could not be saved.'));
    } finally {
      setSaving(false);
    }
  };

  const inputClass =
    'w-full rounded-xl border border-gray-100 bg-white px-3 py-2 text-[12px] font-semibold text-gray-800 placeholder:text-gray-300 focus:outline-none focus:ring-4 focus:ring-blue-500/10 focus:border-blue-200';

  const counts: Record<Tab, number> = {
    steps: rows.steps.filter((row) => row.is_active).length,
    aftercare: rows.aftercare.filter((row) => row.is_active).length,
    faqs: rows.faqs.filter((row) => row.is_active).length,
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Service content"
      size="xl"
      footer={
        <>
          <span className="mr-auto text-[11px] font-bold text-gray-500">
            {dirty ? 'Unsaved changes' : 'Everything saved'}
          </span>
          <Button variant="secondary" size="sm" onClick={onClose}>
            Close
          </Button>
          <Button variant="primary" size="sm" onClick={handleSave} disabled={!dirty || saving}>
            {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />}
            Save
          </Button>
        </>
      }
    >
      <div className="space-y-5">
        <div className="rounded-2xl bg-blue-50/70 border border-blue-100 px-4 py-3">
          <p className="text-[10px] font-black uppercase tracking-widest text-blue-500">Sheet for</p>
          <p className="text-sm font-black text-gray-900 mt-0.5">{mainName}</p>
          <p className="text-[11px] font-medium text-gray-500 mt-1">
            Sections with no visible rows stay hidden on the customer sheet, so you can publish
            one part at a time. The plans themselves come from this service&apos;s sub-services.
          </p>
        </div>

        {/* Tabs */}
        <div className="flex gap-2 border-b border-gray-100">
          {TABS.map((item) => (
            <button type="button"
              key={item.id}
              onClick={() => setTab(item.id)}
              className={`px-3 py-2 text-[11px] font-black uppercase tracking-wider border-b-2 -mb-px transition-colors ${
                tab === item.id
                  ? 'border-blue-600 text-blue-700'
                  : 'border-transparent text-gray-400 hover:text-gray-600'
              }`}
            >
              {item.label}
              <span className="ml-1.5 font-bold normal-case tracking-normal text-gray-300">
                {counts[item.id]}
              </span>
            </button>
          ))}
        </div>

        {loading ? (
          <div className="flex items-center justify-center py-12 text-gray-400">
            <Loader2 size={18} className="animate-spin mr-2" /> Loading content
          </div>
        ) : (
          <>
            <p className="text-[11px] font-medium text-gray-500 -mt-2">{activeTab.hint}</p>

            {error && (
              <div className="rounded-xl border border-red-100 bg-red-50 px-4 py-3 text-[11px] font-bold text-red-600">
                {error}
              </div>
            )}

            {list.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-gray-200 bg-gray-50/60 px-4 py-8 text-center">
                <p className="text-xs font-black text-gray-600">Nothing written yet</p>
                <p className="text-[11px] font-medium text-gray-400">
                  This section is hidden on the sheet until you add a row.
                </p>
              </div>
            ) : (
              <ul className="space-y-3">
                {list.map((row, index) => (
                  <li key={row.key} className="rounded-2xl border border-gray-100 bg-white p-3">
                    <div className="flex items-start gap-3">
                      <span className="mt-2 w-5 shrink-0 text-center text-[11px] font-black text-gray-300">
                        {index + 1}
                      </span>

                      <div className="min-w-0 flex-1 space-y-2">
                        {tab === 'steps' && (
                          <>
                            <input aria-label="Step title"
                              value={row.title}
                              onChange={(event) => patchRow(index, { title: event.target.value })}
                              placeholder="Step title"
                              className={inputClass}
                            />
                            <textarea
                              value={row.description}
                              onChange={(event) =>
                                patchRow(index, { description: event.target.value })
                              }
                              placeholder="One or two lines explaining the step"
                              rows={2}
                              className={`${inputClass} resize-y`}
                            />
                            <StepImage
                              value={row.image}
                              onChange={(image) => patchRow(index, { image })}
                            />
                          </>
                        )}

                        {tab === 'aftercare' && (
                          <>
                            <input aria-label="Headline (optional)"
                              value={row.title}
                              onChange={(event) => patchRow(index, { title: event.target.value })}
                              placeholder="Headline (optional)"
                              className={inputClass}
                            />
                            <textarea
                              value={row.tip}
                              onChange={(event) => patchRow(index, { tip: event.target.value })}
                              placeholder="The tip the customer reads"
                              rows={2}
                              className={`${inputClass} resize-y`}
                            />
                          </>
                        )}

                        {tab === 'faqs' && (
                          <>
                            <input aria-label="Question"
                              value={row.question}
                              onChange={(event) =>
                                patchRow(index, { question: event.target.value })
                              }
                              placeholder="Question"
                              className={inputClass}
                            />
                            <textarea
                              value={row.answer}
                              onChange={(event) => patchRow(index, { answer: event.target.value })}
                              placeholder="Answer"
                              rows={2}
                              className={`${inputClass} resize-y`}
                            />
                          </>
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        <button type="button"
                          onClick={() => moveRow(index, -1)}
                          disabled={index === 0}
                          className="p-1.5 rounded-lg text-gray-400 hover:bg-gray-100 hover:text-gray-700 disabled:opacity-30 disabled:hover:bg-transparent"
                          title="Move up"
                        >
                          <ArrowUp size={14} />
                        </button>
                        <button type="button"
                          onClick={() => moveRow(index, 1)}
                          disabled={index === list.length - 1}
                          className="p-1.5 rounded-lg text-gray-400 hover:bg-gray-100 hover:text-gray-700 disabled:opacity-30 disabled:hover:bg-transparent"
                          title="Move down"
                        >
                          <ArrowDown size={14} />
                        </button>
                        <button type="button"
                          onClick={() => patchRow(index, { is_active: !row.is_active })}
                          className={`p-1.5 rounded-lg transition-colors ${
                            row.is_active
                              ? 'text-emerald-600 hover:bg-emerald-50'
                              : 'text-gray-400 hover:bg-gray-100'
                          }`}
                          title={row.is_active ? 'Hide from customers' : 'Hidden — show to customers'}
                        >
                          {row.is_active ? <Eye size={14} /> : <EyeOff size={14} />}
                        </button>
                        <button type="button"
                          onClick={() => removeRow(index)}
                          className="p-1.5 rounded-lg text-gray-400 hover:bg-red-50 hover:text-red-500"
                          title="Remove"
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}

            <button type="button"
              onClick={addRow}
              disabled={list.length >= MAX_ROWS}
              className="flex items-center gap-1.5 rounded-xl border border-dashed border-gray-200 px-3 py-2 text-[11px] font-black uppercase tracking-wider text-gray-500 hover:border-blue-200 hover:text-blue-600 disabled:opacity-40"
            >
              <Plus size={14} /> Add {activeTab.id === 'faqs' ? 'question' : 'row'}
            </button>
          </>
        )}
      </div>
    </Modal>
  );
}

/** Thumbnail plus a file picker; the server stores the upload and returns a path. */
function StepImage({ value, onChange }: { value: string; onChange: (image: string) => void }) {
  const [busy, setBusy] = useState(false);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const src = catalogImageUrl(value || '');

  return (
    <div className="flex items-center gap-2">
      <div className="h-11 w-11 shrink-0 overflow-hidden rounded-lg border border-gray-100 bg-gray-50 flex items-center justify-center text-gray-300">
        {src ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={src} alt="" className="h-full w-full object-cover" />
        ) : (
          <ImageIcon size={16} />
        )}
      </div>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={async (event) => {
          const file = event.target.files?.[0];
          if (!file) return;
          setBusy(true);
          try {
            onChange(await fileToOptimizedDataUrl(file, 800, 800, 0.8));
          } finally {
            setBusy(false);
            event.target.value = '';
          }
        }}
      />
      <button
        type="button"
        onClick={() => inputRef.current?.click()}
        disabled={busy}
        className="flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[10px] font-black uppercase tracking-wider text-gray-500 hover:bg-gray-100 disabled:opacity-50"
      >
        {busy ? <Loader2 size={12} className="animate-spin" /> : <Plus size={12} />}
        {value ? 'Replace photo' : 'Add photo'}
      </button>
      {value && (
        <button
          type="button"
          onClick={() => onChange('')}
          className="rounded-lg p-1.5 text-gray-400 hover:bg-red-50 hover:text-red-500"
          title="Remove photo"
        >
          <Trash2 size={12} />
        </button>
      )}
      <p className="ml-auto text-[10px] font-medium text-gray-400">Optional</p>
    </div>
  );
}
