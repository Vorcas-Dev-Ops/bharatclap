"use client";

import React, { useEffect, useState } from 'react';
import Navbar from '@/components/common/Navbar';
import Footer from '@/components/common/Footer';
import { useSettings } from '@/context/SettingsContext';
import { apiClient } from '@/config/api';

// Mirrors GET /api/bookings/cancellation-policy — the SAME active grace-policy
// row the server prices real cancellations from. Never invented numbers: if the
// fetch fails, the page falls back to copy without figures and defers to the
// fee shown at cancellation time (the Urban Company model).
interface CancellationPolicy {
  available: boolean;
  policy_version?: number;
  free_cancel_minutes?: number;
  cancel_fee?: number;
  dispatch_timeout_minutes?: number;
}

export default function RefundPolicyPage() {
  const {
    platformName,
    supportPhone,
    supportEmail,
    policiesVersion,
    lastUpdated,
  } = useSettings();

  const [policy, setPolicy] = useState<CancellationPolicy | null>(null);

  useEffect(() => {
    let cancelled = false;
    apiClient
      .get('/bookings/cancellation-policy')
      .then((res) => {
        if (!cancelled) setPolicy(res.data || null);
      })
      .catch(() => {
        if (!cancelled) setPolicy({ available: false });
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const live = policy?.available ? policy : null;

  const docId = `DOC-RFND-2026-${(policiesVersion || 'V0').toUpperCase()}`;

  return (
    <main className="min-h-screen bg-slate-50 font-sans">
      <Navbar />
      <div className="max-w-4xl mx-auto px-4 sm:px-6 py-12 sm:py-16 text-slate-800">
        
        {/* Compliance Header Block */}
        <div className="mb-10 text-center sm:text-left space-y-3">
          <div className="flex flex-wrap items-center justify-center sm:justify-start gap-2">
            <span className="px-3 py-1 bg-blue-50 text-[#1D2B83] text-[11px] font-black uppercase tracking-widest rounded-full border border-blue-100">
              Cancellation &amp; Refund Rules
            </span>
            <span className="px-2.5 py-1 bg-slate-100 text-slate-700 text-[10px] font-mono font-bold rounded-full border border-slate-200">
              {docId}
            </span>
            <span className="px-2.5 py-1 bg-emerald-50 text-emerald-700 text-[10px] font-mono font-bold rounded-full border border-emerald-200">
              Version {policiesVersion}
              {live?.policy_version ? ` · Rules v${live.policy_version}` : ''}
            </span>
          </div>
          <h1 className="text-3xl sm:text-4xl font-black text-slate-900 tracking-tight">Refund &amp; Cancellation Policy</h1>
          <p className="text-xs sm:text-sm text-slate-500 font-medium">
            Effective Date: <strong>August 7, 2026</strong> | Last Updated: <strong>{lastUpdated}</strong>
          </p>
        </div>

        <div className="space-y-8 text-sm leading-relaxed text-slate-700">
          {/* 1. Customer cancellations — the three real stages */}
          <section className="bg-white p-6 sm:p-8 rounded-3xl border border-slate-200/80 shadow-sm space-y-4">
            <h2 className="text-lg font-black text-slate-900 flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-[#1D2B83]"></span>
              1. Cancelling Your Booking
            </h2>
            <p className="text-xs text-slate-600">
              What a cancellation costs depends on how far your booking has progressed.
              The exact amount, if any, is always shown on screen before you confirm the
              cancellation — you are never charged a fee you have not seen first.
            </p>
            <div className="space-y-3 text-xs text-slate-600">
              <div className="p-4 bg-emerald-50 rounded-2xl border border-emerald-100">
                <strong className="text-emerald-900">Before a professional is assigned — always free.</strong>
                <p className="text-emerald-800 mt-1">
                  Cancel while your booking is still pending or searching for a professional
                  and there is no cancellation fee. 100% of any prepaid amount is queued for refund.
                </p>
              </div>
              <div className="p-4 bg-blue-50 rounded-2xl border border-blue-100">
                <strong className="text-blue-900">Right after booking — free grace window.</strong>
                <p className="text-blue-800 mt-1">
                  {live ? (
                    <>Cancellations within <strong>{live.free_cancel_minutes} minutes</strong> of making the
                    booking are free, even once a professional has accepted.</>
                  ) : (
                    <>A short free grace window applies from the moment you book; the remaining
                    free time and the exact fee are shown on your booking.</>
                  )}
                </p>
              </div>
              <div className="p-4 bg-amber-50 rounded-2xl border border-amber-100">
                <strong className="text-amber-900">After the grace window, while the professional is assigned or on the way.</strong>
                <p className="text-amber-800 mt-1">
                  {live ? (
                    <>A flat cancellation fee of <strong>₹{live.cancel_fee}</strong> is deducted from your
                    refund, to compensate the professional for reserved time and travel.</>
                  ) : (
                    <>A cancellation fee is deducted from your refund to compensate the professional
                    for reserved time and travel. The exact fee is shown when you cancel.</>
                  )}
                </p>
              </div>
              <div className="p-4 bg-rose-50 rounded-2xl border border-rose-100">
                <strong className="text-rose-900">After the professional has arrived or the service has started.</strong>
                <p className="text-rose-800 mt-1">
                  The booking can no longer be cancelled automatically. Your request is sent to our
                  operations team for review, and any refund is decided case by case after the
                  situation — including work already performed — is verified.
                </p>
              </div>
            </div>
          </section>

          {/* 2. When we can't fulfil — auto refund */}
          <section className="bg-white p-6 sm:p-8 rounded-3xl border border-slate-200/80 shadow-sm space-y-3">
            <h2 className="text-lg font-black text-slate-900 flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-[#1D2B83]"></span>
              2. If We Can&apos;t Fulfil Your Booking — Automatic Full Refund
            </h2>
            <ul className="text-xs text-slate-600 space-y-2 list-disc pl-5">
              <li>
                {live ? (
                  <>If no professional accepts your booking within the search window
                  ({live.dispatch_timeout_minutes} minutes), it closes automatically and a
                  <strong> 100% refund</strong> is initiated for any amount paid.</>
                ) : (
                  <>If no professional accepts your booking within our dispatch window, it closes
                  automatically and a <strong>100% refund</strong> is initiated for any amount paid.</>
                )}
              </li>
              <li>
                If we try to re-assign your booking to other available professionals and none can
                take it, the booking is closed and fully refunded automatically — you do not need
                to ask for it.
              </li>
              <li>
                Cancellations caused on our side (professional unavailability, re-dispatch failures,
                administrative cancellations) never carry a cancellation fee.
              </li>
            </ul>
          </section>

          {/* 3. Refund timelines */}
          <section className="bg-white p-6 sm:p-8 rounded-3xl border border-slate-200/80 shadow-sm space-y-4">
            <h2 className="text-lg font-black text-slate-900 flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-[#1D2B83]"></span>
              3. Refund Timelines &amp; Methods
            </h2>
            <p className="text-xs text-slate-600">
              All refunds are credited to the <strong>original payment method</strong> through
              our payment gateway (Razorpay). We initiate the refund the moment your cancellation
              is confirmed; the credit timeline after that depends on the payment method and your bank.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
              <div className="p-4 bg-slate-50 rounded-2xl border border-slate-100 text-center">
                <div className="font-black text-[#1D2B83] text-sm mb-1">Initiation by {platformName}</div>
                <div className="text-emerald-600 font-bold">Same Day</div>
                <div className="text-[11px] text-slate-500 mt-1">Queued automatically when the cancellation completes.</div>
              </div>
              <div className="p-4 bg-slate-50 rounded-2xl border border-slate-100 text-center">
                <div className="font-black text-[#1D2B83] text-sm mb-1">UPI / Net Banking</div>
                <div className="text-slate-800 font-bold">3 to 5 Business Days</div>
                <div className="text-[11px] text-slate-500 mt-1">Per gateway and bank processing cycles.</div>
              </div>
              <div className="p-4 bg-slate-50 rounded-2xl border border-slate-100 text-center">
                <div className="font-black text-[#1D2B83] text-sm mb-1">Credit / Debit Cards &amp; EMI</div>
                <div className="text-slate-800 font-bold">5 to 7 Business Days</div>
                <div className="text-[11px] text-slate-500 mt-1">Subject to your card issuing bank&apos;s clearance cycle.</div>
              </div>
            </div>
            <p className="text-xs text-slate-500">
              Cash-on-delivery bookings involve no advance payment, so there is nothing to refund.
              If a cash amount was collected during the visit and the booking is later cancelled,
              our support team arranges the settlement and keeps you informed on the ticket.
            </p>
          </section>

          {/* 4. Non-refundable & partial amounts */}
          <section className="bg-white p-6 sm:p-8 rounded-3xl border border-slate-200/80 shadow-sm space-y-3">
            <h2 className="text-lg font-black text-slate-900 flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-[#1D2B83]"></span>
              4. Deductions &amp; Non-Refundable Amounts
            </h2>
            <ul className="text-xs text-slate-600 space-y-2 list-disc pl-5">
              <li>
                The cancellation fee shown at the time of cancelling is non-refundable; it is
                passed on to compensate the professional&apos;s reserved time and travel.
              </li>
              <li>
                If the service (or part of it) was already performed before cancellation or a
                approved scope change, the value of work completed is deducted and only the
                remaining amount is refunded.
              </li>
              <li>
                Approved price reductions during a job (scope-change reductions) are refunded
                separately against the booking, to the original payment method.
              </li>
              <li>
                Refunds cover only the amount you actually paid. Coupon and promotional discounts
                were never charged, so they are not refunded as cash; whether a coupon is returned
                to your account for reuse depends on the coupon&apos;s own terms and validity.
              </li>
            </ul>
          </section>

          {/* 5. Service issues */}
          <section className="bg-white p-6 sm:p-8 rounded-3xl border border-slate-200/80 shadow-sm space-y-3">
            <h2 className="text-lg font-black text-slate-900 flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-[#1D2B83]"></span>
              5. Service Issues, Complaints &amp; Goodwill Refunds
            </h2>
            <p className="text-xs text-slate-600">
              If the service was unsatisfactory, incomplete, or the professional did not arrive,
              raise a support ticket from the <a href="/support" className="underline font-bold text-[#1D2B83]">Support</a> page
              as soon as possible and reference your booking ID. Our team reviews the booking, the
              professional&apos;s visit log and your evidence, and decides the appropriate remedy —
              which may be a re-visit arranged at no extra cost, a partial refund or a full refund.
              Goodwill refunds after a completed service are assessed case by case; this policy does
              not constitute an automatic service warranty.
            </p>
          </section>

          {/* 6. Changes + contact */}
          <section className="bg-white p-6 sm:p-8 rounded-3xl border border-slate-200/80 shadow-sm space-y-3">
            <h2 className="text-lg font-black text-slate-900 flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-[#1D2B83]"></span>
              6. Policy Changes &amp; Contact
            </h2>
            <p className="text-xs text-slate-600">
              Cancellation windows and fees are maintained as a versioned policy and may change;
              the terms applied to a cancellation are always the ones shown on screen at the
              moment you confirm it, and the version above records the rules currently in force.
            </p>
            <p className="text-xs text-slate-500 pt-1">
              To raise a refund request or dispute, reference <code>{docId}</code> — call{' '}
              <a href={`tel:${supportPhone.replace(/[^0-9+]/g, '')}`} className="underline font-bold text-[#1D2B83]">{supportPhone}</a>{' '}
              or email <a href={`mailto:${supportEmail}`} className="underline font-bold text-[#1D2B83]">{supportEmail}</a>.
            </p>
          </section>
        </div>
      </div>
      <Footer />
    </main>
  );
}
