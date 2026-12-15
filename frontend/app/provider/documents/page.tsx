"use client";

import React, { useState, useEffect, useCallback } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { apiClient } from '@/config/api';
import {
  FileCheck,
  Upload,
  AlertCircle,
  ShieldCheck,
  CheckCircle2,
  Clock,
  RefreshCw,
} from 'lucide-react';
import { DATE_MEDIUM } from '@/lib/format';

interface DocRow {
  key: string;
  title: string;
  status: string;
  detail?: string | null;
  failureReason?: string | null;
  verifiedAt?: string | null;
  expiresAt?: string | null;
}

interface DocumentsResponse {
  kyc: {
    status: string;
    isVerified: boolean;
    rejectionReason?: string | null;
    onboardingStatus?: string;
    decidedAt?: string | null;
  };
  documents: DocRow[];
  expiryTracking: boolean;
}

const STATUS_STYLES: Record<string, { label: string; cls: string; icon: React.ReactNode }> = {
  verified: { label: 'Verified', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200', icon: <CheckCircle2 size={12} /> },
  uploaded: { label: 'Uploaded · awaiting review', cls: 'bg-blue-50 text-blue-700 border-blue-200', icon: <Clock size={12} /> },
  pending: { label: 'Under verification', cls: 'bg-blue-50 text-blue-700 border-blue-200', icon: <Clock size={12} /> },
  rejected: { label: 'Rejected', cls: 'bg-rose-50 text-rose-700 border-rose-200', icon: <AlertCircle size={12} /> },
  missing: { label: 'Not uploaded', cls: 'bg-amber-50 text-amber-700 border-amber-200', icon: <Upload size={12} /> },
  not_provided: { label: 'Optional · not provided', cls: 'bg-slate-50 text-slate-500 border-slate-200', icon: <FileCheck size={12} /> },
};

function fmtDate(value?: string | null): string | null {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString('en-IN', DATE_MEDIUM);
}

export default function ProviderDocumentsPage() {
  const router = useRouter();
  const [data, setData] = useState<DocumentsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiClient.get('/providers/documents');
      setData(res.data);
    } catch (err: any) {
      if (err?.response?.status === 401 || err?.response?.status === 403) {
        router.push('/login');
        return;
      }
      setError(err?.response?.data?.message || 'Could not load your document status.');
    } finally {
      setLoading(false);
    }
  }, [router]);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <div className="space-y-6 pb-12">
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center gap-4">
        <div>
          <h1 className="text-2xl font-black text-gray-900 tracking-tight">Documents & Verification Status</h1>
          <p className="text-xs text-gray-500 font-medium">Live KYC and verification state from your partner profile</p>
        </div>
        <button type="button"
          onClick={load}
          disabled={loading}
          className="px-3 py-1.5 bg-white border border-gray-200 text-gray-600 text-xs font-bold rounded-xl shadow-sm hover:bg-gray-50 transition-all flex items-center gap-1.5 disabled:opacity-50"
        >
          <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
          Refresh
        </button>
      </div>

      {loading && !data && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {[...Array(4)].map((_, i) => (
            <div key={i} className="h-24 bg-white/60 border border-gray-100 rounded-2xl animate-pulse" />
          ))}
        </div>
      )}

      {error && (
        <div className="p-4 bg-rose-50 border border-rose-200 rounded-2xl flex items-start gap-3">
          <AlertCircle size={16} className="text-rose-600 mt-0.5 shrink-0" />
          <div>
            <p className="text-xs font-bold text-rose-700">{error}</p>
            <button type="button" onClick={load} className="mt-1 text-xs font-bold text-rose-600 underline">Try again</button>
          </div>
        </div>
      )}

      {data && (
        <>
          {/* KYC summary from the real verification record */}
          <div className={`p-4 rounded-2xl border flex items-start gap-3 ${
            data.kyc.isVerified
              ? 'bg-emerald-50/70 border-emerald-200'
              : data.kyc.status === 'rejected'
                ? 'bg-rose-50 border-rose-200'
                : 'bg-blue-50/70 border-blue-200'
          }`}>
            <ShieldCheck size={18} className={`mt-0.5 shrink-0 ${
              data.kyc.isVerified ? 'text-emerald-600' : data.kyc.status === 'rejected' ? 'text-rose-600' : 'text-blue-600'
            }`} />
            <div className="space-y-0.5">
              <p className="text-sm font-black text-gray-900">
                KYC {data.kyc.isVerified ? 'verified' : data.kyc.status === 'rejected' ? 'rejected' : 'under review'}
                {fmtDate(data.kyc.decidedAt) && (
                  <span className="text-xs font-medium text-gray-500"> · {fmtDate(data.kyc.decidedAt)}</span>
                )}
              </p>
              {data.kyc.rejectionReason && (
                <p className="text-xs text-rose-700 font-medium">Reason: {data.kyc.rejectionReason}</p>
              )}
              {!data.kyc.isVerified && data.kyc.status !== 'rejected' && (
                <p className="text-xs text-blue-700">An admin reviews your documents after you submit. We notify you when the decision is made.</p>
              )}
            </div>
          </div>

          {data.documents.length === 0 ? (
            <div className="p-8 bg-white/60 border border-dashed border-gray-200 rounded-2xl text-center space-y-2">
              <FileCheck size={22} className="mx-auto text-gray-300" />
              <p className="text-sm font-bold text-gray-700">No documents on record yet</p>
              <p className="text-xs text-gray-500">Complete the onboarding steps to upload your identity proofs.</p>
              <Link href="/provider/onboarding" className="inline-block mt-2 px-4 py-2 bg-indigo-600 text-white text-xs font-bold rounded-xl">
                Go to onboarding
              </Link>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {data.documents.map((doc) => {
                const style = STATUS_STYLES[doc.status] || STATUS_STYLES.not_provided;
                return (
                  <div key={doc.key} className="p-4 bg-white/60 backdrop-blur-xl border border-white/60 rounded-2xl shadow-sm flex items-center justify-between gap-3">
                    <div className="space-y-1 min-w-0">
                      <h3 className="text-xs font-bold text-gray-900">{doc.title}</h3>
                      <span className={`inline-flex items-center gap-1 px-2 py-0.5 text-[9px] font-bold rounded-md border ${style.cls}`}>
                        {style.icon}
                        {style.label}
                      </span>
                      {doc.detail && <p className="text-[10px] text-gray-500 font-medium truncate">{doc.detail}</p>}
                      {doc.failureReason && (
                        <p className="text-[10px] text-rose-600 font-medium">Failure: {doc.failureReason}</p>
                      )}
                      {doc.verifiedAt && (
                        <p className="text-[10px] text-emerald-600 font-medium">Verified {fmtDate(doc.verifiedAt)}</p>
                      )}
                      {/* Expiry is honestly "not tracked" — the schema stores no
                          document expiry dates, so we never render a fake one. */}
                      {!data.expiryTracking && (
                        <p className="text-[10px] text-gray-400">Expiry: not tracked by platform yet</p>
                      )}
                    </div>

                    {(doc.status === 'missing' || doc.status === 'rejected') && (
                      <Link
                        href="/provider/onboarding"
                        className="shrink-0 px-3 py-1.5 bg-white hover:bg-gray-50 text-gray-700 border text-xs font-bold rounded-xl shadow-sm transition-all flex items-center gap-1.5"
                      >
                        <Upload size={12} />
                        Upload
                      </Link>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
