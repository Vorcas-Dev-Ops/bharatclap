"use client";

import React, { useState, useEffect } from "react";
import { QrCode, Banknote, TrendingUp, AlertCircle, ArrowUpRight, CheckCircle2, RefreshCw, Send } from "lucide-react";
import { apiClient } from "@/config/api";
import { API_BASE } from "@/utils/apiBase";
import { authHeaders } from "@/utils/sessionToken";

interface CustomerCollectionsSectionProps {
  providerId: string;
}

/** The remittance endpoint accepts 8-30 alphanumeric characters as evidence. */
const UTR_PATTERN = /^[A-Za-z0-9]{8,30}$/;

/** Remittances are requested for the platform's COD due, not the gross cash. */
const PENDING_STATUSES = ['pending', 'PENDING_REMITTANCE'];
const SUBMITTED_STATUSES = ['submitted', 'SUBMITTED'];

const isPending = (status: string) => PENDING_STATUSES.includes(String(status || ''));
const isSubmitted = (status: string) => SUBMITTED_STATUSES.includes(String(status || ''));

export default function CustomerCollectionsSection({ providerId }: CustomerCollectionsSectionProps) {
  const [loading, setLoading] = useState(false);
  const [summary, setSummary] = useState<any>({ upiTotal: 0, cashTotal: 0, grandTotal: 0 });
  const [pendingRemittances, setPendingRemittances] = useState<any[]>([]);
  const [totalPendingCash, setTotalPendingCash] = useState<number>(0);
  const [remittanceRef, setRemittanceRef] = useState<string>("");
  const [submittingId, setSubmittingId] = useState<string | null>(null);


  const fetchFinanceData = async () => {
    if (!providerId) return;
    try {
      setLoading(true);
      const headers = { ...authHeaders() };

      const [historyRes, pendingRes] = await Promise.all([
        apiClient.get(`${API_BASE}/payments/provider-collection/history?providerId=${providerId}`, { headers, withCredentials: true }),
        apiClient.get(`${API_BASE}/payments/provider-collection/cash/pending-remittance?providerId=${providerId}`, { headers, withCredentials: true }),
      ]);

      if (historyRes.data?.data?.todaySummary) {
        setSummary(historyRes.data.data.todaySummary);
      }

      if (pendingRes.data?.data) {
        setPendingRemittances(pendingRes.data.data.pendingRemittances || []);
        setTotalPendingCash(pendingRes.data.data.totalPendingAmount || 0);
      }
    } catch {
      // Fallback defaults
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchFinanceData();
  }, [providerId]);

  const handleSubmitRemittance = async (remittanceId: string) => {
    const utr = remittanceRef.trim();
    // Never invent a reference: the server clears the due against a real bank
    // transfer, and a made-up UTR would be rejected (or worse, reconciled).
    if (!UTR_PATTERN.test(utr)) {
      alert("Enter the bank UTR / deposit reference (8-30 letters or digits).");
      return;
    }

    try {
      setSubmittingId(remittanceId);
      const headers = { ...authHeaders() };

      await apiClient.post(
        `${API_BASE}/payments/provider-collection/cash/remit`,
        { remittanceId, utr },
        { headers, withCredentials: true }
      );

      setRemittanceRef("");
      await fetchFinanceData();
    } catch (err: any) {
      alert(err?.response?.data?.message || "Failed submitting cash remittance");
    } finally {
      setSubmittingId(null);
    }
  };

  const seenRemittances = pendingRemittances.filter((r) => isPending(r.status) || isSubmitted(r.status));
  const submittedTotal = pendingRemittances
    .filter((r) => isSubmitted(r.status))
    .reduce((sum, r) => sum + (Number(r.amount) || 0), 0);

  return (
    <div className="space-y-6">
      {/* 3-Concept Metric Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {/* Concept 1: Customer Collections (Gross) */}
        <div className="p-6 bg-gradient-to-br from-indigo-900 to-slate-900 text-white rounded-3xl shadow-xl shadow-blue-950/10 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-black uppercase tracking-[0.2em] text-blue-200">
              Today's Customer Collections
            </span>
            <div className="w-9 h-9 rounded-xl bg-white/10 flex items-center justify-center">
              <QrCode className="w-5 h-5 text-white" />
            </div>
          </div>
          <p className="text-3xl font-black">₹{summary.grandTotal}</p>
          <div className="pt-2 border-t border-white/10 flex items-center justify-between text-xs font-bold text-blue-200">
            <span>UPI: ₹{summary.upiTotal}</span>
            <span>Cash: ₹{summary.cashTotal}</span>
          </div>
        </div>

        {/* Concept 2: submitted remittances awaiting reconciliation */}
        <div className="p-6 bg-white border border-slate-100 rounded-3xl shadow-sm space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-black uppercase tracking-[0.2em] text-slate-400">
              Submitted, Awaiting Reconciliation
            </span>
            <div className="w-9 h-9 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center">
              <TrendingUp className="w-5 h-5" />
            </div>
          </div>
          <p className="text-3xl font-black text-slate-800">₹{submittedTotal}</p>
          <p className="text-xs text-slate-400 font-medium">
            Cleared once admin matches the UTR against the bank statement
          </p>
        </div>

        {/* Concept 3: Cash Pending Remittance */}
        <div className={`p-6 rounded-3xl border transition-all space-y-3 ${
          totalPendingCash > 0 ? "bg-amber-50/80 border-amber-200 text-amber-900" : "bg-white border-slate-100 text-slate-800"
        }`}>
          <div className="flex items-center justify-between">
            <span className="text-[10px] font-black uppercase tracking-[0.2em] text-amber-700">
              Cash Pending Remittance
            </span>
            <div className="w-9 h-9 rounded-xl bg-amber-100 text-amber-700 flex items-center justify-center">
              <Banknote className="w-5 h-5" />
            </div>
          </div>
          <p className="text-3xl font-black text-amber-900">₹{totalPendingCash}</p>
          <p className="text-xs text-amber-700 font-medium">
            {totalPendingCash > 0 ? "Requires deposit or wallet settlement" : "No pending cash dues"}
          </p>
        </div>
      </div>

      {/* Pending Cash Remittances Action List */}
      {seenRemittances.length > 0 && (
        <div className="bg-white rounded-3xl border border-slate-100 p-6 shadow-sm space-y-4">
          <div className="flex items-center justify-between border-b border-slate-100 pb-4">
            <h4 className="text-sm font-black text-slate-800 flex items-center gap-2">
              <AlertCircle className="w-4 h-4 text-amber-500" /> Cash Remittances ({seenRemittances.length})
            </h4>
            <span className="text-xs font-bold text-slate-400 uppercase tracking-wider">
              Total Due: ₹{totalPendingCash}
            </span>
          </div>

          <div className="space-y-3">
            {seenRemittances.map((rem: any) => (
              <div key={rem._id} className="p-4 bg-slate-50 rounded-2xl border border-slate-100 flex flex-col md:flex-row md:items-center justify-between gap-4">
                <div>
                  <p className="text-sm font-black text-slate-800">
                    {rem.booking_id ? `Booking #${String(rem.booking_id).slice(-6)}` : 'Platform COD due'}
                  </p>
                  <p className="text-xs text-slate-500 font-medium">
                    Due: ₹{rem.amount} raised {new Date(rem.created_at || rem.createdAt).toLocaleDateString()}
                  </p>
                  <span className={`inline-block mt-1 text-[10px] font-black uppercase tracking-wider px-2.5 py-0.5 rounded-full ${
                    isPending(rem.status) ? 'bg-amber-100 text-amber-800' : 'bg-blue-100 text-blue-800'
                  }`}>
                    {rem.status}
                  </span>
                </div>

                {isPending(rem.status) && (
                  <div className="flex items-center gap-2">
                    <input aria-label="Bank UTR / Deposit Ref"
                      type="text"
                      value={remittanceRef}
                      onChange={(e) => setRemittanceRef(e.target.value)}
                      placeholder="Bank UTR / Deposit Ref"
                      className="h-10 px-3 rounded-xl border border-slate-200 text-xs font-bold text-slate-800 bg-white"
                    />
                    <button type="button"
                      onClick={() => handleSubmitRemittance(rem._id)}
                      disabled={submittingId === rem._id}
                      className="h-10 px-4 bg-[#1D2B83] text-white rounded-xl text-xs font-black uppercase tracking-wider flex items-center gap-1.5 shadow-md shadow-blue-900/10"
                    >
                      {submittingId === rem._id ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Send className="w-3.5 h-3.5" />}
                      Submit
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
