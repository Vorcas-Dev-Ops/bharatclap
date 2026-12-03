"use client";

import React from 'react';
import { ShieldAlert, RefreshCw, AlertTriangle, Lock } from 'lucide-react';
import { useAuth } from '@/context/AuthContext';
import { canViewFinanceSection, FinanceSection } from '@/lib/finance';

interface GateProps {
  section: FinanceSection;
  loading: boolean;
  errorStatus: number | null;
  errorMessage: string | null;
  onRetry: () => void;
  children: React.ReactNode;
}

// Route/page guard for the Finance & Revenue reads. It hides the section for
// roles that cannot view finance at all, and — crucially — turns a downstream
// 401/403 into an explicit denial message instead of rendering an empty/zero
// report (acceptance gate 9). A 503 (an owning service down) is shown as
// "unavailable", distinct from "no data".
export default function FinanceGate({ section, loading, errorStatus, errorMessage, onRetry, children }: GateProps) {
  const { user } = useAuth();
  const allowed = canViewFinanceSection(user?.admin_role, section);

  if (!allowed) {
    return (
      <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center shadow-sm">
        <Lock size={30} className="mx-auto text-slate-300 mb-3" />
        <h3 className="text-sm font-black text-slate-700 uppercase tracking-wider">Access restricted</h3>
        <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
          Your administrator role is not granted this Finance &amp; Revenue view. Ask a super administrator
          for the relevant finance read permission.
        </p>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="bg-white border border-slate-200 rounded-2xl p-12 text-center shadow-sm">
        <RefreshCw size={22} className="mx-auto text-indigo-500 animate-spin mb-3" />
        <p className="text-xs font-bold text-slate-500">Loading finance data…</p>
      </div>
    );
  }

  if (errorStatus === 401 || errorStatus === 403) {
    return (
      <div className="bg-white border border-rose-200 rounded-2xl p-10 text-center shadow-sm">
        <ShieldAlert size={30} className="mx-auto text-rose-500 mb-3" />
        <h3 className="text-sm font-black text-rose-700 uppercase tracking-wider">
          {errorStatus === 401 ? 'Session required' : 'Permission denied'}
        </h3>
        <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
          {errorMessage || 'You are not authorized to view this finance data.'}
        </p>
        <button type="button" onClick={onRetry} className="mt-4 px-4 py-2 rounded-lg bg-slate-100 text-slate-700 text-xs font-bold hover:bg-slate-200">
          Retry
        </button>
      </div>
    );
  }

  if (errorStatus) {
    const unavailable = errorStatus === 503;
    return (
      <div className="bg-white border border-amber-200 rounded-2xl p-10 text-center shadow-sm">
        <AlertTriangle size={30} className={`mx-auto mb-3 ${unavailable ? 'text-amber-500' : 'text-rose-500'}`} />
        <h3 className="text-sm font-black text-slate-700 uppercase tracking-wider">
          {unavailable ? 'Source unavailable' : 'Could not load'}
        </h3>
        <p className="text-xs text-slate-500 mt-1 max-w-md mx-auto">
          {errorMessage || 'An upstream service is unavailable. Metrics are shown as unavailable, never zeroed.'}
        </p>
        <button type="button" onClick={onRetry} className="mt-4 px-4 py-2 rounded-lg bg-slate-100 text-slate-700 text-xs font-bold hover:bg-slate-200">
          Retry
        </button>
      </div>
    );
  }

  return <>{children}</>;
}
