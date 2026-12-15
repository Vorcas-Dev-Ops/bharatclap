"use client";

import React, { useState, useEffect, useCallback } from "react";
import Navbar from "@/components/common/Navbar";
import Footer from "@/components/common/Footer";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  PhoneCall, Clock, CheckCircle2, AlertCircle, Ticket,
  X, Send, BookOpen, AlertTriangle, RefreshCw, Shield
} from "lucide-react";
import { useSettings } from "@/context/SettingsContext";
import { apiClient } from "@/config/api";
import { useAuth } from "@/context/AuthContext";
import { DATE_SHORT } from '@/lib/format';

interface TicketMessage {
  id: string;
  sender_type: "customer" | "admin";
  body: string;
  created_at: string;
}

interface SupportTicket {
  id: string;
  ticket_number?: string | null;
  category?: string | null;
  subject?: string | null;
  status: "open" | "in_progress" | "resolved" | "closed";
  created_at: string;
  description: string;
  booking_id?: string | null;
  messages?: TicketMessage[];
}

const STATUS_LABELS: Record<string, { label: string; bg: string; text: string; border: string }> = {
  open: { label: "Open", bg: "bg-blue-50", text: "text-blue-700", border: "border-blue-200" },
  in_progress: { label: "In Progress", bg: "bg-amber-50", text: "text-amber-700", border: "border-amber-200" },
  resolved: { label: "Resolved", bg: "bg-emerald-50", text: "text-emerald-700", border: "border-emerald-200" },
  closed: { label: "Closed", bg: "bg-slate-100", text: "text-slate-600", border: "border-slate-200" },
};

const ticketCategories = [
  "Booking Issue",
  "Payment Issue",
  "Refund Request",
  "Provider Issue",
  "Customer Issue",
  "Technical Issue",
  "Account Issue",
  "General Enquiry",
];

const selfServiceLinks = [
  { label: "Booking Help", href: "/help?tab=customer" },
  { label: "Payment Help", href: "/help?tab=customer" },
  { label: "Refund Policy", href: "/refund-policy" },
  { label: "Cancellation Policy", href: "/refund-policy" },
  { label: "Provider Guidelines", href: "/provider-guidelines" },
  { label: "Community Guidelines", href: "/community-guidelines" },
  { label: "Privacy Policy", href: "/privacy" },
  { label: "Terms & Conditions", href: "/terms" },
];

const fmtDate = (value?: string | null) => {
  if (!value) return "";
  const d = new Date(value);
  return Number.isNaN(d.getTime())
    ? ""
    : d.toLocaleDateString("en-IN", DATE_SHORT);
};

const SupportPage = () => {
  const {
    platformName,
    supportPhone,
    workingHours,
    emergencyContact,
    supportStatus,
  } = useSettings();
  const router = useRouter();
  const { isAuthenticated } = useAuth();

  const [tickets, setTickets] = useState<SupportTicket[]>([]);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  const [showModal, setShowModal] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [newCategory, setNewCategory] = useState("Booking Issue");
  const [newSubject, setNewSubject] = useState("");
  const [newDescription, setNewDescription] = useState("");
  const [submittedMessage, setSubmittedMessage] = useState("");

  const [openTicket, setOpenTicket] = useState<SupportTicket | null>(null);
  const [threadLoading, setThreadLoading] = useState(false);
  const [replyText, setReplyText] = useState("");
  const [replyBusy, setReplyBusy] = useState(false);

  const loadTickets = useCallback(async () => {
    if (!isAuthenticated) {
      setTickets([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    setListError(null);
    try {
      const res = await apiClient.get("/complaints/my", { params: { limit: 50 } });
      setTickets(res.data?.data || []);
    } catch (err: any) {
      if (err?.response?.status === 401) {
        setListError("Please sign in to view your support tickets.");
      } else {
        setListError(err?.response?.data?.message || "Could not load your support tickets.");
      }
    } finally {
      setLoading(false);
    }
  }, [isAuthenticated]);

  useEffect(() => {
    loadTickets();
  }, [loadTickets]);

  const handleCreateTicket = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!isAuthenticated) {
      router.push("/login?redirect=/user/support");
      return;
    }
    if (!newSubject.trim() || newDescription.trim().length < 5) return;

    setCreating(true);
    setCreateError(null);
    try {
      const res = await apiClient.post("/complaints", {
        subject: newSubject.trim(),
        category: newCategory,
        description: newDescription.trim(),
      });
      const created: SupportTicket = res.data;
      setShowModal(false);
      setNewSubject("");
      setNewDescription("");
      setSubmittedMessage(
        `Ticket ${created?.ticket_number || ""} created successfully! Our support team will reply here and contact you via phone.`.trim()
      );
      setTimeout(() => setSubmittedMessage(""), 8000);
      loadTickets();
    } catch (err: any) {
      setCreateError(err?.response?.data?.message || "Could not submit your ticket. Please try again.");
    } finally {
      setCreating(false);
    }
  };

  const openThread = async (ticket: SupportTicket) => {
    setOpenTicket(ticket);
    setReplyText("");
    setThreadLoading(true);
    try {
      const res = await apiClient.get(`/complaints/${ticket.id}`);
      setOpenTicket(res.data?.data || ticket);
    } catch {
      // keep the list-level view if the detail fetch fails
    } finally {
      setThreadLoading(false);
    }
  };

  const handleReply = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!openTicket || !replyText.trim() || replyBusy) return;
    setReplyBusy(true);
    try {
      await apiClient.post(`/complaints/${openTicket.id}/messages`, { body: replyText.trim() });
      setReplyText("");
      const res = await apiClient.get(`/complaints/${openTicket.id}`);
      setOpenTicket(res.data?.data || openTicket);
      loadTickets();
    } catch (err: any) {
      setCreateError(err?.response?.data?.message || "Could not send your reply.");
    } finally {
      setReplyBusy(false);
    }
  };

  return (
    <main className="min-h-screen bg-slate-50 font-sans">
      <Navbar />

      <div className="max-w-6xl mx-auto px-4 sm:px-6 py-10 space-y-10">
        
        {/* Header */}
        <div className="text-center sm:text-left space-y-1">
          <span className="px-3 py-1 bg-blue-50 text-[#1D2B83] text-[11px] font-black uppercase tracking-widest rounded-full border border-blue-100">
            Official Support Hub
          </span>
          <h1 className="text-3xl sm:text-4xl font-black text-slate-900 tracking-tight">{platformName} Support Center</h1>
          <p className="text-xs sm:text-sm text-slate-500 font-medium">
            Get instant phone assistance or submit an internal ticket for tracking.
          </p>
        </div>

        {submittedMessage && (
          <div className="p-4 bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs font-bold rounded-2xl flex items-center gap-3">
            <CheckCircle2 className="w-5 h-5 text-emerald-600 flex-shrink-0" />
            <span>{submittedMessage}</span>
          </div>
        )}

        {/* Primary Support Channel Banner with Live Status */}
        <div className="bg-gradient-to-r from-[#1D2B83] to-[#2A3DA8] rounded-3xl p-6 sm:p-8 text-white shadow-xl flex flex-col md:flex-row items-center justify-between gap-6 border border-blue-900">
          <div className="space-y-3 text-center md:text-left">
            <div className="flex flex-wrap items-center justify-center md:justify-start gap-2">
              <div className={`inline-flex items-center gap-2 px-3 py-1 text-xs font-black uppercase tracking-widest rounded-full border ${supportStatus.bgColor} ${supportStatus.textColor}`}>
                {supportStatus.badge}
              </div>
              <span className="text-xs text-blue-200 font-semibold">• Response Time: {supportStatus.expectedResponseTime}</span>
            </div>

            <h2 className="text-2xl sm:text-3xl font-black tracking-tight">📞 Phone Support (Official Helpline)</h2>
            <div className="space-y-1 text-xs sm:text-sm text-blue-100">
              <p className="flex items-center justify-center md:justify-start gap-2">
                <Clock className="w-4 h-4 text-emerald-300" />
                <strong>Operating Hours:</strong> {workingHours}
              </p>
            </div>
          </div>

          {supportPhone && (
            <a
              href={`tel:${supportPhone.replace(/[^0-9+]/g, '')}`}
              className="px-8 py-4 bg-emerald-500 hover:bg-emerald-600 text-white rounded-2xl font-black text-sm uppercase tracking-wider flex items-center gap-3 shadow-xl transition-all active:scale-95 flex-shrink-0"
            >
              <PhoneCall className="w-5 h-5" /> Call {supportPhone}
            </a>
          )}
        </div>

        {/* Self-Service Help Links Grid */}
        <div className="space-y-4">
          <h2 className="text-sm font-black text-slate-900 uppercase tracking-widest flex items-center gap-2">
            <BookOpen className="w-4 h-4 text-[#1D2B83]" /> Self-Service Help &amp; Policies
          </h2>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {selfServiceLinks.map((item) => (
              <Link
                key={item.label}
                href={item.href}
                className="p-4 bg-white hover:bg-blue-50/50 border border-slate-200/80 rounded-2xl text-xs font-bold text-slate-800 hover:text-[#1D2B83] hover:border-blue-200 transition-all shadow-sm flex items-center justify-between"
              >
                <span>{item.label}</span>
                <span className="text-slate-400">→</span>
              </Link>
            ))}
          </div>
        </div>

        {/* Ticket Management Section */}
        <div className="bg-white rounded-3xl border border-slate-200/80 shadow-sm overflow-hidden">
          <div className="p-6 border-b border-slate-100 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
            <div>
              <h2 className="text-lg font-black text-slate-900 flex items-center gap-2">
                <Ticket className="w-5 h-5 text-[#1D2B83]" /> Your Support Tickets
              </h2>
              <p className="text-xs text-slate-500 font-medium">
                Submit an internal ticket if call lines are busy or for detailed transaction audits.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button type="button"
                onClick={loadTickets}
                disabled={loading}
                className="px-3 py-2.5 bg-white border border-slate-200 text-slate-500 rounded-xl text-xs font-bold hover:bg-slate-50 transition-all flex items-center gap-1.5 disabled:opacity-50"
                title="Refresh tickets"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
              </button>
              <button type="button"
                onClick={() => setShowModal(true)}
                className="px-5 py-2.5 bg-[#1D2B83] hover:bg-blue-900 text-white rounded-xl text-xs font-black uppercase tracking-wider transition-all shadow-md active:scale-95"
              >
                + Raise New Ticket
              </button>
            </div>
          </div>

          {/* Ticket List */}
          <div className="divide-y divide-slate-100">
            {!isAuthenticated ? (
              <div className="p-10 text-center space-y-3">
                <Shield className="w-6 h-6 text-slate-300 mx-auto" />
                <p className="text-xs font-bold text-slate-500">Sign in to raise and track support tickets.</p>
                <Link href="/login?redirect=/user/support" className="inline-block px-4 py-2 bg-[#1D2B83] text-white text-xs font-black uppercase tracking-wider rounded-xl">
                  Sign in
                </Link>
              </div>
            ) : loading && tickets.length === 0 ? (
              <div className="p-6 space-y-3">
                {[...Array(3)].map((_, i) => (
                  <div key={i} className="h-16 bg-slate-50 rounded-2xl animate-pulse" />
                ))}
              </div>
            ) : listError ? (
              <div className="p-6 flex items-start gap-3">
                <AlertCircle className="w-5 h-5 text-rose-500 mt-0.5 shrink-0" />
                <div>
                  <p className="text-xs font-bold text-rose-700">{listError}</p>
                  <button type="button" onClick={loadTickets} className="mt-1 text-xs font-bold text-[#1D2B83] underline">Retry</button>
                </div>
              </div>
            ) : tickets.length === 0 ? (
              <div className="p-10 text-center text-slate-400 font-medium text-xs">
                No support tickets yet. Raise one and it will appear here with its full reply thread.
              </div>
            ) : (
              tickets.map((t) => {
                const style = STATUS_LABELS[t.status] || STATUS_LABELS.open;
                return (
                  <button type="button"
                    key={t.id}
                    onClick={() => openThread(t)}
                    className="w-full text-left p-6 hover:bg-slate-50/60 transition-colors flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4"
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-black text-[#1D2B83]">{t.ticket_number || `#${t.id.slice(-6).toUpperCase()}`}</span>
                        <span className="text-xs font-semibold text-slate-400">• {t.category || "General Enquiry"}</span>
                        <span className="text-xs text-slate-400">• {fmtDate(t.created_at)}</span>
                      </div>
                      <h3 className="text-sm font-bold text-slate-900">{t.subject || t.description.slice(0, 80)}</h3>
                      <p className="text-xs text-slate-600 leading-relaxed line-clamp-2">{t.description}</p>
                    </div>
                    <span className={`px-3 py-1 rounded-full text-xs font-black border ${style.bg} ${style.text} ${style.border} flex-shrink-0`}>
                      {style.label}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>

        {/* Emergency Escalation Footer Note — never rendered with an unconfigured number */}
        {(emergencyContact || supportPhone) && (
          <div className="p-6 bg-slate-900 rounded-3xl text-white flex flex-col sm:flex-row items-center justify-between gap-4">
            <div className="space-y-1 text-center sm:text-left">
              <h4 className="text-xs font-black uppercase tracking-widest text-emerald-400 flex items-center justify-center sm:justify-start gap-2">
                <AlertTriangle className="w-4 h-4" /> Emergency On-Site Safety
              </h4>
              <p className="text-xs text-slate-300">
                For urgent safety issues during active job execution, dial <code>{emergencyContact || supportPhone}</code> immediately for rapid escalation.
              </p>
            </div>
            <a
              href={`tel:${(emergencyContact || supportPhone).replace(/[^0-9+]/g, '')}`}
              className="px-5 py-2.5 bg-red-600 hover:bg-red-700 text-white rounded-xl text-xs font-black uppercase tracking-wider flex-shrink-0"
            >
              Emergency Call 📞
            </a>
          </div>
        )}

      </div>

      {/* Ticket Detail / Thread Modal */}
      {openTicket && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4" onClick={() => setOpenTicket(null)}>
          <div className="bg-white rounded-3xl max-w-lg w-full p-6 space-y-4 shadow-2xl max-h-[85vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div>
                <p className="text-xs font-black text-[#1D2B83]">
                  {openTicket.ticket_number || `#${openTicket.id.slice(-6).toUpperCase()}`}
                  <span className="text-slate-400 font-semibold"> • {openTicket.category || "General Enquiry"}</span>
                </p>
                <h3 className="text-base font-black text-slate-900">{openTicket.subject || openTicket.description.slice(0, 80)}</h3>
              </div>
              <button type="button" onClick={() => setOpenTicket(null)} className="text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto space-y-3 pr-1">
              <div className="p-3 bg-slate-50 rounded-xl">
                <p className="text-[10px] font-black text-slate-400 uppercase tracking-wider mb-1">
                  You • {fmtDate(openTicket.created_at)}
                </p>
                <p className="text-xs text-slate-700 leading-relaxed whitespace-pre-wrap">{openTicket.description}</p>
              </div>
              {threadLoading && (
                <p className="text-xs text-slate-400 font-medium text-center py-2">Loading replies…</p>
              )}
              {(openTicket.messages || []).map((m) => (
                <div key={m.id} className={`p-3 rounded-xl ${m.sender_type === "admin" ? "bg-blue-50 ml-6" : "bg-slate-50 mr-6"}`}>
                  <p className="text-[10px] font-black text-slate-400 uppercase tracking-wider mb-1">
                    {m.sender_type === "admin" ? "BharatClap Support" : "You"} • {fmtDate(m.created_at)}
                  </p>
                  <p className="text-xs text-slate-700 leading-relaxed whitespace-pre-wrap">{m.body}</p>
                </div>
              ))}
            </div>

            {openTicket.status !== "closed" ? (
              <form onSubmit={handleReply} className="flex items-center gap-2 border-t border-slate-100 pt-3">
                <input aria-label="Add a reply for the support team"
                  type="text"
                  value={replyText}
                  onChange={(e) => setReplyText(e.target.value)}
                  placeholder="Add a reply for the support team…"
                  className="flex-1 p-3 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-200"
                />
                <button
                  type="submit"
                  disabled={replyBusy || !replyText.trim()}
                  className="p-3 bg-[#1D2B83] hover:bg-blue-900 text-white rounded-xl disabled:opacity-50 transition-all"
                  title="Send reply"
                >
                  <Send className="w-4 h-4" />
                </button>
              </form>
            ) : (
              <p className="text-xs text-slate-400 font-medium text-center">This ticket is closed. Raise a new one if you need more help.</p>
            )}
          </div>
        </div>
      )}

      {/* Ticket Modal */}
      {showModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl max-w-lg w-full p-6 sm:p-8 space-y-6 shadow-2xl animate-in fade-in zoom-in duration-200">
            <div className="flex items-center justify-between border-b border-slate-100 pb-4">
              <h3 className="text-lg font-black text-slate-900">Raise Support Ticket</h3>
              <button type="button" onClick={() => setShowModal(false)} className="text-slate-400 hover:text-slate-700">
                <X className="w-5 h-5" />
              </button>
            </div>

            {createError && (
              <div className="p-3 bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold rounded-xl flex items-start gap-2">
                <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                {createError}
              </div>
            )}

            <form onSubmit={handleCreateTicket} className="space-y-4">
              <div>
                <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1">Issue Category</label>
                <select
                  value={newCategory}
                  onChange={(e) => setNewCategory(e.target.value)}
                  className="w-full p-3 bg-slate-50 border border-slate-200 rounded-xl text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-200"
                >
                  {ticketCategories.map((cat) => (
                    <option key={cat} value={cat}>{cat}</option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1">Subject</label>
                <input aria-label="Short title of your issue (e.g. Payment deducted twice)"
                  type="text"
                  required
                  maxLength={200}
                  value={newSubject}
                  onChange={(e) => setNewSubject(e.target.value)}
                  placeholder="Short title of your issue (e.g. Payment deducted twice)"
                  className="w-full p-3 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-200"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 uppercase tracking-wider mb-1">Description</label>
                <textarea
                  required
                  minLength={5}
                  maxLength={4000}
                  rows={4}
                  value={newDescription}
                  onChange={(e) => setNewDescription(e.target.value)}
                  placeholder="Provide detailed information including booking ID or transaction reference..."
                  className="w-full p-3 bg-slate-50 border border-slate-200 rounded-xl text-xs font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-200"
                ></textarea>
              </div>

              <div className="pt-2 flex justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setShowModal(false)}
                  className="px-5 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-xl text-xs font-bold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={creating}
                  className="px-6 py-2.5 bg-[#1D2B83] hover:bg-blue-900 text-white rounded-xl text-xs font-black uppercase tracking-wider flex items-center gap-2 disabled:opacity-60"
                >
                  <Send className="w-4 h-4" /> {creating ? "Submitting…" : "Submit Ticket"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <Footer />
    </main>
  );
};

export default SupportPage;
