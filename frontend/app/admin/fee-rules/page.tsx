"use client";

import React, { useState, useEffect, useMemo } from 'react';
import {
  Layers, ShieldCheck, CheckCircle2, XCircle, AlertTriangle, Clock,
  Search, Filter, Plus, ArrowUpRight, ArrowDownRight, RefreshCcw, Download,
  Sliders, Calendar, UserCheck, ShieldAlert, FileText, Check, HelpCircle,
  Building2, Percent, Calculator, Eye, UserX, AlertCircle
} from 'lucide-react';

import { API_URL, apiClient } from '@/config/api';
import { useAuth } from '@/context/AuthContext';
import { authHeaders as sessionAuthHeaders } from '@/utils/sessionToken';

interface FeeRule {
  id: string;
  rule_key: string;
  fee_type: string;
  ladder_level: number;
  rate_type: string;
  rate_value: string;
  currency: string;
  scope_hash: string;
  category_id?: string;
  category_name?: string;
  subservice_id?: string;
  subservice_name?: string;
  city_id?: string;
  city_name?: string;
  city_code?: string;
  provider_tier?: string;
  provider_id?: string;
  effective_range: string;
  is_active: boolean;
  version: number;
  approved_by?: string;
  created_at: string;
}

interface Proposal {
  id: string;
  rule_key: string;
  fee_type: string;
  proposal_type: 'CREATE' | 'UPDATE' | 'RETIRE' | 'BULK';
  target_scope_level: number;
  city_id?: string;
  category_id?: string;
  subservice_id?: string;
  provider_tier?: string;
  proposed_rate_value: string;
  proposed_effective_from: string;
  reason: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'EXPIRED' | 'WITHDRAWN';
  proposed_by: string;
  proposer_name?: string;
  first_approver_id?: string;
  first_approver_name?: string;
  decided_by?: string;
  rejection_reason?: string;
  created_at: string;
}

interface City {
  id: string;
  code: string;
  name: string;
}

// The catalog-service /fee-rules/matrix endpoint returns each rule with a
// Postgres tstzrange rendered as `{ start, end }` and the numeric rate under
// `percent_value` / `flat_amount_paise`. The table below expects a display
// string and a `rate_value`, so normalize once at fetch time. Rendering the
// raw range object directly crashes React ("Objects are not valid as a
// React child (found: object with keys {start, end})").
function formatEffectiveRange(er: any): string {
  if (!er) return '—';
  if (typeof er === 'string') return er;
  const opts: Intl.DateTimeFormatOptions = { day: '2-digit', month: 'short', year: 'numeric' };
  const start = er.start ? new Date(er.start).toLocaleDateString('en-IN', opts) : '—';
  const end = er.end ? new Date(er.end).toLocaleDateString('en-IN', opts) : 'open';
  return `${start} → ${end}`;
}

function normalizeFeeRule(raw: any): FeeRule {
  return {
    id: raw.id,
    rule_key: raw.rule_key,
    fee_type: raw.fee_type,
    ladder_level: Number(raw.ladder_level),
    rate_type: raw.calc_method || raw.rate_type || 'PERCENT',
    rate_value: raw.percent_value != null
      ? String(raw.percent_value)
      : raw.flat_amount_paise != null
        ? String(Number(raw.flat_amount_paise) / 100)
        : (raw.rate_value ?? '0'),
    currency: raw.currency || 'INR',
    scope_hash: raw.scope_hash,
    category_id: raw.category_id,
    category_name: raw.category_name,
    subservice_id: raw.subservice_id,
    subservice_name: raw.subservice_name,
    city_id: raw.city_id,
    city_name: raw.city_name,
    city_code: raw.city_code,
    provider_tier: raw.provider_tier,
    provider_id: raw.provider_id,
    effective_range: formatEffectiveRange(raw.effective_range),
    is_active: raw.is_active ?? true,
    version: Number(raw.version),
    approved_by: raw.approved_by,
    created_at: raw.created_at ?? raw.effective_range?.start ?? '',
  };
}

export default function FeeRulesAdminPage() {
  const { user } = useAuth();
  const [activeTab, setActiveTab] = useState<'matrix' | 'inbox' | 'simulator' | 'audit'>('matrix');

  // Rules Matrix State
  const [rules, setRules] = useState<FeeRule[]>([]);
  const [cities, setCities] = useState<City[]>([]);
  const [loadingRules, setLoadingRules] = useState(true);
  const [selectedFeeType, setSelectedFeeType] = useState('COMMISSION:PROVIDER');
  const [selectedCityFilter, setSelectedCityFilter] = useState('ALL');
  const [searchMatrix, setSearchMatrix] = useState('');

  // Proposals Inbox State
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [loadingProposals, setLoadingProposals] = useState(false);
  const [actionLoadingId, setActionLoadingId] = useState<string | null>(null);

  // Proposal Creation Modal
  const [showProposeModal, setShowProposeModal] = useState(false);
  const [proposalScopeLevel, setProposalScopeLevel] = useState<number>(8); // Default Category
  const [proposalFeeType, setProposalFeeType] = useState('COMMISSION:PROVIDER');
  const [proposalRate, setProposalRate] = useState<number>(18.0);
  const [proposalEffectiveFrom, setProposalEffectiveFrom] = useState<string>(() => {
    const d = new Date(Date.now() + 25 * 3600 * 1000); // 25 hours ahead
    return d.toISOString().slice(0, 16);
  });
  const [proposalCityId, setProposalCityId] = useState<string>('');
  const [proposalCategoryId, setProposalCategoryId] = useState<string>('');
  const [proposalTier, setProposalTier] = useState<string>('SILVER');
  const [proposalReason, setProposalReason] = useState<string>('');
  const [submittingProposal, setSubmittingProposal] = useState(false);

  // Rejection Modal
  const [rejectingProposal, setRejectingProposal] = useState<Proposal | null>(null);
  const [rejectionReasonText, setRejectionReasonText] = useState('');

  // Simulator State
  const [simGross, setSimGross] = useState<number>(1000);
  const [simCityCode, setSimCityCode] = useState<string>('BLR');
  const [simTier, setSimTier] = useState<string>('SILVER');
  const [simCategoryName, setSimCategoryName] = useState<string>('Cleaning');
  const [simTaxRegime, setSimTaxRegime] = useState<'SECTION_9_5_ECO' | 'STANDARD_TCS'>('SECTION_9_5_ECO');
  const [simPanProvided, setSimPanProvided] = useState<boolean>(true);

  // Audit State
  const [auditLogs, setAuditLogs] = useState<any[]>([]);
  const [loadingAudit, setLoadingAudit] = useState(false);

  const authHeaders = {
    headers: { ...sessionAuthHeaders() }
  };

  // Fetch Cities & Rules
  const fetchMatrix = async () => {
    try {
      setLoadingRules(true);
      const [citiesRes, matrixRes] = await Promise.all([
        apiClient.get(`${API_URL}/fee-rules/cities`, authHeaders).catch(() => ({ data: { cities: [] } })),
        apiClient.get(`${API_URL}/fee-rules/matrix`, {
          ...authHeaders,
          params: {
            feeType: selectedFeeType,
            cityId: selectedCityFilter !== 'ALL' ? selectedCityFilter : undefined
          }
        }).catch(() => ({ data: { rules: [] } }))
      ]);

      if (citiesRes.data?.cities) setCities(citiesRes.data.cities);
      if (matrixRes.data?.rules) setRules((matrixRes.data.rules as any[]).map(normalizeFeeRule));
    } catch (err) {
      console.error('Failed to load fee rules matrix:', err);
    } finally {
      setLoadingRules(false);
    }
  };

  // Fetch Proposals
  const fetchProposals = async () => {
    try {
      setLoadingProposals(true);
      const res = await apiClient.get(`${API_URL}/fee-rules/proposals`, {
        ...authHeaders,
        params: { status: 'PENDING' }
      });
      if (res.data?.proposals) {
        setProposals(res.data.proposals);
      }
    } catch (err) {
      console.error('Failed to load proposals:', err);
    } finally {
      setLoadingProposals(false);
    }
  };

  // Fetch Audit Log
  const fetchAudit = async () => {
    try {
      setLoadingAudit(true);
      const res = await apiClient.get(`${API_URL}/fee-rules/audit`, authHeaders);
      if (res.data?.audit) {
        setAuditLogs(res.data.audit);
      }
    } catch (err) {
      console.error('Failed to load audit logs:', err);
    } finally {
      setLoadingAudit(false);
    }
  };

  useEffect(() => {
    if (activeTab === 'matrix') fetchMatrix();
    if (activeTab === 'inbox') fetchProposals();
    if (activeTab === 'audit') fetchAudit();
  }, [activeTab, selectedFeeType, selectedCityFilter]);

  // Submit Proposal
  const handleProposeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (proposalRate < 5.0 || proposalRate > 35.0) {
      alert('Validation Error: Rate must be between 5.000% (floor) and 35.000% (ceiling).');
      return;
    }
    const leadTimeMs = new Date(proposalEffectiveFrom).getTime() - Date.now();
    if (leadTimeMs < 23.5 * 3600 * 1000) {
      alert('Validation Error: Proposals require a minimum 24-hour advance lead time.');
      return;
    }
    if (!proposalReason.trim() || proposalReason.trim().length < 10) {
      alert('Validation Error: Please provide a clear business justification (at least 10 characters).');
      return;
    }

    try {
      setSubmittingProposal(true);
      await apiClient.post(`${API_URL}/fee-rules/proposals`, {
        feeType: proposalFeeType,
        targetScopeLevel: proposalScopeLevel,
        proposedRateValue: proposalRate,
        proposedEffectiveFrom: new Date(proposalEffectiveFrom).toISOString(),
        cityId: proposalCityId || undefined,
        categoryId: proposalCategoryId || undefined,
        providerTier: proposalScopeLevel === 3 || proposalScopeLevel === 5 ? proposalTier : undefined,
        reason: proposalReason
      }, authHeaders);

      alert('Proposal submitted successfully! Routed to Maker-Checker Inbox for review.');
      setShowProposeModal(false);
      setProposalReason('');
      setActiveTab('inbox');
      await fetchProposals();
    } catch (err: any) {
      alert('Failed to submit proposal: ' + (err?.response?.data?.message || err.message));
    } finally {
      setSubmittingProposal(false);
    }
  };

  // Proposal Actions
  const handleApprove = async (prop: Proposal) => {
    const currentUserId = user?.id || user?._id;
    if (prop.proposed_by === currentUserId) {
      alert('Maker-Checker Security Policy: Proposers are strictly prohibited from approving their own proposals.');
      return;
    }

    try {
      setActionLoadingId(prop.id);
      const res = await apiClient.post(`${API_URL}/fee-rules/proposals/${prop.id}/approve`, {}, authHeaders);
      alert(res.data?.message || 'Proposal approved successfully!');
      await fetchProposals();
      if (activeTab === 'matrix') await fetchMatrix();
    } catch (err: any) {
      alert('Approval failed: ' + (err?.response?.data?.message || err.message));
    } finally {
      setActionLoadingId(null);
    }
  };

  const handleRejectConfirm = async () => {
    if (!rejectingProposal) return;
    if (!rejectionReasonText.trim()) {
      alert('Please state a reason for rejecting this proposal.');
      return;
    }

    try {
      setActionLoadingId(rejectingProposal.id);
      await apiClient.post(`${API_URL}/fee-rules/proposals/${rejectingProposal.id}/reject`, {
        reason: rejectionReasonText
      }, authHeaders);

      alert('Proposal rejected.');
      setRejectingProposal(null);
      setRejectionReasonText('');
      await fetchProposals();
    } catch (err: any) {
      alert('Rejection failed: ' + (err?.response?.data?.message || err.message));
    } finally {
      setActionLoadingId(null);
    }
  };

  const handleWithdraw = async (propId: string) => {
    if (!confirm('Are you sure you want to withdraw this proposal?')) return;
    try {
      setActionLoadingId(propId);
      await apiClient.post(`${API_URL}/fee-rules/proposals/${propId}/withdraw`, {}, authHeaders);
      alert('Proposal withdrawn.');
      await fetchProposals();
    } catch (err: any) {
      alert('Withdrawal failed: ' + (err?.response?.data?.message || err.message));
    } finally {
      setActionLoadingId(null);
    }
  };

  // Export CSV. The gateway turns the httpOnly session cookie into the
  // bearer header for every /api path, so no token is put in the URL.
  const handleExportAuditCSV = () => {
    window.open(`${API_URL}/fee-rules/audit/export`, '_blank');
  };

  // Helper labels
  const getLevelBadge = (level: number) => {
    const map: Record<number, { name: string; color: string }> = {
      1: { name: 'L1: Provider Override', color: 'bg-rose-50 text-rose-700 border-rose-200' },
      2: { name: 'L2: Subservice + Tier', color: 'bg-purple-50 text-purple-700 border-purple-200' },
      3: { name: 'L3: Tier + City (Precedence)', color: 'bg-blue-50 text-blue-700 border-blue-200' },
      4: { name: 'L4: Subservice + City', color: 'bg-cyan-50 text-cyan-700 border-cyan-200' },
      5: { name: 'L5: Category + Tier', color: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
      6: { name: 'L6: Subservice Wide', color: 'bg-teal-50 text-teal-700 border-teal-200' },
      7: { name: 'L7: Category + City', color: 'bg-amber-50 text-amber-700 border-amber-200' },
      8: { name: 'L8: Category Wide', color: 'bg-orange-50 text-orange-700 border-orange-200' },
      9: { name: 'L9: Global Baseline Floor', color: 'bg-slate-100 text-slate-800 border-slate-300' },
    };
    const item = map[level] || { name: `L${level}`, color: 'bg-gray-100 text-gray-700 border-gray-200' };
    return (
      <span className={`px-2 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider border ${item.color}`}>
        {item.name}
      </span>
    );
  };

  // Simulator calculations
  const simCalculations = useMemo(() => {
    // Determine simulated commission rate based on tier and baseline
    let commPct = 15.0; // Level 9 baseline default
    let ruleLevel = 9;
    let ruleLevelName = 'Level 9: Global Baseline (15.000%)';

    if (simTier === 'PLATINUM') {
      commPct = 10.0;
      ruleLevel = 3;
      ruleLevelName = 'Level 3: Platinum Tier + City Override (10.000%)';
    } else if (simTier === 'GOLD') {
      commPct = 12.0;
      ruleLevel = 3;
      ruleLevelName = 'Level 3: Gold Tier + City Override (12.000%)';
    } else if (simCategoryName === 'Cleaning') {
      commPct = 18.0;
      ruleLevel = 8;
      ruleLevelName = 'Level 8: Cleaning Category Rule (18.000%)';
    }

    const commAmount = (simGross * commPct) / 100;
    const gstOnComm = commAmount * 0.18;
    const tdsRate = simPanProvided ? 0.001 : 0.05; // 0.1% or 5%
    const tdsAmount = simGross * tdsRate;
    const tcsRate = simTaxRegime === 'SECTION_9_5_ECO' ? 0.0 : 0.005; // 0% on Sec 9(5) ECO
    const tcsAmount = simGross * tcsRate;
    const gigWelfareLevy = 1.50; // KA Platform expense, NOT deducted from provider
    const netPayable = simGross - commAmount - gstOnComm - tdsAmount - tcsAmount;

    return {
      commPct,
      ruleLevel,
      ruleLevelName,
      commAmount,
      gstOnComm,
      tdsRate,
      tdsAmount,
      tcsRate,
      tcsAmount,
      gigWelfareLevy,
      netPayable
    };
  }, [simGross, simCityCode, simTier, simCategoryName, simTaxRegime, simPanProvided]);

  const currentUserId = user?.id || user?._id;

  return (
    <div className="space-y-6 pb-16 max-w-7xl mx-auto">
      {/* ── Top Header ── */}
      <div className="bg-white p-6 rounded-3xl border border-slate-100 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <span className="p-2 bg-blue-50 text-blue-600 rounded-xl">
              <Layers size={22} />
            </span>
            <h1 className="text-2xl font-black text-slate-900 tracking-tight">
              Unified Fee Rules & Governance Engine
            </h1>
          </div>
          <p className="text-xs text-slate-500 font-semibold mt-1">
            Authoritative 9-Level Ladder Matrix · Maker-Checker Dual Approvals · Statutory Deductions (TDS Sec 194-O, TCS Sec 52) · Zero Self-Approval
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button type="button"
            onClick={() => setShowProposeModal(true)}
            className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white text-xs font-black uppercase tracking-wider rounded-xl transition flex items-center gap-1.5 shadow-md shadow-blue-600/20"
          >
            <Plus size={15} /> Propose Rate Change
          </button>
        </div>
      </div>

      {/* ── Tabs Navigation ── */}
      <div className="flex border-b border-slate-200 gap-4 text-xs font-bold text-slate-500">
        <button type="button"
          onClick={() => setActiveTab('matrix')}
          className={`pb-3 px-2 flex items-center gap-2 border-b-2 transition-all ${
            activeTab === 'matrix' ? 'border-blue-600 text-blue-600 font-black' : 'border-transparent hover:text-slate-900'
          }`}
        >
          <Layers size={16} /> 9-Level Rules Matrix ({rules.length})
        </button>
        <button type="button"
          onClick={() => setActiveTab('inbox')}
          className={`pb-3 px-2 flex items-center gap-2 border-b-2 transition-all ${
            activeTab === 'inbox' ? 'border-blue-600 text-blue-600 font-black' : 'border-transparent hover:text-slate-900'
          }`}
        >
          <ShieldCheck size={16} /> Maker-Checker Inbox ({proposals.length})
        </button>
        <button type="button"
          onClick={() => setActiveTab('simulator')}
          className={`pb-3 px-2 flex items-center gap-2 border-b-2 transition-all ${
            activeTab === 'simulator' ? 'border-blue-600 text-blue-600 font-black' : 'border-transparent hover:text-slate-900'
          }`}
        >
          <Calculator size={16} /> Ladder Simulator & Tax Audit
        </button>
        <button type="button"
          onClick={() => setActiveTab('audit')}
          className={`pb-3 px-2 flex items-center gap-2 border-b-2 transition-all ${
            activeTab === 'audit' ? 'border-blue-600 text-blue-600 font-black' : 'border-transparent hover:text-slate-900'
          }`}
        >
          <FileText size={16} /> Immutable Audit Ledger
        </button>
      </div>

      {/* ━━━ TAB 1: RULES MATRIX ━━━ */}
      {activeTab === 'matrix' && (
        <div className="space-y-4">
          <div className="bg-white p-4 rounded-2xl border border-slate-100 shadow-sm flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="flex items-center gap-2 bg-slate-100 p-1 rounded-xl text-xs font-bold">
                {['COMMISSION:PROVIDER', 'CUSTOMER_FEE', 'SURGE', 'CANCELLATION'].map(type => (
                  <button type="button"
                    key={type}
                    onClick={() => setSelectedFeeType(type)}
                    className={`px-3 py-1.5 rounded-lg transition-all uppercase text-[10px] tracking-wider ${
                      selectedFeeType === type ? 'bg-white text-blue-600 shadow-xs font-black' : 'text-slate-600'
                    }`}
                  >
                    {type.replace('_', ' ')}
                  </button>
                ))}
              </div>

              <select
                value={selectedCityFilter}
                onChange={e => setSelectedCityFilter(e.target.value)}
                className="px-3 py-1.5 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-700"
              >
                <option value="ALL">All Cities ({cities.length})</option>
                {cities.map(c => (
                  <option key={c.id} value={c.id}>{c.name} ({c.code})</option>
                ))}
              </select>
            </div>

            <button type="button"
              onClick={fetchMatrix}
              className="p-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl transition"
              title="Refresh Matrix"
            >
              <RefreshCcw size={15} className={loadingRules ? 'animate-spin' : ''} />
            </button>
          </div>

          <div className="bg-white rounded-3xl border border-slate-100 shadow-sm overflow-hidden">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50/80 border-b border-slate-100 text-[10px] font-black uppercase tracking-wider text-slate-400">
                  <th className="px-4 py-3">Ladder Level</th>
                  <th className="px-3 py-3">Scope Scope / City</th>
                  <th className="px-3 py-3">Fee Type</th>
                  <th className="px-3 py-3">Rate / Floor</th>
                  <th className="px-3 py-3">Effective Range</th>
                  <th className="px-3 py-3">Version</th>
                  <th className="px-4 py-3 text-right">Scope Hash</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-slate-700">
                {rules.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="text-center py-8 text-slate-400 font-bold">
                      {loadingRules ? 'Loading 9-level matrix from PostgreSQL GiST index...' : 'No fee rules match the active filter.'}
                    </td>
                  </tr>
                ) : (
                  rules.map(r => (
                    <tr key={r.id} className="hover:bg-slate-50/50 transition-colors">
                      <td className="px-4 py-3 font-bold whitespace-nowrap">
                        {getLevelBadge(r.ladder_level)}
                      </td>
                      <td className="px-3 py-3 font-semibold">
                        <div className="flex flex-col">
                          <span className="font-bold text-slate-900">
                            {r.category_name || (r.ladder_level === 9 ? 'Global Platform Scope' : 'Target Category')}
                          </span>
                          <span className="text-[10px] text-slate-400 font-bold">
                            {r.city_name ? `City: ${r.city_name} (${r.city_code})` : 'All Jurisdictions'}
                            {r.provider_tier ? ` • Tier: ${r.provider_tier}` : ''}
                          </span>
                        </div>
                      </td>
                      <td className="px-3 py-3 font-mono font-bold text-[11px] text-slate-600">
                        {r.fee_type}
                      </td>
                      <td className="px-3 py-3 whitespace-nowrap">
                        <span className="text-sm font-black text-blue-600">
                          {Number(r.rate_value).toFixed(3)}%
                        </span>
                      </td>
                      <td className="px-3 py-3 font-mono text-[10px] text-slate-500 whitespace-nowrap">
                        {r.effective_range}
                      </td>
                      <td className="px-3 py-3 font-bold text-slate-600">
                        v{r.version}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-[10px] text-slate-400 truncate max-w-[120px]" title={r.scope_hash}>
                        {r.scope_hash ? `${r.scope_hash.slice(0, 10)}...` : 'GLOBAL'}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ━━━ TAB 2: MAKER-CHECKER INBOX ━━━ */}
      {activeTab === 'inbox' && (
        <div className="space-y-4">
          <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4 flex items-center justify-between text-xs text-amber-900">
            <div className="flex items-center gap-2">
              <ShieldAlert className="text-amber-600 shrink-0" size={18} />
              <span>
                <strong>Maker-Checker Policy Enforcement:</strong> Proposers cannot approve their own changes. Bulk category updates require two distinct super-admin approvers.
              </span>
            </div>
            <button type="button"
              onClick={fetchProposals}
              className="p-1.5 bg-amber-100 hover:bg-amber-200 text-amber-900 rounded-lg transition"
            >
              <RefreshCcw size={14} className={loadingProposals ? 'animate-spin' : ''} />
            </button>
          </div>

          <div className="bg-white rounded-3xl border border-slate-100 shadow-sm overflow-hidden">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50/80 border-b border-slate-100 text-[10px] font-black uppercase tracking-wider text-slate-400">
                  <th className="px-4 py-3">Proposal / Type</th>
                  <th className="px-3 py-3">Scope Target</th>
                  <th className="px-3 py-3">Proposed Rate</th>
                  <th className="px-3 py-3">Effective Date</th>
                  <th className="px-3 py-3">Proposer</th>
                  <th className="px-3 py-3">Justification</th>
                  <th className="px-4 py-3 text-right">Maker-Checker Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-slate-700">
                {proposals.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="text-center py-8 text-slate-400 font-bold">
                      {loadingProposals ? 'Loading pending proposals...' : 'No pending proposals awaiting approval.'}
                    </td>
                  </tr>
                ) : (
                  proposals.map(p => {
                    const isSelf = p.proposed_by === currentUserId;
                    const isBulk = p.proposal_type === 'BULK';

                    return (
                      <tr key={p.id} className="hover:bg-slate-50/50 transition-colors">
                        <td className="px-4 py-3">
                          <div className="flex flex-col">
                            <span className="font-black text-slate-900">{p.rule_key}</span>
                            <span className={`text-[9px] font-bold uppercase tracking-wider ${
                              isBulk ? 'text-purple-600' : 'text-blue-600'
                            }`}>
                              {p.proposal_type} {isBulk ? '(Dual Approval)' : ''}
                            </span>
                          </div>
                        </td>
                        <td className="px-3 py-3 font-semibold">
                          Level {p.target_scope_level}
                          {p.provider_tier ? ` • ${p.provider_tier}` : ''}
                        </td>
                        <td className="px-3 py-3 whitespace-nowrap">
                          <span className="text-sm font-black text-blue-600">
                            {Number(p.proposed_rate_value).toFixed(3)}%
                          </span>
                        </td>
                        <td className="px-3 py-3 font-mono text-[10px] text-slate-500 whitespace-nowrap">
                          {new Date(p.proposed_effective_from).toLocaleString('en-IN')}
                        </td>
                        <td className="px-3 py-3 font-semibold text-slate-800">
                          {p.proposer_name || `Admin (${p.proposed_by.slice(0, 8)})`}
                          {isSelf && (
                            <span className="ml-1 text-[9px] font-bold text-amber-600 bg-amber-50 px-1 py-0.5 rounded">
                              (You)
                            </span>
                          )}
                        </td>
                        <td className="px-3 py-3 text-slate-600 max-w-[200px] truncate" title={p.reason}>
                          {p.reason}
                        </td>
                        <td className="px-4 py-3 text-right whitespace-nowrap">
                          <div className="flex items-center justify-end gap-1.5">
                            {isSelf ? (
                              <>
                                <button
                                  disabled
                                  className="px-2.5 py-1 bg-slate-100 text-slate-400 rounded-lg text-[10px] font-bold cursor-not-allowed"
                                  title="Self-approval prohibited by maker-checker policy"
                                >
                                  Self-Approval Blocked
                                </button>
                                <button type="button"
                                  onClick={() => handleWithdraw(p.id)}
                                  disabled={actionLoadingId === p.id}
                                  className="px-2.5 py-1 bg-rose-50 text-rose-600 hover:bg-rose-100 rounded-lg text-[10px] font-black uppercase tracking-wider transition"
                                >
                                  Withdraw
                                </button>
                              </>
                            ) : (
                              <>
                                <button type="button"
                                  onClick={() => handleApprove(p)}
                                  disabled={actionLoadingId === p.id}
                                  className="px-3 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-[10px] font-black uppercase tracking-wider shadow-xs transition"
                                >
                                  {isBulk && !p.first_approver_id ? 'Approve (1/2)' : 'Approve'}
                                </button>
                                <button type="button"
                                  onClick={() => {
                                    setRejectingProposal(p);
                                    setRejectionReasonText('');
                                  }}
                                  disabled={actionLoadingId === p.id}
                                  className="px-3 py-1 bg-rose-50 hover:bg-rose-100 text-rose-600 rounded-lg text-[10px] font-black uppercase tracking-wider transition"
                                >
                                  Reject
                                </button>
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ━━━ TAB 3: LADDER SIMULATOR & TAX AUDIT ━━━ */}
      {activeTab === 'simulator' && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
          <div className="bg-white p-6 rounded-3xl border border-slate-100 shadow-sm space-y-4">
            <h3 className="text-sm font-black text-slate-900 flex items-center gap-2">
              <Calculator size={18} className="text-blue-600" />
              Simulated Booking Parameters
            </h3>

            <div className="space-y-3">
              <div>
                <label className="text-xs font-bold text-slate-600">Gross Booking Amount (₹)</label>
                <input
                  type="number"
                  value={simGross}
                  onChange={e => setSimGross(Math.max(1, Number(e.target.value)))}
                  className="w-full mt-1 px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold"
                />
              </div>

              <div>
                <label className="text-xs font-bold text-slate-600">City Jurisdiction</label>
                <select
                  value={simCityCode}
                  onChange={e => setSimCityCode(e.target.value)}
                  className="w-full mt-1 px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold"
                >
                  <option value="BLR">Bangalore (BLR - KA Welfare Levy Applies)</option>
                  <option value="BOM">Mumbai (BOM)</option>
                  <option value="DEL">Delhi (DEL)</option>
                  <option value="HYD">Hyderabad (HYD)</option>
                </select>
              </div>

              <div>
                <label className="text-xs font-bold text-slate-600">Provider Partner Tier</label>
                <select
                  value={simTier}
                  onChange={e => setSimTier(e.target.value)}
                  className="w-full mt-1 px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold"
                >
                  <option value="STANDARD">Standard Tier (Level 9 / Level 8 baseline applies)</option>
                  <option value="SILVER">Silver Tier</option>
                  <option value="GOLD">Gold Tier (12.000% Precedence Override)</option>
                  <option value="PLATINUM">Platinum Tier (10.000% Precedence Override)</option>
                </select>
              </div>

              <div>
                <label className="text-xs font-bold text-slate-600">Tax Regime (Section 9(5) vs Standard)</label>
                <select
                  value={simTaxRegime}
                  onChange={e => setSimTaxRegime(e.target.value as any)}
                  className="w-full mt-1 px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold"
                >
                  <option value="SECTION_9_5_ECO">SECTION_9_5_ECO (Plumbing, Cleaning - 0% TCS)</option>
                  <option value="STANDARD_TCS">STANDARD_TCS (Appliance, Salon - 0.5% TCS)</option>
                </select>
              </div>

              <div className="flex items-center gap-2 pt-2">
                <input
                  type="checkbox"
                  id="panCheck"
                  checked={simPanProvided}
                  onChange={e => setSimPanProvided(e.target.checked)}
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                />
                <label htmlFor="panCheck" className="text-xs font-bold text-slate-700 cursor-pointer">
                  Valid PAN on Record (0.1% TDS vs 5.0% higher deduction)
                </label>
              </div>
            </div>
          </div>

          <div className="md:col-span-2 bg-white p-6 rounded-3xl border border-slate-100 shadow-sm space-y-6">
            <div>
              <span className="text-[10px] font-black uppercase tracking-wider text-slate-400">Winning Resolution Result</span>
              <h2 className="text-lg font-black text-slate-900 mt-0.5">{simCalculations.ruleLevelName}</h2>
              <p className="text-xs text-slate-500 font-semibold mt-0.5">
                Resolved by 9-level GiST candidate ladder with <code>tierBeatsCity</code> tie-breaker active.
              </p>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
              <div className="p-3 bg-slate-50 rounded-2xl border border-slate-100 space-y-1">
                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Gross Booking</span>
                <span className="text-base font-black text-slate-900 block">₹{simGross.toFixed(2)}</span>
              </div>
              <div className="p-3 bg-blue-50/50 rounded-2xl border border-blue-100 space-y-1">
                <span className="text-[10px] font-bold text-blue-600 uppercase tracking-wider">Commission ({simCalculations.commPct}%)</span>
                <span className="text-base font-black text-blue-600 block">₹{simCalculations.commAmount.toFixed(2)}</span>
              </div>
              <div className="p-3 bg-slate-50 rounded-2xl border border-slate-100 space-y-1">
                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">GST on Comm (18%)</span>
                <span className="text-base font-black text-slate-700 block">₹{simCalculations.gstOnComm.toFixed(2)}</span>
              </div>
              <div className="p-3 bg-emerald-50/60 rounded-2xl border border-emerald-100 space-y-1">
                <span className="text-[10px] font-bold text-emerald-700 uppercase tracking-wider">Net Provider Payable</span>
                <span className="text-base font-black text-emerald-600 block">₹{simCalculations.netPayable.toFixed(2)}</span>
              </div>
            </div>

            <div className="bg-slate-50/80 rounded-2xl p-4 border border-slate-100 space-y-2">
              <h4 className="text-xs font-black text-slate-900 uppercase tracking-wider">Statutory Deductions & Welfare Ledger</h4>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                <div>
                  <span className="text-slate-500 font-bold">Section 194-O TDS:</span>
                  <span className="font-black text-slate-800 ml-1.5">
                    ₹{simCalculations.tdsAmount.toFixed(2)} ({(simCalculations.tdsRate * 100).toFixed(1)}%)
                  </span>
                </div>
                <div>
                  <span className="text-slate-500 font-bold">Section 52 TCS:</span>
                  <span className="font-black text-slate-800 ml-1.5">
                    ₹{simCalculations.tcsAmount.toFixed(2)} ({(simCalculations.tcsRate * 100).toFixed(1)}%)
                  </span>
                </div>
                <div>
                  <span className="text-slate-500 font-bold">KA Gig Welfare Fee:</span>
                  <span className="font-black text-purple-700 ml-1.5" title="Paid by BharatClap as Platform Expense — NOT deducted from worker">
                    ₹{simCalculations.gigWelfareLevy.toFixed(2)} (Platform Expense ✓)
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ━━━ TAB 4: IMMUTABLE AUDIT LEDGER ━━━ */}
      {activeTab === 'audit' && (
        <div className="space-y-4">
          <div className="flex justify-between items-center bg-white p-4 rounded-2xl border border-slate-100 shadow-sm">
            <div>
              <h3 className="text-sm font-black text-slate-900">Compliance Audit Ledger</h3>
              <p className="text-xs text-slate-500 font-semibold">Every proposed, approved, and retired version is preserved permanently.</p>
            </div>
            <button type="button"
              onClick={handleExportAuditCSV}
              className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-black uppercase tracking-wider transition flex items-center gap-1.5"
            >
              <Download size={14} /> Download Compliance Audit CSV
            </button>
          </div>

          <div className="bg-white rounded-3xl border border-slate-100 shadow-sm overflow-hidden">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-50/80 border-b border-slate-100 text-[10px] font-black uppercase tracking-wider text-slate-400">
                  <th className="px-4 py-3">Timestamp</th>
                  <th className="px-3 py-3">Action</th>
                  <th className="px-3 py-3">Rule Key / Scope</th>
                  <th className="px-3 py-3">Rate Value</th>
                  <th className="px-3 py-3">Operator</th>
                  <th className="px-4 py-3 text-right">Reason</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-slate-700">
                {auditLogs.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="text-center py-8 text-slate-400 font-bold">
                      {loadingAudit ? 'Loading audit records...' : 'No audit records recorded yet.'}
                    </td>
                  </tr>
                ) : (
                  auditLogs.map(a => (
                    <tr key={a.id} className="hover:bg-slate-50/50 transition-colors">
                      <td className="px-4 py-3 font-mono text-[10px] text-slate-500 whitespace-nowrap">
                        {new Date(a.created_at).toLocaleString('en-IN')}
                      </td>
                      <td className="px-3 py-3 font-bold text-slate-900">
                        <span className={`px-2 py-0.5 rounded text-[9px] font-black uppercase ${
                          a.action === 'APPROVED' ? 'bg-emerald-50 text-emerald-700' :
                          a.action === 'REJECTED' ? 'bg-rose-50 text-rose-700' :
                          a.action === 'PROPOSED' ? 'bg-blue-50 text-blue-700' : 'bg-slate-100 text-slate-700'
                        }`}>
                          {a.action}
                        </span>
                      </td>
                      <td className="px-3 py-3 font-semibold text-slate-800">{a.rule_key}</td>
                      <td className="px-3 py-3 font-black text-blue-600">{Number(a.rate_value).toFixed(3)}%</td>
                      <td className="px-3 py-3 text-slate-600">{a.operator_name || a.performed_by}</td>
                      <td className="px-4 py-3 text-right text-slate-500 max-w-[200px] truncate" title={a.reason}>
                        {a.reason || '—'}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ━━━ PROPOSE RATE CHANGE MODAL ━━━ */}
      {showProposeModal && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={() => setShowProposeModal(false)}>
          <div className="bg-white rounded-3xl p-6 max-w-lg w-full shadow-2xl space-y-5 animate-in zoom-in-95 duration-200" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div>
                <h3 className="text-base font-black text-slate-900">Propose Fee Rate Change</h3>
                <p className="text-xs text-slate-500 font-semibold">Maker-Checker Approval Required · Minimum 24h Advance Lead Time</p>
              </div>
              <button type="button" onClick={() => setShowProposeModal(false)} className="p-1.5 text-slate-400 hover:text-slate-600 rounded-lg">
                <XCircle size={18} />
              </button>
            </div>

            <form onSubmit={handleProposeSubmit} className="space-y-4">
              <div>
                <label className="text-xs font-bold text-slate-700">Target Ladder Scope Level</label>
                <select
                  value={proposalScopeLevel}
                  onChange={e => setProposalScopeLevel(Number(e.target.value))}
                  className="w-full mt-1 px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold"
                >
                  <option value={9}>Level 9: Global Baseline Floor</option>
                  <option value={8}>Level 8: Category Wide</option>
                  <option value={7}>Level 7: Category + City</option>
                  <option value={5}>Level 5: Category + Provider Tier</option>
                  <option value={3}>Level 3: Provider Tier + City (Precedence Override)</option>
                </select>
              </div>

              {(proposalScopeLevel === 7 || proposalScopeLevel === 3) && (
                <div>
                  <label className="text-xs font-bold text-slate-700">Select City</label>
                  <select
                    value={proposalCityId}
                    onChange={e => setProposalCityId(e.target.value)}
                    required
                    className="w-full mt-1 px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold"
                  >
                    <option value="">-- Choose City --</option>
                    {cities.map(c => (
                      <option key={c.id} value={c.id}>{c.name} ({c.code})</option>
                    ))}
                  </select>
                </div>
              )}

              {(proposalScopeLevel === 3 || proposalScopeLevel === 5) && (
                <div>
                  <label className="text-xs font-bold text-slate-700">Select Provider Tier</label>
                  <select
                    value={proposalTier}
                    onChange={e => setProposalTier(e.target.value)}
                    className="w-full mt-1 px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold"
                  >
                    <option value="SILVER">Silver</option>
                    <option value="GOLD">Gold</option>
                    <option value="PLATINUM">Platinum</option>
                  </select>
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="text-xs font-bold text-slate-700">Proposed Rate (%)</label>
                  <input
                    type="number"
                    step="0.001"
                    min="5.0"
                    max="35.0"
                    value={proposalRate}
                    onChange={e => setProposalRate(Number(e.target.value))}
                    required
                    className="w-full mt-1 px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold"
                  />
                  <span className="text-[10px] text-slate-400 font-semibold">Floor 5.000% · Cap 35.000%</span>
                </div>
                <div>
                  <label className="text-xs font-bold text-slate-700">Effective Date & Time</label>
                  <input
                    type="datetime-local"
                    value={proposalEffectiveFrom}
                    onChange={e => setProposalEffectiveFrom(e.target.value)}
                    required
                    className="w-full mt-1 px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold"
                  />
                  <span className="text-[10px] text-slate-400 font-semibold">Min 24h advance notice</span>
                </div>
              </div>

              <div>
                <label className="text-xs font-bold text-slate-700">Business Justification & Impact Reason</label>
                <textarea
                  value={proposalReason}
                  onChange={e => setProposalReason(e.target.value)}
                  placeholder="Explain why this rate adjustment is needed..."
                  rows={3}
                  required
                  className="w-full mt-1 px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-medium"
                />
              </div>

              <div className="flex gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setShowProposeModal(false)}
                  className="flex-1 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-black uppercase tracking-wider transition"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submittingProposal}
                  className="flex-1 py-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-black uppercase tracking-wider shadow-md transition flex items-center justify-center gap-2"
                >
                  {submittingProposal ? <RefreshCcw size={14} className="animate-spin" /> : <Plus size={14} />}
                  Submit Proposal
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ━━━ REJECT PROPOSAL MODAL ━━━ */}
      {rejectingProposal && (
        <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" onClick={() => setRejectingProposal(null)}>
          <div className="bg-white rounded-3xl p-6 max-w-sm w-full shadow-2xl space-y-4 animate-in zoom-in-95 duration-200" onClick={e => e.stopPropagation()}>
            <div className="flex items-center gap-2 text-rose-600">
              <AlertTriangle size={20} />
              <h3 className="text-sm font-black text-slate-900">Reject Proposal {rejectingProposal.rule_key}</h3>
            </div>
            <p className="text-xs text-slate-500 font-medium">Please provide an audit justification for this rejection:</p>
            <textarea
              value={rejectionReasonText}
              onChange={e => setRejectionReasonText(e.target.value)}
              placeholder="State rejection reason..."
              rows={3}
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-xs font-medium"
            />
            <div className="flex gap-2">
              <button type="button"
                onClick={() => setRejectingProposal(null)}
                className="flex-1 py-2 bg-slate-100 text-slate-700 rounded-xl text-xs font-bold"
              >
                Cancel
              </button>
              <button type="button"
                onClick={handleRejectConfirm}
                disabled={actionLoadingId === rejectingProposal.id}
                className="flex-1 py-2 bg-rose-600 hover:bg-rose-700 text-white rounded-xl text-xs font-black uppercase tracking-wider shadow-xs transition"
              >
                Confirm Reject
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
