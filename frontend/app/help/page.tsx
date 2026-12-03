"use client";

import React, { useState } from "react";
import Navbar from "@/components/common/Navbar";
import Footer from "@/components/common/Footer";
import { Search, ChevronDown, ChevronUp, User, Briefcase, HelpCircle, PhoneCall, Clock, Eye, Flame, History } from "lucide-react";
import { useSettings } from "@/context/SettingsContext";
import { HELP_FAQS } from "@/data/helpFaqs";

const faqs = HELP_FAQS;

export default function HelpCenterPage() {
  const { platformName, supportPhone, workingHours, policiesVersion, lastUpdated } = useSettings();
  const [activeTab, setActiveTab] = useState<"all" | "customer" | "provider" | "general">("all");
  const [query, setQuery] = useState("");
  const [openId, setOpenId] = useState<string | null>(null);
  const [recentlyViewed, setRecentlyViewed] = useState<string[]>([]);

  const handleToggleFaq = (id: string, qText: string) => {
    const isOpening = openId !== id;
    setOpenId(isOpening ? id : null);
    if (isOpening && !recentlyViewed.includes(qText)) {
      setRecentlyViewed((prev) => [qText, ...prev.slice(0, 4)]);
    }
  };

  const filteredFaqs = faqs.filter((item) => {
    const matchesTab = activeTab === "all" || item.category === activeTab;
    const matchesSearch = item.q.toLowerCase().includes(query.toLowerCase()) || item.a.toLowerCase().includes(query.toLowerCase());
    return matchesTab && matchesSearch;
  });

  const popularArticles = faqs.filter((f) => f.popular);

  return (
    <main className="min-h-screen bg-slate-50 font-sans">
      <Navbar />

      {/* Hero Header */}
      <section className="bg-gradient-to-r from-[#1D2B83] to-[#2A3DA8] text-white py-14 px-4 sm:px-6 text-center relative overflow-hidden">
        <div className="max-w-4xl mx-auto space-y-4 relative z-10">
          <div className="flex items-center justify-center gap-2">
            <span className="px-3 py-1 bg-white/10 text-blue-200 text-[11px] font-black uppercase tracking-widest rounded-full border border-white/20">
              24/7 Self-Service Knowledge Base
            </span>
            <span className="px-2.5 py-1 bg-blue-900/60 text-blue-300 text-[10px] font-mono rounded-full border border-blue-700">
              Version {policiesVersion}
            </span>
          </div>
          <h1 className="text-3xl sm:text-5xl font-black tracking-tight">How can we help you on {platformName}?</h1>
          <p className="text-blue-100 text-xs sm:text-sm font-medium max-w-xl mx-auto">
            Search topics or select categories below. Last updated: <strong>{lastUpdated}</strong>.
          </p>

          {/* Search bar */}
          <div className="relative max-w-2xl mx-auto mt-6">
            <Search className="absolute left-4 top-1/2 -translate-y-1/2 w-5 h-5 text-slate-400" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search help topics (e.g. refund, OTP, KYC, wallet, cancellation)..."
              className="w-full pl-12 pr-4 py-3.5 bg-white text-slate-900 placeholder-slate-400 rounded-2xl text-sm font-semibold focus:outline-none focus:ring-4 focus:ring-blue-300 shadow-lg"
            />
          </div>
        </div>
      </section>

      {/* Main Content */}
      <div className="max-w-5xl mx-auto px-4 sm:px-6 py-10 space-y-8">
        
        {/* Popular Articles Carousel Strip */}
        <div className="bg-white p-6 rounded-3xl border border-slate-200/80 shadow-sm space-y-3">
          <h2 className="text-xs font-black uppercase tracking-widest text-[#1D2B83] flex items-center gap-2">
            <Flame className="w-4 h-4 text-amber-500" /> Popular Help Topics
          </h2>
          <div className="flex gap-3 overflow-x-auto pb-2 scrollbar-none">
            {popularArticles.map((art) => (
              <button type="button"
                key={art.id}
                onClick={() => {
                  setActiveTab("all");
                  setQuery(art.q);
                  setOpenId(art.id);
                }}
                className="flex-shrink-0 p-3 bg-slate-50 hover:bg-blue-50/60 border border-slate-200 rounded-2xl text-left text-xs font-bold text-slate-800 hover:text-[#1D2B83] transition-all max-w-xs shadow-xs"
              >
                🔥 {art.q}
              </button>
            ))}
          </div>
        </div>

        {/* Recently Viewed */}
        {recentlyViewed.length > 0 && (
          <div className="bg-blue-50/50 p-4 rounded-2xl border border-blue-100 space-y-2">
            <h3 className="text-[11px] font-black uppercase tracking-wider text-[#1D2B83] flex items-center gap-1.5">
              <History className="w-3.5 h-3.5 text-blue-600" /> Recently Viewed
            </h3>
            <ul className="flex flex-wrap gap-2 text-xs text-slate-700 font-medium">
              {recentlyViewed.map((qText, i) => (
                <li key={i} className="px-3 py-1 bg-white rounded-lg border border-slate-200">
                  {qText}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Category Tabs */}
        <div className="flex flex-wrap justify-center gap-3">
          <button type="button"
            onClick={() => setActiveTab("all")}
            className={`px-5 py-2.5 rounded-2xl text-xs font-black transition-all flex items-center gap-2 ${
              activeTab === "all" ? "bg-[#1D2B83] text-white shadow-md" : "bg-white text-slate-600 border border-slate-200 hover:border-slate-300"
            }`}
          >
            <HelpCircle className="w-4 h-4" /> All FAQs ({faqs.length})
          </button>
          <button type="button"
            onClick={() => setActiveTab("customer")}
            className={`px-5 py-2.5 rounded-2xl text-xs font-black transition-all flex items-center gap-2 ${
              activeTab === "customer" ? "bg-[#1D2B83] text-white shadow-md" : "bg-white text-slate-600 border border-slate-200 hover:border-slate-300"
            }`}
          >
            <User className="w-4 h-4" /> Customer Help
          </button>
          <button type="button"
            onClick={() => setActiveTab("provider")}
            className={`px-5 py-2.5 rounded-2xl text-xs font-black transition-all flex items-center gap-2 ${
              activeTab === "provider" ? "bg-[#1D2B83] text-white shadow-md" : "bg-white text-slate-600 border border-slate-200 hover:border-slate-300"
            }`}
          >
            <Briefcase className="w-4 h-4" /> Provider Help
          </button>
          <button type="button"
            onClick={() => setActiveTab("general")}
            className={`px-5 py-2.5 rounded-2xl text-xs font-black transition-all flex items-center gap-2 ${
              activeTab === "general" ? "bg-[#1D2B83] text-white shadow-md" : "bg-white text-slate-600 border border-slate-200 hover:border-slate-300"
            }`}
          >
            <HelpCircle className="w-4 h-4" /> General &amp; Security
          </button>
        </div>

        {/* FAQs Accordion */}
        <div className="bg-white rounded-3xl border border-slate-200/80 shadow-sm overflow-hidden divide-y divide-slate-100">
          {filteredFaqs.length === 0 ? (
            <div className="p-12 text-center text-slate-400 font-medium text-sm">
              No matching questions found for &quot;{query}&quot;. Please call support directly.
            </div>
          ) : (
            filteredFaqs.map((faq) => {
              const isOpen = openId === faq.id;
              return (
                <div key={faq.id} className="group">
                  <button type="button"
                    onClick={() => handleToggleFaq(faq.id, faq.q)}
                    className="w-full px-6 py-5 flex items-center justify-between text-left hover:bg-slate-50 transition-colors"
                  >
                    <span className="text-sm sm:text-base font-bold text-slate-900 group-hover:text-[#1D2B83] pr-4 flex items-center gap-2">
                      {faq.popular && <span className="text-xs">🔥</span>}
                      {faq.q}
                    </span>
                    <div className={`w-8 h-8 rounded-xl flex items-center justify-center flex-shrink-0 transition-transform ${isOpen ? "bg-[#1D2B83] text-white" : "bg-slate-100 text-slate-500"}`}>
                      {isOpen ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                    </div>
                  </button>
                  {isOpen && (
                    <div className="px-6 pb-6 text-xs sm:text-sm text-slate-600 leading-relaxed bg-blue-50/40 border-l-4 border-[#1D2B83]">
                      <p className="pt-3">{faq.a}</p>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Call Support Banner */}
        <div className="bg-gradient-to-r from-blue-900 to-[#1D2B83] p-8 rounded-3xl text-white flex flex-col sm:flex-row items-center justify-between gap-6 shadow-xl">
          <div className="space-y-1 text-center sm:text-left">
            <h3 className="text-xl font-black">Still need immediate help?</h3>
            <p className="text-xs text-blue-200">Our official helpline is available {workingHours}.</p>
          </div>
          {supportPhone ? (
            <a
              href={`tel:${supportPhone.replace(/[^0-9+]/g, '')}`}
              className="px-6 py-3.5 bg-emerald-500 hover:bg-emerald-600 text-white rounded-2xl font-black text-xs uppercase tracking-wider flex items-center gap-2 shadow-lg transition-transform active:scale-95 flex-shrink-0"
            >
              <PhoneCall className="w-4 h-4" /> Call {supportPhone}
            </a>
          ) : (
            <a
              href="/support"
              className="px-6 py-3.5 bg-emerald-500 hover:bg-emerald-600 text-white rounded-2xl font-black text-xs uppercase tracking-wider flex items-center gap-2 shadow-lg transition-transform active:scale-95 flex-shrink-0"
            >
              <PhoneCall className="w-4 h-4" /> Contact Support
            </a>
          )}
        </div>
      </div>

      <Footer />
    </main>
  );
}
