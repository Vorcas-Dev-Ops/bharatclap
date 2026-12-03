"use client";

import React from "react";
import { motion } from "framer-motion";
import Link from "next/link";
import Image from "next/image";
import { ArrowRight } from "lucide-react";

/**
 * The page closes on one card rather than a slab of saturated colour. The
 * photograph is the only rich surface here; everything else is the warm
 * neutral ramp and the one accent on the primary action, so the dark footer
 * right after it still reads as the end of the page.
 *
 * The photo is stretched to the height the copy asks for instead of carrying
 * its own aspect ratio. Centring a short text column against a tall image left
 * the card mostly empty above and below the words.
 */
const FinalCTA = () => {
  return (
    <section className="bg-[var(--home-paper)] pb-16 pt-12 sm:pb-20 sm:pt-14">
      <div className="mx-auto max-w-7xl px-5 sm:px-8">
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true }}
          transition={{ duration: 0.4 }}
          className="grid gap-10 rounded-[24px] border border-[var(--home-line)] bg-[var(--home-plinth)] p-8 md:grid-cols-2 md:gap-14 md:p-12 lg:items-stretch"
        >
          <div className="flex flex-col justify-center">
            <p className="home-kicker">Ready to book</p>
            <h2 className="home-display home-title mt-3">
              Book your service today
            </h2>
            <p className="mt-4 max-w-[38ch] text-[15px] leading-relaxed text-[var(--home-ink-2)]">
              Choose a service, pick a slot, and pay once the work is done.
            </p>
            <p className="mt-3 text-[12.5px] text-[var(--home-ink-3)]">
              Support 8:00 AM to 10:00 PM, all week
            </p>

            <div className="mt-8">
              <Link
                href="/services"
                className="home-button inline-flex h-11 items-center justify-center gap-2 rounded-lg px-5 text-[14px] font-medium"
              >
                Get started
                <ArrowRight size={16} strokeWidth={1.5} />
              </Link>
            </div>
          </div>

          <div className="relative aspect-[4/3] w-full overflow-hidden rounded-[16px] border border-[var(--home-line)] bg-[var(--home-raised)] md:aspect-auto md:min-h-[20rem]">
            <Image
              src="/images/banner/book-crew-uniform.jpg"
              alt="The BharatClap crew in black BC uniforms, representing every service the app books: air-conditioning and appliance repair, plumbing, electrical, home cleaning, salon and beauty, carpentry and painting"
              fill
              className="object-cover object-center"
              sizes="(max-width: 768px) 100vw, 560px"
            />
          </div>
        </motion.div>
      </div>
    </section>
  );
};

export default FinalCTA;
