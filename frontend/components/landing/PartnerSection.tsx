"use client";

import React from "react";
import Link from "next/link";
import Cookies from "js-cookie";
import { ArrowRight, Check } from "lucide-react";
import { motion } from "framer-motion";
import {
  AcIcon,
  ApplianceIcon,
  BeautyIcon,
  CarpentryIcon,
  CleaningIcon,
  ElectricalIcon,
  PaintingIcon,
  PestControlIcon,
  PlumbingIcon,
  SalonIcon,
} from "./TradeIcons";

const trades = [
  { label: "Cleaning", Icon: CleaningIcon },
  { label: "Salon", Icon: SalonIcon },
  { label: "AC repair", Icon: AcIcon },
  { label: "Electrical", Icon: ElectricalIcon },
  { label: "Plumbing", Icon: PlumbingIcon },
  { label: "Painting", Icon: PaintingIcon },
  { label: "Carpentry", Icon: CarpentryIcon },
  { label: "Pest control", Icon: PestControlIcon },
  { label: "Appliance repair", Icon: ApplianceIcon },
  { label: "Beauty and spa", Icon: BeautyIcon },
];

const benefits = [
  "Flexible working hours",
  "Reliable weekly payments",
  "Marketing and support included",
  "Leads from customers near you",
];

/**
 * The recruiting half of the page. Each trade carries a mark drawn for this
 * section (see TradeIcons) rather than a borrowed glyph, hung on the same
 * warm badge the step list above uses, so the ten read as one tool roll.
 */
const PartnerSection = () => {
  const [userRole, setUserRole] = React.useState<string | null>(null);

  React.useEffect(() => {
    setUserRole(Cookies.get("userRole") || null);
  }, []);

  return (
    <section className="bg-[var(--home-paper)] py-16 sm:py-24">
      <div className="mx-auto max-w-7xl px-5 sm:px-8">
        <div className="grid gap-12 lg:grid-cols-12 lg:items-center lg:gap-16">
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            transition={{ duration: 0.4 }}
            className="lg:col-span-6"
          >
            <p className="home-kicker">For service professionals</p>
            <h2 className="home-display home-title mt-3">
              Grow your service business in Bengaluru
            </h2>
            <p className="mt-5 max-w-[46ch] text-[15px] leading-relaxed text-[var(--home-ink-2)]">
              BharatClap connects skilled technicians, cleaning specialists and
              grooming professionals with steady work across the city.
            </p>

            <ul className="mt-8 grid gap-x-8 gap-y-3 sm:grid-cols-2">
              {benefits.map((benefit) => (
                <li
                  key={benefit}
                  className="flex items-start gap-2.5 text-[13.5px] leading-snug text-[var(--home-ink-2)]"
                >
                  <Check
                    size={15}
                    strokeWidth={1.75}
                    className="mt-px shrink-0 text-[var(--home-accent)]"
                    aria-hidden
                  />
                  {benefit}
                </li>
              ))}
            </ul>

            {!userRole && (
              <Link
                href="/join-as-partner"
                className="home-button mt-8 inline-flex h-11 items-center rounded-lg px-5 text-[14px] font-medium"
              >
                Become a provider
              </Link>
            )}
          </motion.div>

          <motion.div
            initial={{ opacity: 0, y: 12 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            transition={{ duration: 0.4, delay: 0.08 }}
            className="lg:col-span-6"
          >
            <div className="rounded-lg border border-[var(--home-line)] bg-[var(--home-raised)] p-6 sm:p-8">
              <div className="flex items-baseline justify-between gap-4">
                <p className="text-[13px] text-[var(--home-ink-3)]">
                  Trades onboarding now
                </p>
                <span className="shrink-0 text-[11px] tabular-nums text-[var(--home-ink-3)]">
                  {trades.length} trades
                </span>
              </div>

              <ul className="mt-5 grid gap-x-3 gap-y-0 sm:grid-cols-2">
                {trades.map(({ label, Icon }) => (
                  <li key={label} className="flex h-12 items-center gap-3">
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-[var(--home-plinth)] text-[var(--home-accent)]">
                      <Icon size={20} />
                    </span>
                    <span className="text-[14px] leading-tight text-[var(--home-ink)]">
                      {label}
                    </span>
                  </li>
                ))}
              </ul>

              <div className="mt-6 border-t border-[var(--home-line)] pt-5">
                <Link
                  href="/provider-guidelines"
                  className="home-link group inline-flex items-center gap-1.5 text-[13.5px] font-medium"
                >
                  Read the provider guidelines
                  <ArrowRight
                    size={14}
                    className="transition-transform group-hover:translate-x-0.5"
                    aria-hidden
                  />
                </Link>
              </div>
            </div>
          </motion.div>
        </div>
      </div>
    </section>
  );
};

export default PartnerSection;
