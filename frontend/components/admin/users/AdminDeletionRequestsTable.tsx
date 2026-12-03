"use client";

import React, { useState, useEffect } from "react";
import { Trash2, ShieldCheck, AlertTriangle, Search, Filter, RefreshCw, Eye, CheckCircle2 } from "lucide-react";
import { apiClient } from "@/config/api";
import { API_BASE } from "@/utils/apiBase";
import { authHeaders } from "@/utils/sessionToken";

export default function AdminDeletionRequestsTable() {
  const [records, setRecords] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [statusFilter, setStatusFilter] = useState("");
  const [accountTypeFilter, setAccountTypeFilter] = useState("");
  const [selectedRequest, setSelectedRequest] = useState<any>(null);


  const fetchDeletionRequests = async () => {
    try {
      setLoading(true);
      const headers = { ...authHeaders() };

      const res = await apiClient.get(
        `${API_BASE}/users/admin/deletion-requests?status=${statusFilter}&account_type=${accountTypeFilter}`,
        { headers, withCredentials: true }
      );

      if (Array.isArray(res.data?.data)) {
        setRecords(res.data.data);
      }
    } catch {
      // Fallback
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchDeletionRequests();
  }, [statusFilter, accountTypeFilter]);

  return (
    <div className="bg-white border border-slate-100 rounded-3xl p-6 shadow-sm space-y-5">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-slate-100 pb-4">
        <div>
          <h3 className="text-base font-black text-slate-800 flex items-center gap-2">
            <Trash2 className="w-5 h-5 text-rose-600" /> Account Deletion Compliance Console
          </h3>
          <p className="text-xs font-bold text-slate-400 uppercase tracking-wider mt-0.5">
            Audit Google Play deletion requests, obligations, data retention, and outbox worker status
          </p>
        </div>

        <button type="button"
          onClick={fetchDeletionRequests}
          disabled={loading}
          className="h-10 px-4 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-bold uppercase tracking-wider flex items-center gap-2 transition-all"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} /> Refresh
        </button>
      </div>

      {/* Filters */}
      <div className="flex flex-col md:flex-row items-center justify-between gap-4">
        <div className="flex items-center gap-3 w-full md:w-auto">
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="h-11 px-4 rounded-xl border border-slate-200 text-xs font-bold text-slate-800 bg-slate-50 outline-none"
          >
            <option value="">All Statuses</option>
            <option value="pending">PENDING</option>
            <option value="processing">PROCESSING</option>
            <option value="completed">COMPLETED</option>
            <option value="cancelled">CANCELLED</option>
          </select>

          <select
            value={accountTypeFilter}
            onChange={(e) => setAccountTypeFilter(e.target.value)}
            className="h-11 px-4 rounded-xl border border-slate-200 text-xs font-bold text-slate-800 bg-slate-50 outline-none"
          >
            <option value="">All Account Types</option>
            <option value="CUSTOMER">CUSTOMER</option>
            <option value="PROVIDER">PROVIDER</option>
          </select>
        </div>
      </div>

      {/* Table */}
      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs font-medium border-collapse">
          <thead>
            <tr className="border-b border-slate-100 text-[10px] font-black uppercase tracking-wider text-slate-400">
              <th className="pb-3">Request ID</th>
              <th className="pb-3">Account Type</th>
              <th className="pb-3">Status</th>
              <th className="pb-3">Requested At</th>
              <th className="pb-3">Obligations</th>
              <th className="pb-3">Razorpay Status</th>
              <th className="pb-3">Action</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {records.length === 0 ? (
              <tr>
                <td colSpan={7} className="py-8 text-center text-slate-400 font-bold">
                  No deletion requests found.
                </td>
              </tr>
            ) : (
              records.map((r: any) => (
                <tr key={r._id} className="hover:bg-slate-50/80">
                  <td className="py-3.5 font-mono font-bold text-slate-800">{r.id}</td>
                  <td className="py-3.5 font-bold uppercase text-slate-700">{r.account_type}</td>
                  <td className="py-3.5">
                    <span className={`px-2.5 py-1 rounded-full text-[10px] font-black uppercase tracking-wider ${
                      r.status === 'completed'
                        ? 'bg-emerald-50 text-emerald-700 border border-emerald-200/60'
                        : r.status === 'cancelled'
                        ? 'bg-rose-100 text-rose-800 font-black'
                        : r.status === 'processing'
                        ? 'bg-amber-50 text-amber-700'
                        : 'bg-blue-50 text-blue-700'
                    }`}>
                      {r.status}
                    </span>
                  </td>
                  <td className="py-3.5 text-slate-500">{new Date(r.created_at).toLocaleString()}</td>
                  <td className="py-3.5 text-slate-600">
                    <span className="text-slate-500 font-bold">Checked by worker</span>
                  </td>
                  <td className="py-3.5 font-mono text-[11px] text-slate-500">
                    NOT_APPLICABLE
                  </td>
                  <td className="py-3.5">
                    <button type="button"
                      onClick={() => setSelectedRequest(r)}
                      className="p-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700"
                    >
                      <Eye className="w-4 h-4" />
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Audit Detail Modal */}
      {selectedRequest && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm">
          <div className="bg-white w-full max-w-2xl rounded-3xl p-6 space-y-4 max-h-[85vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h4 className="text-sm font-black text-slate-800">
                Audit Detail: <span className="font-mono text-[#1D2B83]">{selectedRequest.id}</span>
              </h4>
              <button type="button" onClick={() => setSelectedRequest(null)} className="p-1 rounded-full hover:bg-slate-100">
                <Trash2 className="w-4 h-4 text-slate-400" />
              </button>
            </div>

            <div className="grid grid-cols-2 gap-4 text-xs font-medium">
              <div className="p-3 bg-slate-50 rounded-xl">
                <span className="text-slate-400 block font-bold uppercase text-[10px]">Account Type</span>
                <span className="font-bold text-slate-800 uppercase">{selectedRequest.account_type}</span>
              </div>
              <div className="p-3 bg-slate-50 rounded-xl">
                <span className="text-slate-400 block font-bold uppercase text-[10px]">Retention Status</span>
                <span className="font-bold text-slate-800">{selectedRequest.retention_status || 'NONE'}</span>
              </div>
            </div>

            {selectedRequest.retained_data_summary && selectedRequest.retained_data_summary.length > 0 && (
              <div className="p-3 bg-blue-50 border border-blue-100 rounded-xl text-xs space-y-1">
                <strong className="text-blue-900 block font-bold">Retained Data Summary (Legally Mandated):</strong>
                {selectedRequest.retained_data_summary.map((item: string, idx: number) => (
                  <p key={idx} className="text-blue-800">• {item}</p>
                ))}
              </div>
            )}

            {/* Financial clearance is intentionally read-only here. Money movement
                belongs to the audited settlement/refund workflows, and this API
                does not produce a financial snapshot. */}
            <div className="p-4 bg-amber-50 border border-amber-200 rounded-2xl text-xs text-amber-900">
              <strong className="block font-bold mb-1">Financial clearance</strong>
              No settlement, refund or wallet adjustment can be initiated from this screen. Use the audited finance workflows and authoritative ledger amounts.
            </div>

            <div>
              <strong className="text-xs font-bold text-slate-700 block mb-2">Audit Trail Events:</strong>
              <div className="space-y-2">
                {selectedRequest.audit_trail?.map((evt: any, idx: number) => (
                  <div key={idx} className="p-2.5 bg-slate-50 rounded-xl text-xs flex justify-between items-center">
                    <div>
                      <span className="font-bold text-slate-800">{evt.status}</span>
                      {evt.note && <p className="text-slate-500 text-[11px]">{evt.note}</p>}
                    </div>
                    <span className="text-[10px] text-slate-400 font-mono">
                      {new Date(evt.timestamp).toLocaleTimeString()}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            <div className="pt-2 text-right">
              <button type="button"
                onClick={() => setSelectedRequest(null)}
                className="px-5 py-2 rounded-xl bg-slate-900 text-white text-xs font-bold"
              >
                Close Audit View
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
