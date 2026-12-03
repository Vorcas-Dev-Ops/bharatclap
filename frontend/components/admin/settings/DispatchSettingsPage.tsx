"use client";

import React, { useState, useEffect } from 'react';
import {
  Sliders, Save, CheckCircle2, ShieldAlert, Navigation, Star,
  Sparkles, Scale, Clock, Target, Edit3, X, Lock, ThumbsUp,
  MessageSquare, Activity
} from 'lucide-react';
import { API_URL } from '@/config/api';
import { authFetch } from '@/utils/authFetch';

type EnforcementState = 'ACTIVE' | 'PAUSED';

/** Extracts a readable message from an unknown throwable. */
const errorText = (err: unknown): string => {
  if (err instanceof Error) return err.message;
  if (typeof err === 'object' && err !== null && 'message' in err) {
    const message = (err as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  return String(err);
};

interface EnforcementAuditRow {
  id: string;
  setting_key: string;
  old_value: unknown;
  new_value: unknown;
  action: string;
  performed_by: string | null;
  performed_by_email: string | null;
  reason: string | null;
  created_at: string;
}

/** One band of the New Partner Boost. */
interface NewPartnerBoostBand {
  minReviews: number;
  maxReviews: number;
  points: number;
}

/** The documented default bands: 0-4 → +8, 5-9 → +5, 10-19 → +2, 20+ → none. */
const DEFAULT_BOOST_BANDS: NewPartnerBoostBand[] = [
  { minReviews: 0, maxReviews: 4, points: 8 },
  { minReviews: 5, maxReviews: 9, points: 5 },
  { minReviews: 10, maxReviews: 19, points: 2 },
];

/**
 * Reads the New Partner Boost config off the server payload.
 *
 * The server normalises the stored config, but a settings row written before
 * the key existed (or by a hand-edited row) can still be missing or malformed,
 * so the panel falls back to the documented defaults instead of rendering
 * `undefined` bands.
 */
const parseBoostBands = (raw: any): NewPartnerBoostBand[] => {
  if (!raw || !Array.isArray(raw.bands)) return DEFAULT_BOOST_BANDS.map(b => ({ ...b }));
  const bands: NewPartnerBoostBand[] = (raw.bands as any[])
    .map((b: any) => ({
      minReviews: Number(b?.minReviews),
      maxReviews: Number(b?.maxReviews),
      points: Number(b?.points),
    }))
    .filter(
      (b: NewPartnerBoostBand) =>
        Number.isFinite(b.minReviews) && Number.isFinite(b.maxReviews) && Number.isFinite(b.points)
    );
  return bands.length > 0 ? bands : DEFAULT_BOOST_BANDS.map(b => ({ ...b }));
};

const formatAuditDate = (value: string) =>
  new Date(value).toLocaleString('en-IN', {
    day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  });

const DispatchSettingsPage: React.FC = () => {
  const [settings, setSettings] = useState({
    // ── The D12 weight set (they sum to 100) ───────────────────────────
    distanceWeight: 30,
    ratingWeight: 25,
    acceptanceRateWeight: 20,
    loadBalancingWeight: 10,
    reviewVolumeWeight: 5,
    recencyWeight: 5,
    priorityPackageWeight: 5,
    // ── The daily booking quota (IST calendar day) ────────────────────
    dailyBookingLimit: 5,
    // ── The ranking kill switch (D13) ─────────────────────────────────
    dispatchRankingEnabled: true,
    // ── The Bayesian priors ───────────────────────────────────────────
    ratingPriorMean: 4,
    ratingPriorStrength: 10,
    acceptancePriorRate: 0.7,
    acceptancePriorStrength: 10,
    maxConcurrentJobs: 3,
    responseTimeoutSeconds: 600,
    dispatchRadiusMeters: 10000,
    // ── The New Partner Boost ───────────────────────────────────────────
    newPartnerBoost: {
      enabled: true,
      bands: DEFAULT_BOOST_BANDS.map(b => ({ ...b })),
    },
  });

  const [savedSettings, setSavedSettings] = useState(settings);
  const [isEditing, setIsEditing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState({ type: '', text: '' });

  // Subscription eligibility enforcement (Pause / Resume)
  const [enforcementState, setEnforcementState] = useState<EnforcementState>('ACTIVE');
  const [enforcementUpdatedAt, setEnforcementUpdatedAt] = useState<string | null>(null);
  const [enforcementChanges, setEnforcementChanges] = useState<EnforcementAuditRow[]>([]);
  const [enforcementReason, setEnforcementReason] = useState('');
  const [enforcementSaving, setEnforcementSaving] = useState(false);
  const [enforcementMessage, setEnforcementMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const fetchDispatchSettings = async () => {
    try {
      setLoading(true);
      const res = await authFetch(`${API_URL}/providers/admin/dispatch-settings`);
      if (res && res.ok) {
        const data = await res.json();
        const loaded = {
          distanceWeight: data.distanceWeight ?? 30,
          ratingWeight: data.ratingWeight ?? 25,
          acceptanceRateWeight: data.acceptanceRateWeight ?? 20,
          loadBalancingWeight: data.loadBalancingWeight ?? 10,
          reviewVolumeWeight: data.reviewVolumeWeight ?? 5,
          recencyWeight: data.recencyWeight ?? 5,
          priorityPackageWeight: data.priorityPackageWeight ?? 5,
          dailyBookingLimit: data.dailyBookingLimit ?? 5,
          dispatchRankingEnabled: data.dispatchRankingEnabled !== false,
          ratingPriorMean: data.ratingPriorMean ?? 4,
          ratingPriorStrength: data.ratingPriorStrength ?? 10,
          acceptancePriorRate: data.acceptancePriorRate ?? 0.7,
          acceptancePriorStrength: data.acceptancePriorStrength ?? 10,
          maxConcurrentJobs: data.maxConcurrentJobs ?? 3,
          responseTimeoutSeconds: data.responseTimeoutSeconds ?? 600,
          dispatchRadiusMeters: data.dispatchRadiusMeters ?? 10000,
          // ── The New Partner Boost ───────────────────────────────────────
          newPartnerBoost: {
            enabled: data.newPartnerBoost?.enabled !== false,
            bands: parseBoostBands(data.newPartnerBoost),
          },
        };
        setSettings(loaded);
        setSavedSettings(loaded);
      }
    } catch (err) {
      console.warn('[DispatchSettingsPage] Notice loading settings:', errorText(err));
    } finally {
      setLoading(false);
    }
  };

  const fetchEnforcement = async () => {
    try {
      const res = await authFetch(`${API_URL}/providers/admin/subscription-enforcement`);
      if (res && res.ok) {
        const data = await res.json();
        setEnforcementState(data.state === 'PAUSED' ? 'PAUSED' : 'ACTIVE');
        setEnforcementUpdatedAt(data.updatedAt ?? null);
        setEnforcementChanges(Array.isArray(data.recentChanges) ? data.recentChanges : []);
      }
    } catch (err) {
      console.warn('[DispatchSettingsPage] Notice loading enforcement state:', errorText(err));
    }
  };

  useEffect(() => {
    fetchDispatchSettings();
    fetchEnforcement();
  }, []);

  const handleSave = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setSaving(true);
    setMessage({ type: '', text: '' });

    try {
      const res = await authFetch(`${API_URL}/providers/admin/dispatch-settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      });
      if (!res.ok) {
        const errorData = await res.json().catch(() => ({}));
        throw new Error(errorData.message || 'Failed to save dispatch settings');
      }
      setSavedSettings(settings);
      setIsEditing(false);
      setMessage({ type: 'success', text: 'Dispatch & Load Balancing settings updated successfully!' });
    } catch (err) {
      setMessage({ type: 'error', text: errorText(err) || 'Failed to save dispatch settings' });
    } finally {
      setSaving(false);
    }
  };

  const handleCancel = () => {
    setSettings(savedSettings);
    setIsEditing(false);
    setMessage({ type: '', text: '' });
  };

  /**
   * Pause / Resume subscription eligibility enforcement.
   *
   * Pausing only skips the "insufficient wallet balance / lead-fee eligibility"
   * gate. Wallet accounting keeps running and account-level freezes stay
   * enforced. Every change is recorded in the server-side audit trail.
   */
  const handleEnforcementChange = async (nextState: EnforcementState) => {
    if (enforcementSaving || nextState === enforcementState) return;
    setEnforcementSaving(true);
    setEnforcementMessage(null);
    try {
      const res = await authFetch(`${API_URL}/providers/admin/subscription-enforcement`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ state: nextState, reason: enforcementReason.trim() || undefined }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.message || 'Failed to update subscription eligibility enforcement');
      }
      setEnforcementState(nextState);
      setEnforcementReason('');
      setEnforcementMessage({
        type: 'success',
        text: nextState === 'PAUSED'
          ? 'Enforcement PAUSED — partners who cannot cover the lead fee will be offered jobs again.'
          : 'Enforcement RESUMED — wallet eligibility is enforced again.',
      });
      await fetchEnforcement();
    } catch (err) {
      setEnforcementMessage({
        type: 'error',
        text: errorText(err) || 'Failed to update subscription eligibility enforcement',
      });
    } finally {
      setEnforcementSaving(false);
    }
  };

  const totalWeight =
    settings.distanceWeight +
    settings.ratingWeight +
    settings.acceptanceRateWeight +
    settings.loadBalancingWeight +
    settings.reviewVolumeWeight +
    settings.recencyWeight +
    settings.priorityPackageWeight;

  return (
    <div className="space-y-8 animate-in fade-in slide-in-from-bottom-4 duration-700 pb-12 w-full">
      {/* Top Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-3 mb-1">
            <div className="p-3 bg-gradient-to-br from-blue-600 to-indigo-700 rounded-2xl text-white shadow-md">
              <Sliders size={22} />
            </div>
            <div>
              <div className="flex items-center gap-3">
                <h1 className="text-3xl font-black text-gray-900 tracking-tight">Dispatch & Load<span className="text-blue-600"> Balancing Rules</span></h1>
                <span className={`px-2.5 py-1 rounded-xl text-[10px] font-black uppercase tracking-wider flex items-center gap-1.5 ${
                  isEditing ? 'bg-blue-100 text-blue-700 border border-blue-200 animate-pulse' : 'bg-gray-100 text-gray-600 border border-gray-200'
                }`}>
                  {isEditing ? <Edit3 size={12} /> : <Lock size={12} />}
                  {isEditing ? 'Editing Mode' : 'Read-Only'}
                </span>
              </div>
              <p className="text-xs text-gray-500 font-medium mt-0.5">Fine-tune dynamic weighted dispatch scoring, load balancing weights, and concurrency limits.</p>
            </div>
          </div>
        </div>

        {/* Action Header Buttons */}
        {!isEditing ? (
          <button
            type="button"
            onClick={() => {
              setIsEditing(true);
              setMessage({ type: '', text: '' });
            }}
            className="px-6 py-3 bg-blue-600 hover:bg-blue-700 text-white font-black text-xs rounded-2xl shadow-md hover:shadow-blue-500/20 transition-all flex items-center gap-2 uppercase tracking-wider self-start md:self-auto cursor-pointer"
          >
            <Edit3 size={16} />
            Edit Settings
          </button>
        ) : (
          <div className="flex items-center gap-2 self-start md:self-auto">
            <button
              type="button"
              onClick={handleCancel}
              disabled={saving}
              className="px-4 py-3 bg-gray-100 hover:bg-gray-200 text-gray-700 font-bold text-xs rounded-2xl transition-all flex items-center gap-2 uppercase tracking-wider disabled:opacity-50 cursor-pointer"
            >
              <X size={16} />
              Cancel
            </button>
            <button
              type="button"
              onClick={() => handleSave()}
              disabled={saving}
              className="px-6 py-3 bg-emerald-600 hover:bg-emerald-700 text-white font-black text-xs rounded-2xl shadow-md hover:shadow-emerald-500/20 transition-all flex items-center gap-2 uppercase tracking-wider disabled:opacity-50 cursor-pointer"
            >
              {saving ? <span className="animate-spin w-4 h-4 border-2 border-white border-t-transparent rounded-full" /> : <Save size={16} />}
              Save Changes
            </button>
          </div>
        )}
      </div>

      {message.text && (
        <div className={`p-4 rounded-2xl text-xs font-bold flex items-center gap-2 border ${
          message.type === 'success' ? 'bg-emerald-50 text-emerald-700 border-emerald-200' : 'bg-red-50 text-red-700 border-red-200'
        }`}>
          {message.type === 'success' ? <CheckCircle2 size={16} /> : <ShieldAlert size={16} />}
          <span>{message.text}</span>
        </div>
      )}

      {loading ? (
        <div className="p-12 text-center text-gray-400 font-medium bg-white rounded-3xl border border-gray-100">Loading dispatch configuration...</div>
      ) : (
        <form onSubmit={handleSave} className="space-y-6">
          {/* Subscription Eligibility Enforcement Card */}
          <div className="bg-white rounded-3xl border border-gray-100 shadow-sm p-6 space-y-5">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-gray-100 pb-4">
              <div>
                <h2 className="text-lg font-black text-gray-900 tracking-tight flex items-center gap-2">
                  <ShieldAlert className={enforcementState === 'PAUSED' ? 'text-amber-600' : 'text-emerald-600'} size={20} />
                  <span>Subscription Eligibility Enforcement</span>
                </h2>
                <p className="text-xs text-gray-500 font-medium mt-1">
                  When paused, partners whose wallet cannot cover the lead fee are offered jobs again.
                  Wallet accounting keeps running and account-level freezes stay enforced.
                </p>
              </div>
              <span className={`px-3 py-1 rounded-xl text-[10px] font-black uppercase tracking-wider self-start ${
                enforcementState === 'PAUSED'
                  ? 'bg-amber-50 text-amber-700 border border-amber-200'
                  : 'bg-emerald-50 text-emerald-700 border border-emerald-200'
              }`}>
                {enforcementState === 'PAUSED' ? 'Paused' : 'Active'}
              </span>
            </div>

            {enforcementMessage && (
              <div className={`p-3 rounded-2xl text-[11px] font-bold flex items-center gap-2 border ${
                enforcementMessage.type === 'success'
                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                  : 'bg-red-50 text-red-700 border-red-200'
              }`}>
                {enforcementMessage.type === 'success' ? <CheckCircle2 size={14} /> : <ShieldAlert size={14} />}
                <span>{enforcementMessage.text}</span>
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
              <div>
                <label className="block text-[10px] font-black uppercase tracking-wider text-gray-600 mb-1">
                  Reason for the audit trail (optional)
                </label>
                <textarea
                  value={enforcementReason}
                  onChange={e => setEnforcementReason(e.target.value)}
                  rows={2}
                  disabled={enforcementSaving}
                  placeholder="Why is enforcement being paused or resumed?"
                  className="w-full px-3.5 py-2.5 bg-gray-50 border border-gray-200 rounded-xl text-xs font-bold text-gray-800 focus:outline-none focus:border-blue-500 focus:bg-white disabled:bg-gray-100/80 disabled:text-gray-500 disabled:cursor-not-allowed transition-all"
                />
                {enforcementUpdatedAt && (
                  <p className="text-[10px] text-gray-400 font-medium mt-1.5">
                    Last changed {formatAuditDate(enforcementUpdatedAt)}
                  </p>
                )}
              </div>

              <div className="flex flex-col justify-end gap-2">
                <button
                  type="button"
                  onClick={() => handleEnforcementChange('PAUSED')}
                  disabled={enforcementSaving || enforcementState === 'PAUSED'}
                  className="px-4 py-2.5 bg-amber-500 hover:bg-amber-600 text-white font-black text-[10px] rounded-xl shadow-sm transition-all flex items-center justify-center gap-2 uppercase tracking-wider disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {enforcementSaving
                    ? <span className="animate-spin w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full" />
                    : <ShieldAlert size={14} />}
                  Pause enforcement
                </button>
                <button
                  type="button"
                  onClick={() => handleEnforcementChange('ACTIVE')}
                  disabled={enforcementSaving || enforcementState === 'ACTIVE'}
                  className="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white font-black text-[10px] rounded-xl shadow-sm transition-all flex items-center justify-center gap-2 uppercase tracking-wider disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {enforcementSaving
                    ? <span className="animate-spin w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full" />
                    : <CheckCircle2 size={14} />}
                  Resume enforcement
                </button>
              </div>
            </div>

            {enforcementChanges.length > 0 && (
              <div className="border-t border-gray-100 pt-4">
                <p className="text-[10px] font-black uppercase tracking-wider text-gray-500 mb-2">Recent changes</p>
                <ul className="space-y-1.5">
                  {enforcementChanges.slice(0, 5).map((row) => (
                    <li key={row.id} className="text-[10px] text-gray-500 flex items-center gap-2 flex-wrap">
                      <span className="font-black text-gray-700">
                        {row.action === 'SUBSCRIPTION_ENFORCEMENT_PAUSED' ? 'Paused' : 'Resumed'}
                      </span>
                      <span>by {row.performed_by_email || row.performed_by || 'admin'}</span>
                      <span>· {formatAuditDate(row.created_at)}</span>
                      {row.reason && <span className="italic text-gray-400">· {row.reason}</span>}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          {/* Dispatch Scoring Weights Card */}
          <div className="bg-white rounded-3xl border border-gray-100 shadow-sm p-6 space-y-6">
            <div className="flex items-center justify-between border-b border-gray-100 pb-4">
              <div>
                <h2 className="text-lg font-black text-gray-900 tracking-tight flex items-center gap-2">
                  <Scale className="text-indigo-600" size={20} />
                  <span>Weighted Dispatch Score Formula</span>
                </h2>
                <p className="text-xs text-gray-500 font-medium">Calculates candidate match score to distribute customer jobs fairly while rewarding priority packages.</p>
              </div>

              <div className={`px-3 py-1 rounded-xl text-xs font-black uppercase tracking-wider ${
                totalWeight === 100 ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-amber-50 text-amber-700 border border-amber-200'
              }`}>
                Total Weight: {totalWeight}%
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              {/* Distance Weight Slider */}
              <div className={`p-4 rounded-2xl border transition-all space-y-3 ${isEditing ? 'bg-gray-50/70 border-gray-200' : 'bg-gray-50/40 border-gray-100'}`}>
                <div className="flex items-center justify-between">
                  <span className="text-xs font-black text-gray-900 flex items-center gap-2">
                    <Navigation size={14} className="text-blue-500" /> Proximity Distance Weight
                  </span>
                  <span className="text-xs font-black text-blue-600 bg-blue-50 px-2 py-0.5 rounded-lg">{settings.distanceWeight}%</span>
                </div>
                <div className="relative w-full h-3 flex items-center">
                  <div className="absolute inset-x-0 h-2 bg-gray-200/80 rounded-full overflow-hidden pointer-events-none">
                    <div
                      className="h-full rounded-full transition-all duration-150 bg-gradient-to-r from-blue-500 to-blue-600"
                      style={{ width: `${Math.min(100, Math.max(0, settings.distanceWeight))}%` }}
                    />
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="100"
                    disabled={!isEditing}
                    value={settings.distanceWeight}
                    onChange={e => setSettings({ ...settings, distanceWeight: Number(e.target.value) })}
                    className={`relative w-full h-3 appearance-none bg-transparent focus:outline-none z-10 ${
                      !isEditing ? 'cursor-not-allowed opacity-0' : 'cursor-pointer accent-blue-600'
                    }`}
                  />
                </div>
                <p className="text-[10px] text-gray-400 font-medium">Higher weight prioritizes experts closest to customer location.</p>
              </div>

              {/* Rating Weight Slider */}
              <div className={`p-4 rounded-2xl border transition-all space-y-3 ${isEditing ? 'bg-gray-50/70 border-gray-200' : 'bg-gray-50/40 border-gray-100'}`}>
                <div className="flex items-center justify-between">
                  <span className="text-xs font-black text-gray-900 flex items-center gap-2">
                    <Star size={14} className="text-amber-500 fill-amber-500" /> Rating Weight
                  </span>
                  <span className="text-xs font-black text-amber-600 bg-amber-50 px-2 py-0.5 rounded-lg">{settings.ratingWeight}%</span>
                </div>
                <div className="relative w-full h-3 flex items-center">
                  <div className="absolute inset-x-0 h-2 bg-gray-200/80 rounded-full overflow-hidden pointer-events-none">
                    <div
                      className="h-full rounded-full transition-all duration-150 bg-gradient-to-r from-amber-400 to-amber-500"
                      style={{ width: `${Math.min(100, Math.max(0, settings.ratingWeight))}%` }}
                    />
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="100"
                    disabled={!isEditing}
                    value={settings.ratingWeight}
                    onChange={e => setSettings({ ...settings, ratingWeight: Number(e.target.value) })}
                    className={`relative w-full h-3 appearance-none bg-transparent focus:outline-none z-10 ${
                      !isEditing ? 'cursor-not-allowed opacity-0' : 'cursor-pointer accent-amber-500'
                    }`}
                  />
                </div>
                <p className="text-[10px] text-gray-400 font-medium">Rewards top customer rated providers.</p>
              </div>

              {/* Acceptance Rate Weight Slider */}
              <div className={`p-4 rounded-2xl border transition-all space-y-3 ${isEditing ? 'bg-gray-50/70 border-gray-200' : 'bg-gray-50/40 border-gray-100'}`}>
                <div className="flex items-center justify-between">
                  <span className="text-xs font-black text-gray-900 flex items-center gap-2">
                    <ThumbsUp size={14} className="text-teal-500" /> Acceptance Rate Weight
                  </span>
                  <span className="text-xs font-black text-teal-600 bg-teal-50 px-2 py-0.5 rounded-lg">{settings.acceptanceRateWeight}%</span>
                </div>
                <div className="relative w-full h-3 flex items-center">
                  <div className="absolute inset-x-0 h-2 bg-gray-200/80 rounded-full overflow-hidden pointer-events-none">
                    <div
                      className="h-full rounded-full transition-all duration-150 bg-gradient-to-r from-teal-500 to-teal-600"
                      style={{ width: `${Math.min(100, Math.max(0, settings.acceptanceRateWeight))}%` }}
                    />
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="100"
                    disabled={!isEditing}
                    value={settings.acceptanceRateWeight}
                    onChange={e => setSettings({ ...settings, acceptanceRateWeight: Number(e.target.value) })}
                    className={`relative w-full h-3 appearance-none bg-transparent focus:outline-none z-10 ${
                      !isEditing ? 'cursor-not-allowed opacity-0' : 'cursor-pointer accent-teal-600'
                    }`}
                  />
                </div>
                <p className="text-[10px] text-gray-400 font-medium">
                  Bayesian-shrunk acceptance rate over the last 30 days — a partner who reliably accepts rises.
                </p>
              </div>

              {/* Priority Package Boost Slider */}
              <div className={`p-4 rounded-2xl border transition-all space-y-3 ${isEditing ? 'bg-gray-50/70 border-gray-200' : 'bg-gray-50/40 border-gray-100'}`}>
                <div className="flex items-center justify-between">
                  <span className="text-xs font-black text-gray-900 flex items-center gap-2">
                    <Sparkles size={14} className="text-purple-500" /> Priority Package Boost Weight
                  </span>
                  <span className="text-xs font-black text-purple-600 bg-purple-50 px-2 py-0.5 rounded-lg">{settings.priorityPackageWeight}%</span>
                </div>
                <div className="relative w-full h-3 flex items-center">
                  <div className="absolute inset-x-0 h-2 bg-gray-200/80 rounded-full overflow-hidden pointer-events-none">
                    <div
                      className="h-full rounded-full transition-all duration-150 bg-gradient-to-r from-purple-500 to-purple-600"
                      style={{ width: `${Math.min(100, Math.max(0, settings.priorityPackageWeight))}%` }}
                    />
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="100"
                    disabled={!isEditing}
                    value={settings.priorityPackageWeight}
                    onChange={e => setSettings({ ...settings, priorityPackageWeight: Number(e.target.value) })}
                    className={`relative w-full h-3 appearance-none bg-transparent focus:outline-none z-10 ${
                      !isEditing ? 'cursor-not-allowed opacity-0' : 'cursor-pointer accent-purple-600'
                    }`}
                  />
                </div>
                <p className="text-[10px] text-gray-400 font-medium">Gives advantage to providers with active Priority Lead Packages.</p>
              </div>

              {/* Load Balancing Workload Slider */}
              <div className={`p-4 rounded-2xl border transition-all space-y-3 ${isEditing ? 'bg-gray-50/70 border-gray-200' : 'bg-gray-50/40 border-gray-100'}`}>
                <div className="flex items-center justify-between">
                  <span className="text-xs font-black text-gray-900 flex items-center gap-2">
                    <Scale size={14} className="text-emerald-500" /> Load Balancing (Least Jobs Today)
                  </span>
                  <span className="text-xs font-black text-emerald-600 bg-emerald-50 px-2 py-0.5 rounded-lg">{settings.loadBalancingWeight}%</span>
                </div>
                <div className="relative w-full h-3 flex items-center">
                  <div className="absolute inset-x-0 h-2 bg-gray-200/80 rounded-full overflow-hidden pointer-events-none">
                    <div
                      className="h-full rounded-full transition-all duration-150 bg-gradient-to-r from-emerald-500 to-emerald-600"
                      style={{ width: `${Math.min(100, Math.max(0, settings.loadBalancingWeight))}%` }}
                    />
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="100"
                    disabled={!isEditing}
                    value={settings.loadBalancingWeight}
                    onChange={e => setSettings({ ...settings, loadBalancingWeight: Number(e.target.value) })}
                    className={`relative w-full h-3 appearance-none bg-transparent focus:outline-none z-10 ${
                      !isEditing ? 'cursor-not-allowed opacity-0' : 'cursor-pointer accent-emerald-600'
                    }`}
                  />
                </div>
                <p className="text-[10px] text-gray-400 font-medium">Prevents provider overloading by prioritizing experts with fewer jobs today.</p>
              </div>

              {/* Review Volume Weight Slider */}
              <div className={`p-4 rounded-2xl border transition-all space-y-3 ${isEditing ? 'bg-gray-50/70 border-gray-200' : 'bg-gray-50/40 border-gray-100'}`}>
                <div className="flex items-center justify-between">
                  <span className="text-xs font-black text-gray-900 flex items-center gap-2">
                    <MessageSquare size={14} className="text-cyan-500" /> Genuine Review Volume Weight
                  </span>
                  <span className="text-xs font-black text-cyan-700 bg-cyan-50 px-2 py-0.5 rounded-lg">{settings.reviewVolumeWeight}%</span>
                </div>
                <div className="relative w-full h-3 flex items-center">
                  <div className="absolute inset-x-0 h-2 bg-gray-200/80 rounded-full overflow-hidden pointer-events-none">
                    <div
                      className="h-full rounded-full transition-all duration-150 bg-gradient-to-r from-cyan-500 to-cyan-600"
                      style={{ width: `${Math.min(100, Math.max(0, settings.reviewVolumeWeight))}%` }}
                    />
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="100"
                    disabled={!isEditing}
                    value={settings.reviewVolumeWeight}
                    onChange={e => setSettings({ ...settings, reviewVolumeWeight: Number(e.target.value) })}
                    className={`relative w-full h-3 appearance-none bg-transparent focus:outline-none z-10 ${
                      !isEditing ? 'cursor-not-allowed opacity-0' : 'cursor-pointer accent-cyan-600'
                    }`}
                  />
                </div>
                <p className="text-[10px] text-gray-400 font-medium">
                  Log-scaled count of reviews left on completed jobs — 25 reviews count as full marks.
                </p>
              </div>

              {/* Recency Weight Slider */}
              <div className={`p-4 rounded-2xl border transition-all space-y-3 md:col-span-2 ${isEditing ? 'bg-gray-50/70 border-gray-200' : 'bg-gray-50/40 border-gray-100'}`}>
                <div className="flex items-center justify-between">
                  <span className="text-xs font-black text-gray-900 flex items-center gap-2">
                    <Clock size={14} className="text-indigo-500" /> Last Job Recency Weight
                  </span>
                  <span className="text-xs font-black text-indigo-600 bg-indigo-50 px-2 py-0.5 rounded-lg">{settings.recencyWeight}%</span>
                </div>
                <div className="relative w-full h-3 flex items-center">
                  <div className="absolute inset-x-0 h-2 bg-gray-200/80 rounded-full overflow-hidden pointer-events-none">
                    <div
                      className="h-full rounded-full transition-all duration-150 bg-gradient-to-r from-indigo-500 to-indigo-600"
                      style={{ width: `${Math.min(100, Math.max(0, settings.recencyWeight))}%` }}
                    />
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="100"
                    disabled={!isEditing}
                    value={settings.recencyWeight}
                    onChange={e => setSettings({ ...settings, recencyWeight: Number(e.target.value) })}
                    className={`relative w-full h-3 appearance-none bg-transparent focus:outline-none z-10 ${
                      !isEditing ? 'cursor-not-allowed opacity-0' : 'cursor-pointer accent-indigo-600'
                    }`}
                  />
                </div>
                <p className="text-[10px] text-gray-400 font-medium">Increases match score for experts who have waited longer since their last job assignment.</p>
              </div>
            </div>

            {/* The ranking kill switch (D13) */}
            <div className={`flex flex-col md:flex-row md:items-center justify-between gap-3 p-4 rounded-2xl border transition-all ${
              isEditing ? 'bg-gray-50/70 border-gray-200' : 'bg-gray-50/40 border-gray-100'
            }`}>
              <div className="flex items-start gap-3">
                <Activity size={16} className={`mt-0.5 ${settings.dispatchRankingEnabled ? 'text-emerald-600' : 'text-gray-400'}`} />
                <div>
                  <span className="text-xs font-black text-gray-900">Weighted dispatch ranking</span>
                  <p className="text-[10px] text-gray-400 font-medium mt-0.5">
                    When off, dispatch falls back to the distance-only pick. The candidate pool and the eligibility rules
                    are unchanged — only the order is.
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={!isEditing}
                onClick={() => setSettings({ ...settings, dispatchRankingEnabled: !settings.dispatchRankingEnabled })}
                className={`px-4 py-2 rounded-xl text-[10px] font-black uppercase tracking-wider transition-all self-start md:self-auto disabled:cursor-not-allowed disabled:opacity-60 ${
                  settings.dispatchRankingEnabled
                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100'
                    : 'bg-gray-100 text-gray-600 border border-gray-200 hover:bg-gray-200'
                }`}
              >
                {settings.dispatchRankingEnabled ? 'Enabled' : 'Disabled'}
              </button>
            </div>
          </div>

          {/* New Partner Boost Card */}
          <div className="bg-white rounded-3xl border border-gray-100 shadow-sm p-6 space-y-6">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-gray-100 pb-4">
              <div>
                <h2 className="text-lg font-black text-gray-900 tracking-tight flex items-center gap-2">
                  <Sparkles className="text-amber-500" size={20} />
                  <span>New Partner Boost</span>
                </h2>
                <p className="text-xs text-gray-500 font-medium mt-1">
                  A flat bonus inside the dispatch score for partners with few genuine completed-job reviews.
                  It only changes the ORDER of the candidates — KYC, GPS, distance, daily quota, availability and
                  wallet rules are never bypassed.
                </p>
              </div>
              <button
                type="button"
                disabled={!isEditing}
                onClick={() => setSettings({
                  ...settings,
                  newPartnerBoost: { ...settings.newPartnerBoost, enabled: !settings.newPartnerBoost.enabled },
                })}
                className={`px-4 py-2 rounded-xl text-[10px] font-black uppercase tracking-wider transition-all self-start md:self-auto disabled:cursor-not-allowed disabled:opacity-60 ${
                  settings.newPartnerBoost.enabled
                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100'
                    : 'bg-gray-100 text-gray-600 border border-gray-200 hover:bg-gray-200'
                }`}
              >
                {settings.newPartnerBoost.enabled ? 'Enabled' : 'Disabled'}
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {settings.newPartnerBoost.bands.map((band, index) => (
                <div
                  key={`${band.minReviews}-${band.maxReviews}-${index}`}
                  className={`p-4 rounded-2xl border transition-all space-y-2 ${
                    isEditing ? 'bg-gray-50/70 border-gray-200' : 'bg-gray-50/40 border-gray-100'
                  }`}
                >
                  <label className="block text-[10px] font-black uppercase tracking-wider text-gray-600">
                    {band.minReviews}–{band.maxReviews} genuine reviews
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min="0"
                      max="100"
                      disabled={!isEditing}
                      value={band.points}
                      onChange={e => setSettings({
                        ...settings,
                        newPartnerBoost: {
                          ...settings.newPartnerBoost,
                          bands: settings.newPartnerBoost.bands.map((b, i) => (
                            i === index
                              ? { ...b, points: Math.max(0, Number(e.target.value) || 0) }
                              : b
                          )),
                        },
                      })}
                      className="w-full px-3.5 py-2.5 bg-white border border-gray-200 rounded-xl text-xs font-bold text-gray-800 focus:outline-none focus:border-amber-500 focus:bg-white disabled:bg-gray-100/80 disabled:text-gray-500 disabled:border-gray-200 disabled:cursor-not-allowed transition-all"
                    />
                    <span className="text-[10px] font-black text-amber-600 bg-amber-50 px-2 py-1 rounded-lg shrink-0">
                      +{band.points} pts
                    </span>
                  </div>
                </div>
              ))}
            </div>

            <p className="text-[10px] text-gray-400 font-medium">
              20 or more genuine reviews receive no boost. The count only includes reviews for COMPLETED bookings and
              a booking can carry at most one review, so a repeated review can never inflate it.
            </p>
          </div>

          {/* Operational Dispatch Limits & Radius Card */}
          <div className="bg-white rounded-3xl border border-gray-100 shadow-sm p-6 space-y-6">
            <div className="border-b border-gray-100 pb-4">
              <h2 className="text-lg font-black text-gray-900 tracking-tight flex items-center gap-2">
                <Target className="text-blue-600" size={20} />
                <span>Operational Concurrency & Timeout Rules</span>
              </h2>
              <p className="text-xs text-gray-500 font-medium">Set hard operational thresholds for provider workloads and dispatch timeouts.</p>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-[10px] font-black uppercase tracking-wider text-gray-600 mb-1">Max Concurrent Active Jobs</label>
                <input
                  type="number"
                  min="1"
                  max="10"
                  disabled={!isEditing}
                  value={settings.maxConcurrentJobs}
                  onChange={e => setSettings({ ...settings, maxConcurrentJobs: Number(e.target.value) })}
                  className="w-full px-3.5 py-2.5 bg-gray-50 border border-gray-200 rounded-xl text-xs font-bold text-gray-800 focus:outline-none focus:border-blue-500 focus:bg-white disabled:bg-gray-100/80 disabled:text-gray-500 disabled:border-gray-200 disabled:cursor-not-allowed transition-all"
                  required
                />
              </div>

              <div>
                <label className="block text-[10px] font-black uppercase tracking-wider text-gray-600 mb-1">
                  Daily Booking Limit (per partner, IST day)
                </label>
                <input
                  type="number"
                  min="1"
                  max="50"
                  disabled={!isEditing}
                  value={settings.dailyBookingLimit}
                  onChange={e => setSettings({ ...settings, dailyBookingLimit: Number(e.target.value) })}
                  className="w-full px-3.5 py-2.5 bg-gray-50 border border-gray-200 rounded-xl text-xs font-bold text-gray-800 focus:outline-none focus:border-blue-500 focus:bg-white disabled:bg-gray-100/80 disabled:text-gray-500 disabled:border-gray-200 disabled:cursor-not-allowed transition-all"
                  required
                />
                <p className="text-[10px] text-gray-400 font-medium mt-1.5">
                  Counts bookings <span className="font-bold">assigned</span> today — a booking that is later cancelled
                  still counts. The day resets at midnight IST.
                </p>
              </div>

              <div>
                <label className="block text-[10px] font-black uppercase tracking-wider text-gray-600 mb-1">Response Timeout (Seconds)</label>
                <input
                  type="number"
                  min="30"
                  max="3600"
                  disabled={!isEditing}
                  value={settings.responseTimeoutSeconds}
                  onChange={e => setSettings({ ...settings, responseTimeoutSeconds: Number(e.target.value) })}
                  className="w-full px-3.5 py-2.5 bg-gray-50 border border-gray-200 rounded-xl text-xs font-bold text-gray-800 focus:outline-none focus:border-blue-500 focus:bg-white disabled:bg-gray-100/80 disabled:text-gray-500 disabled:border-gray-200 disabled:cursor-not-allowed transition-all"
                  required
                />
              </div>

              <div>
                <label className="block text-[10px] font-black uppercase tracking-wider text-gray-600 mb-1">Dispatch Radius (Meters)</label>
                <input
                  type="number"
                  min="500"
                  max="100000"
                  disabled={!isEditing}
                  value={settings.dispatchRadiusMeters}
                  onChange={e => setSettings({ ...settings, dispatchRadiusMeters: Number(e.target.value) })}
                  className="w-full px-3.5 py-2.5 bg-gray-50 border border-gray-200 rounded-xl text-xs font-bold text-gray-800 focus:outline-none focus:border-blue-500 focus:bg-white disabled:bg-gray-100/80 disabled:text-gray-500 disabled:border-gray-200 disabled:cursor-not-allowed transition-all"
                  required
                />
              </div>
            </div>
          </div>

          {/* Bottom Control Bar */}
          {isEditing && (
            <div className="flex items-center justify-end gap-3 pt-2">
              <button
                type="button"
                onClick={handleCancel}
                disabled={saving}
                className="px-5 py-3 bg-gray-100 hover:bg-gray-200 text-gray-700 font-bold text-xs rounded-2xl transition-all flex items-center gap-2 uppercase tracking-wider disabled:opacity-50 cursor-pointer"
              >
                <X size={16} />
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="px-8 py-3 bg-emerald-600 hover:bg-emerald-700 text-white font-black text-xs rounded-2xl shadow-md hover:shadow-emerald-500/20 transition-all flex items-center gap-2 uppercase tracking-wider disabled:opacity-50 cursor-pointer"
              >
                {saving ? <span className="animate-spin w-4 h-4 border-2 border-white border-t-transparent rounded-full" /> : <Save size={16} />}
                Save Dispatch Settings
              </button>
            </div>
          )}
        </form>
      )}
    </div>
  );
};

export default DispatchSettingsPage;

