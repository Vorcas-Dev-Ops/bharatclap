"use client";

import React, { useMemo } from "react";
import Link from "next/link";
import { motion } from "framer-motion";
import { ArrowRight, ShieldCheck, Clock, IndianRupee, Lock } from "lucide-react";
import { useHomeData } from "@/hooks/useHomeData";
import CategoryArt from "./CategoryArt";

/** One category surfaced as an icon tile in the left column. */
interface CategoryTile {
  id: string;
  slug: string;
  name: string;
  icon: string;
}

/** Shape of one category row in the BFF home payload, before it is normalised. */
interface BffCategory {
  _id?: string;
  id?: string;
  category_name?: string;
  name?: string;
  slug?: string;
  icon?: string;
  image?: string;
}

const standards = [
  {
    icon: ShieldCheck,
    title: "Verified technicians",
    body: "Background-checked and skill-verified before their first job.",
  },
  {
    icon: Clock,
    title: "On-time service",
    body: "Your pro arrives in the slot you booked, not hours after it.",
  },
  {
    icon: IndianRupee,
    title: "Transparent pricing",
    body: "The price is fixed before you confirm. No haggling at the door.",
  },
  {
    icon: Lock,
    title: "Safe and secure",
    body: "Aadhaar and police-screened pros, and your number stays masked.",
  },
];

/**
 * The band is two columns that answer each other: the services pitch with the
 * catalog as a grid of artwork tiles on the left, the four standards on the
 * right, split by a single vertical hairline. Every category comes from the same
 * cached home payload the rest of the page uses, so the band asks the network for
 * nothing new. A tile is artwork and name centred in an open column — no rule,
 * no box, no background — and the underline stays the only hover answer: no
 * lift, no border, no shadow.
 */
const EASE = [0.22, 1, 0.36, 1] as const;

/** Four tiles across everywhere; the caption runs smaller on a phone so a long name still fits its column. */
const TILE_GRID = "grid grid-cols-4 gap-x-3 sm:gap-x-5 lg:gap-x-6";

const TrustSection = () => {
  const { categories: bffCategories, loading } = useHomeData();

  const tiles = useMemo<CategoryTile[]>(() => {
    if (!Array.isArray(bffCategories)) return [];
    return (bffCategories as BffCategory[])
      .map((category) => ({
        id: category._id?.toString() || category.id?.toString() || "",
        slug: category.slug?.toString() || "",
        name: (category.category_name || category.name || "").toString().trim(),
        icon: (category.icon || category.image || "").toString(),
      }))
      .filter((tile) => tile.name);
  }, [bffCategories]);

  return (
    <section className="bg-[var(--home-plinth)] py-16 sm:py-24">
      <div className="mx-auto max-w-7xl px-5 sm:px-8">
        {/* Two voices on one row: what we do on the left, what stays fixed on the right. */}
        <div className="grid gap-10 lg:grid-cols-2 lg:gap-14">
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            transition={{ duration: 0.35, ease: EASE }}
          >
            {/* The hero already says where we serve; this row is about what we do. */}
            <p className="home-kicker">Our services</p>
            <h2 className="home-display home-title mt-3">
              Home services at your doorstep
            </h2>
            <p className="mt-4 max-w-[46ch] text-[15px] leading-[24px] text-[var(--home-ink-2)]">
              Verified professionals for repairs, cleaning and installation — booked in a
              few taps, priced before you confirm.
            </p>

            {/* The catalog: artwork and name centred in an open column, nothing ruled between them. */}
            {loading && tiles.length === 0 ? (
              <div
                role="status"
                aria-label="Loading services"
                className={`mt-8 ${TILE_GRID}`}
              >
                {[...Array(10)].map((_, index) => (
                  <div key={index} className="py-5">
                    <div className="mx-auto h-[64px] w-[72px] animate-pulse rounded-lg bg-[#EADDCB]" />
                    <div className="mx-auto mt-3 h-3 w-20 animate-pulse rounded bg-[#EADDCB]" />
                  </div>
                ))}
              </div>
            ) : tiles.length ? (
              <div className={`mt-8 ${TILE_GRID}`}>
                {tiles.map((tile) => (
                  <Link
                    key={tile.id || tile.name}
                    href={`/services?category=${encodeURIComponent(tile.slug || tile.id)}`}
                    className="home-tile flex flex-col items-center py-5 text-center focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--home-accent)]"
                  >
                    <CategoryArt icon={tile.icon} size="sm" />
                    <span className="home-rule mt-3 min-h-[3em] max-w-[98%] text-balance text-[12px] font-medium leading-[16px] text-[var(--home-ink)] line-clamp-3 sm:min-h-[2.5em] sm:text-[14px] sm:leading-[18px] sm:line-clamp-2">
                      {tile.name}
                    </span>
                  </Link>
                ))}
              </div>
            ) : null}

            <Link
              href="/services"
              className="home-link mt-7 inline-flex items-center gap-2 text-[14px] font-medium"
            >
              Explore all services
              <ArrowRight size={16} strokeWidth={1.5} aria-hidden />
            </Link>
          </motion.div>

          {/* The four standards: the same ruled rhythm, so both columns read as one sheet. */}
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            transition={{ duration: 0.35, delay: 0.05, ease: EASE }}
            className="lg:border-l lg:border-[var(--home-line)] lg:pl-14"
          >
            <p className="home-kicker">What stays fixed</p>
            <h2 className="home-display home-title mt-3">
              The same four standards on every booking
            </h2>
            <p className="mt-4 max-w-[46ch] text-[15px] leading-[24px] text-[var(--home-ink-2)]">
              From a leaking tap to a full repaint, the terms don&apos;t change with the
              size of the job.
            </p>

            <ul className="mt-8">
              {standards.map((item) => {
                const Icon = item.icon;
                return (
                  <li
                    key={item.title}
                    className="border-t border-[var(--home-line)] py-4 pr-2"
                  >
                    <h3 className="flex items-center gap-2 text-[14px] font-medium leading-[20px] text-[var(--home-ink)]">
                      <Icon
                        size={15}
                        strokeWidth={1.5}
                        aria-hidden
                        className="shrink-0 text-[var(--home-accent)]"
                      />
                      {item.title}
                    </h3>
                    <p className="mt-1.5 text-[13px] leading-[20px] text-[var(--home-ink-2)]">
                      {item.body}
                    </p>
                  </li>
                );
              })}
            </ul>
          </motion.div>
        </div>
      </div>
    </section>
  );
};

export default TrustSection;
