"use client";

import React from "react";
import Image from "next/image";
import Link from "next/link";
import { motion } from "framer-motion";
import {
  ArrowRight,
  Search,
  CalendarClock,
  UserCheck,
  Wallet,
  ShieldCheck,
  Lock,
  IndianRupee,
  RotateCcw,
} from "lucide-react";

const steps = [
  {
    step: "01",
    icon: Search,
    title: "Choose a service",
    body: "Pick the service you need from the list.",
    note: "Verified ratings · No hidden charges",
  },
  {
    step: "02",
    icon: CalendarClock,
    title: "Pick a time slot",
    body: "Choose a date and time that suits you.",
    note: "Instant confirmation",
  },
  {
    step: "03",
    icon: UserCheck,
    title: "A pro arrives",
    body: "Your verified professional shows up on time and the job starts on your 6-digit OTP.",
    note: "Aadhaar verified · OTP held by you",
  },
  {
    step: "04",
    icon: Wallet,
    title: "Approve and pay",
    body: "Check the finished work, then pay securely.",
    note: "30-day warranty · UPI, card or cash",
  },
];

const included = [
  { icon: ShieldCheck, title: "Verified pros", detail: "Aadhaar and police screened" },
  { icon: Lock, title: "6-digit OTP", detail: "The job starts only when you confirm" },
  { icon: IndianRupee, title: "Fixed rates", detail: "No hidden charges or haggling" },
  { icon: RotateCcw, title: "30-day warranty", detail: "A free revisit if it is not right" },
];

/**
 * The booking flow. The four steps sit beside the photograph as a ruled list,
 * so the column that carries the heading also carries the substance instead of
 * floating a few lines of copy against a tall image. The photo takes the height
 * the text column asks for rather than dictating its own aspect ratio.
 */
const HowItWorks: React.FC = () => {
  return (
    <section
      id="how-it-works"
      className="scroll-mt-24 border-y border-[var(--home-line)] bg-[var(--home-raised)] py-14 sm:py-20"
    >
      <div className="mx-auto max-w-7xl px-5 sm:px-8">
        {/* Heading + steps on the left, photo stretched to the same height */}
        <div className="grid items-center gap-10 lg:grid-cols-2 lg:items-stretch lg:gap-14">
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            transition={{ duration: 0.4 }}
            className="max-w-[44rem]"
          >
            <p className="home-kicker">How it works</p>
            <h2 className="home-display home-title mt-3">
              Four steps from search to a finished job
            </h2>
            <p className="mt-4 max-w-[46ch] text-[15px] leading-relaxed text-[var(--home-ink-2)]">
              You pay once the work is done. Nothing is taken when you book.
            </p>
            <Link
              href="/services"
              className="home-button mt-8 inline-flex h-11 items-center gap-2 rounded-lg px-5 text-[14px] font-medium"
            >
              Book a service
              <ArrowRight size={16} strokeWidth={1.5} />
            </Link>

            <ol className="mt-9">
              {steps.map((item) => {
                const Icon = item.icon;
                return (
                  <li key={item.step} className="border-t border-[var(--home-line)] py-4">
                    <div className="flex items-center gap-3">
                      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--home-plinth)] text-[var(--home-accent)]">
                        <Icon size={16} strokeWidth={1.5} aria-hidden />
                      </span>
                      <span className="home-tnum text-[11px] leading-none text-[var(--home-ink-3)]">
                        {item.step}
                      </span>
                      <h3 className="text-[14.5px] font-medium text-[var(--home-ink)]">
                        {item.title}
                      </h3>
                    </div>
                    <p className="mt-2 pl-11 text-[13.5px] leading-relaxed text-[var(--home-ink-2)]">
                      {item.body}
                    </p>
                    <p className="mt-1 pl-11 text-[12.5px] text-[var(--home-ink-3)]">{item.note}</p>
                  </li>
                );
              })}
            </ol>
          </motion.div>

          <motion.div
            initial={{ opacity: 0, y: 12 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            transition={{ duration: 0.4, delay: 0.08 }}
            className="relative aspect-[4/5] w-full overflow-hidden rounded-2xl border border-[var(--home-line)] sm:aspect-[5/4] lg:aspect-auto lg:min-h-[28rem]"
          >
            <Image
              src="/images/landing/how-it-works.png"
              alt="A verified BharatClap technician completing an air-conditioner service in a customer's living room"
              fill
              sizes="(min-width: 1024px) 50vw, 100vw"
              className="object-cover object-center"
            />
          </motion.div>
        </div>

        {/* Perks, as a quiet icon row */}
        <div className="mt-10 border-t border-[var(--home-line)] pt-7">
          <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-4">
            {included.map((item) => {
              const Icon = item.icon;
              return (
                <div key={item.title} className="flex items-start gap-3">
                  <Icon
                    size={18}
                    strokeWidth={1.5}
                    className="mt-0.5 shrink-0 text-[var(--home-accent)]"
                    aria-hidden
                  />
                  <div>
                    <p className="text-[13px] font-medium text-[var(--home-ink)]">{item.title}</p>
                    <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--home-ink-3)]">
                      {item.detail}
                    </p>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
};

export default HowItWorks;
