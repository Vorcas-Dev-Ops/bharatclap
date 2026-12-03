"use client";

import React from "react";
import { CreditCard, ShieldCheck } from "lucide-react";

interface PaymentMethodSelectionProps {
  paymentMethod: "online";
  setPaymentMethod: (method: "online") => void;
}

export default function PaymentMethodSelection({
  paymentMethod,
  setPaymentMethod
}: PaymentMethodSelectionProps) {
  return (
    <section className="space-y-4">
      <div className="flex items-center gap-2 text-[10px] font-black uppercase tracking-[0.2em] text-slate-400 mb-2">
        <CreditCard className="w-3.5 h-3.5" /> Payment Method
      </div>

      {/* Pay Online is the only rail: Cash on Delivery has been discontinued
          for new bookings. Service charges are settled up front; any on-site
          scope change is repriced and collected digitally. */}
      <button
        type="button"
        onClick={() => setPaymentMethod("online")}
        className={`w-full flex items-start gap-4 p-5 rounded-[1.75rem] border-2 transition-all text-left ${
          paymentMethod === "online"
            ? "bg-white border-[#1D2B83] shadow-xl shadow-blue-900/5"
            : "bg-white border-slate-100 opacity-70 hover:opacity-100"
        }`}
      >
        <div className={`w-11 h-11 rounded-2xl flex items-center justify-center shrink-0 ${paymentMethod === "online" ? "bg-[#1D2B83] text-white" : "bg-slate-100 text-slate-400"}`}>
          <ShieldCheck className="w-5.5 h-5.5" />
        </div>
        <div className="flex-1">
          <h4 className="text-sm font-black text-slate-800">Pay Online</h4>
          <p className="text-[11px] font-medium text-slate-500 mt-1 leading-snug">
            Pay securely through UPI, Card or Netbanking. If the scope changes
            on site, the provider reprices it and any difference is settled
            digitally — no cash handling.
          </p>
        </div>
      </button>
    </section>
  );
}
