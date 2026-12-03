"use client";

import React, { useState } from "react";
import { Phone, Plus } from "lucide-react";
import { AnimatePresence, motion } from "framer-motion";
import { useSettings } from "@/context/SettingsContext";
import { HOME_FAQS } from "@/data/siteFaqs";

/**
 * Questions on the right, the way to reach a person on the left. Rows are
 * hairline-separated rather than boxed in white cards, which keeps the section
 * on the same paper stock as the rest of the page. The bottom is kept shallow:
 * the closing card follows straight after, and two full paddings between them
 * read as a gap in the page rather than a pause.
 */
const FAQ = () => {
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const { supportPhone, workingHours } = useSettings();

  return (
    <section className="bg-[var(--home-plinth)] pb-14 pt-16 sm:pb-16 sm:pt-24">
      <div className="mx-auto max-w-7xl px-5 sm:px-8">
        <div className="grid gap-10 lg:grid-cols-12 lg:gap-16">
          <div className="lg:col-span-4">
            <p className="home-kicker">Support</p>
            <h2 className="home-display home-title mt-3">
              Frequently asked questions
            </h2>
            <p className="mt-5 max-w-[34ch] text-[14px] leading-relaxed text-[var(--home-ink-2)]">
              Not answered here? Talk to us before you book.
            </p>

            {supportPhone && (
              <div className="mt-6">
                <a
                  href={`tel:${supportPhone.replace(/[^0-9+]/g, "")}`}
                  className="home-link inline-flex items-center gap-2 text-[14px] font-medium"
                >
                  <Phone size={14} strokeWidth={1.75} aria-hidden />
                  <span className="home-tnum">{supportPhone}</span>
                </a>
                {workingHours && (
                  <p className="mt-2 text-[13px] text-[var(--home-ink-3)]">
                    {workingHours}
                  </p>
                )}
              </div>
            )}
          </div>

          <div className="border-b border-[var(--home-line)] lg:col-span-8">
            {HOME_FAQS.map((faq, index) => {
              const isActive = activeIndex === index;
              const panelId = `faq-panel-${index}`;

              return (
                <div key={faq.question} className="border-t border-[var(--home-line)]">
                  <h3>
                    <button
                      type="button"
                      onClick={() => setActiveIndex(isActive ? null : index)}
                      aria-expanded={isActive}
                      aria-controls={panelId}
                      className="flex w-full items-start justify-between gap-6 py-5 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--home-accent)]"
                    >
                      <span className="text-[15px] font-medium leading-snug text-[var(--home-ink)]">
                        {faq.question}
                      </span>
                      <Plus
                        size={16}
                        strokeWidth={1.5}
                        className={`mt-1 shrink-0 text-[var(--home-ink-3)] transition-transform duration-200 ${
                          isActive ? "rotate-45" : ""
                        }`}
                        aria-hidden
                      />
                    </button>
                  </h3>

                  <AnimatePresence initial={false}>
                    {isActive && (
                      <motion.div
                        id={panelId}
                        initial={{ height: 0, opacity: 0 }}
                        animate={{ height: "auto", opacity: 1 }}
                        exit={{ height: 0, opacity: 0 }}
                        transition={{ duration: 0.22, ease: [0.2, 0, 0, 1] }}
                        className="overflow-hidden"
                      >
                        <p className="max-w-[62ch] pb-6 pr-10 text-[14px] leading-relaxed text-[var(--home-ink-2)]">
                          {faq.answer}
                        </p>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </section>
  );
};

export default FAQ;
