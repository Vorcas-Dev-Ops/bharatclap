"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { ArrowRight, Star } from "lucide-react";
import { motion } from "framer-motion";
import { useHomeData } from "@/hooks/useHomeData";
import { useCart } from "@/context/CartContext";
import { API_URL } from "@/config/api";
import { catalogImageUrl } from "@/utils/catalogImage";
import { hasStoredSession } from "@/utils/sessionToken";
import BannerSlot from "@/components/common/BannerSlot";
import { LoginModal } from "@/components/services/booking/LoginModal";
import ServiceDetailSheet, { SheetTarget } from "@/components/landing/ServiceDetailSheet";

/** Categories surfaced as home card rows, in display order. */
const FEATURED_SLUGS = ["men-salon-massage", "women-salon-massage", "electrician"];

/**
 * Ceiling for a row's sub-service request. The gateway gives up on an upstream
 * at 15s, so this only fires when the socket itself is dead; without it a hung
 * hop leaves the row in its skeleton for the life of the page.
 */
const ROW_FETCH_TIMEOUT_MS = 20000;

/** A row is attempted at most this many times before it admits it failed. */
const MAX_ROW_ATTEMPTS = 3;
const ROW_RETRY_DELAY_MS = 4000;

/**
 * Cards per row, and the width the skeleton promises while they load. Five at
 * the card width fits the 1280 container without a horizontal scrollbar.
 */
const CARDS_PER_ROW = 5;

interface FeaturedCategory {
  id: string;
  slug: string;
  name: string;
  image: string;
  description: string;
}

interface SubServiceCard {
  id: string;
  title: string;
  image: string;
  price: string;
  rating: number;
  duration: number;
  description: string;
  /** Parent service: what the detail sheet describes, and where plans come from. */
  serviceId: string;
  serviceTitle: string;
}

/** The category fields read from the cached home payload. */
interface BffCategory {
  _id?: string;
  id?: string;
  slug?: string;
  name?: string;
  category_name?: string;
  icon?: string;
  image?: string;
  description?: string;
}

/** The sub-service fields read from GET /api/sub-services. */
interface BffSubService {
  _id?: string;
  id?: string;
  name?: string;
  subservice_name?: string;
  image?: string;
  description?: string;
  base_price?: number | string;
  packages?: { base_price?: number | string }[];
  avg_rating?: number;
  rating?: number;
  duration?: number;
  service_id?: string | RawParent;
  service?: string | RawParent;
}

/**
 * The parent service as the two endpoints nest it: the list carries images on
 * `service`, while `service_id` is replaced by the id/name/category shape.
 */
interface RawParent {
  id?: string;
  _id?: string;
  service_name?: string;
  image?: string;
  images?: string[];
}

/** One booked line as the cart returns it; the id is nested or bare. */
interface CartLine {
  subservice_id?: string | { _id?: string; id?: string };
  quantity?: number;
}

/** 70 -> "1 HR 10 MINS", 45 -> "45 MINS", 60 -> "1 HR". */
const formatDuration = (mins: number): string => {
  if (!mins || mins <= 0) return "";
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h && m) return `${h} HR ${m} MINS`;
  if (h) return `${h} HR`;
  return `${m} MINS`;
};

/** The list endpoint nests the service as an object; the BFF may leave it bare. */
const asParent = (value: BffSubService["service_id"]): RawParent | null =>
  value && typeof value === "object" ? value : null;

const parentServiceId = (item: BffSubService): string => {
  const nested = item.service_id ?? item.service;
  if (typeof nested === "string") return nested;
  return nested ? String(nested._id || nested.id || "") : "";
};

/**
 * One home card. It opens the service sheet rather than navigating away: the
 * customer is deciding, and the plans, the walkthrough and the aftercare advice
 * all belong on the surface they were reading. "See all" above the row is the
 * way to the full index.
 */
const Card = ({ card, onOpen }: { card: SubServiceCard; onOpen: () => void }) => {
  const duration = formatDuration(card.duration);
  const [failed, setFailed] = useState(false);
  return (
    <button
      type="button"
      onClick={onOpen}
      aria-haspopup="dialog"
      className="group flex w-[190px] shrink-0 cursor-pointer flex-col text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--home-accent)] sm:w-[210px]"
    >
      <span className="relative block h-[132px] w-full overflow-hidden rounded-2xl bg-[#F1E9DD] sm:h-[150px]">
        {card.image && !failed ? (
          <img
            src={card.image}
            alt={card.title}
            loading="lazy"
            decoding="async"
            onError={() => setFailed(true)}
            className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
          />
        ) : (
          <span className="flex h-full w-full items-center justify-center text-[var(--home-ink-3)]">
            <Star size={30} strokeWidth={1.25} aria-hidden />
          </span>
        )}
        <span className="absolute bottom-2 right-2 rounded-lg bg-white px-3 py-1 text-[12px] font-semibold text-[var(--home-accent)] shadow-sm transition-colors duration-150 group-hover:bg-[var(--home-accent)] group-hover:text-white">
          Add
        </span>
      </span>

      <span className="mt-3 line-clamp-2 text-[14px] font-medium leading-snug text-[var(--home-ink)] transition-colors group-hover:text-[var(--home-accent)]">
        {card.title}
      </span>

      {card.description && (
        <span className="mt-1 line-clamp-2 text-[12px] leading-relaxed text-[var(--home-ink-2)]">
          {card.description}
        </span>
      )}

      {(card.rating > 0 || duration) && (
        <span className="mt-1 flex items-center gap-1.5 text-[12px] text-[var(--home-ink-2)]">
          {card.rating > 0 && (
            <span className="inline-flex items-center gap-1">
              <Star size={12} className="fill-[var(--home-accent)] text-[var(--home-accent)]" aria-hidden />
              {card.rating.toFixed(2)}
            </span>
          )}
          {card.rating > 0 && duration && <span aria-hidden>·</span>}
          {duration && <span>{duration}</span>}
        </span>
      )}

      <span className="mt-1 text-[14px] font-semibold text-[var(--home-ink)]">{card.price}</span>
    </button>
  );
};

const RowSkeleton = () => (
  <div className="flex gap-4 overflow-hidden">
    {[...Array(CARDS_PER_ROW)].map((_, i) => (
      <div key={i} className="w-[190px] shrink-0 sm:w-[210px]">
        <div className="h-[132px] animate-pulse rounded-2xl bg-[#F1E9DD] sm:h-[150px]" />
        <div className="mt-3 h-3.5 w-3/4 animate-pulse rounded bg-[#F1E9DD]" />
        <div className="mt-2 h-3 w-1/2 animate-pulse rounded bg-[#F1E9DD]" />
      </div>
    ))}
  </div>
);

/**
 * Home card rows for a curated set of categories, styled after the Urban-Company
 * "Cleaning essentials" / "Trending in beauty" bands: a themed header with a
 * "See all" link, then a horizontally scrollable row of sub-service cards.
 * Categories come from the cached home payload; sub-services are fetched per
 * featured category on demand (each id requested at most once).
 */
const ServiceSections = () => {
  const { categories: bffCategories, loading } = useHomeData();
  const { cart, addToCart, updateQuantity } = useCart();

  const featured = useMemo<FeaturedCategory[]>(() => {
    if (!Array.isArray(bffCategories)) return [];
    const bySlug: Record<string, FeaturedCategory> = {};
    (bffCategories as BffCategory[]).forEach((c) => {
      const slug = (c.slug || "").toString();
      if (!slug) return;
      bySlug[slug] = {
        id: c._id?.toString() || c.id?.toString() || "",
        slug,
        name: (c.category_name || c.name || "").toString(),
        image: catalogImageUrl((c.icon || c.image || "").toString()),
        description: (c.description || "").toString(),
      };
    });
    return FEATURED_SLUGS.map((s) => bySlug[s]).filter((c) => c && c.id);
  }, [bffCategories]);

  const [subservices, setSubservices] = useState<Record<string, SubServiceCard[]>>({});
  const [unreachable, setUnreachable] = useState<Record<string, boolean>>({});
  const attempts = useRef<Record<string, number>>({});
  const [tick, setTick] = useState(0);

  // The sheet the cards open, the login gate for its cart action, and the
  // answer the cart gave back (nothing booked, or no provider in this area).
  const [sheet, setSheet] = useState<SheetTarget | null>(null);
  const [showLoginModal, setShowLoginModal] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const cartMap = useMemo(() => {
    const record: Record<string, number> = {};
    (Array.isArray(cart?.items) ? cart.items : []).forEach((item: CartLine) => {
      const nested = item?.subservice_id;
      const id =
        typeof nested === "string"
          ? nested
          : String(nested?._id || nested?.id || "");
      if (id) record[id] = Number(item?.quantity) || 0;
    });
    return record;
  }, [cart]);

  useEffect(() => {
    let mounted = true;
    const timers: ReturnType<typeof setTimeout>[] = [];
    featured.forEach((cat) => {
      const tried = attempts.current[cat.id] || 0;
      if (tried >= MAX_ROW_ATTEMPTS) return;
      attempts.current[cat.id] = tried + 1;
      fetch(`${API_URL}/sub-services?category_id=${cat.id}`, {
        cache: "no-store",
        signal: AbortSignal.timeout(ROW_FETCH_TIMEOUT_MS),
      })
        .then((r) => {
          // A non-2xx is a failed hop, not an empty category, so it must not be
          // cached as "no services" — throw and let the retry below settle it.
          if (!r.ok) throw new Error(`sub-services ${r.status}`);
          return r.json();
        })
        .then((data) => {
          const list = Array.isArray(data) ? data : data?.data || [];
          const cards: SubServiceCard[] = list
            .map((item: BffSubService) => {
              const parent = asParent(item.service);
              const basePrice =
                Number(item.packages?.[0]?.base_price ?? item.base_price ?? 0) || 0;
              return {
                id: (item._id || item.id || "").toString(),
                title: (item.subservice_name || item.name || "Service").toString(),
                image:
                  catalogImageUrl(item.image || "") ||
                  catalogImageUrl(parent?.image || "") ||
                  (Array.isArray(parent?.images) && catalogImageUrl(parent.images[0])) ||
                  cat.image ||
                  "",
                price: basePrice > 0 ? `₹${basePrice}` : "Price on request",
                rating: Number(item.avg_rating || item.rating || 0) || 0,
                duration: Number(item.duration || 0) || 0,
                description: (item.description || "").toString(),
                serviceId: parentServiceId(item),
                serviceTitle: String(parent?.service_name || "") || cat.name,
              };
            })
            .filter((card: SubServiceCard) => card.id && card.serviceId)
            .slice(0, CARDS_PER_ROW);
          if (mounted) setSubservices((prev) => ({ ...prev, [cat.id]: cards }));
        })
        .catch(() => {
          if (!mounted) return;
          // Retry rather than freeze: a row fetched while a backend was still
          // coming back would otherwise stay empty for the whole visit.
          if ((attempts.current[cat.id] || 0) < MAX_ROW_ATTEMPTS) {
            timers.push(setTimeout(() => setTick((t) => t + 1), ROW_RETRY_DELAY_MS));
          } else {
            setUnreachable((prev) => ({ ...prev, [cat.id]: true }));
            setSubservices((prev) => ({ ...prev, [cat.id]: [] }));
          }
        });
    });
    return () => {
      mounted = false;
      timers.forEach(clearTimeout);
    };
  }, [featured, tick]);

  /**
   * Same contract as the services index: a guest is asked to sign in before a
   * booking is made, and the cart itself answers whether any verified provider
   * covers the plan, so the sheet can say "not in your area yet" instead of
   * adding quietly.
   */
  const handleUpdateQuantity = useCallback(
    async (subserviceId: string, delta: number) => {
      if (!hasStoredSession()) {
        setShowLoginModal(true);
        return;
      }

      setNotice(null);
      const currentQty = cartMap[subserviceId] || 0;

      if (currentQty === 0 && delta > 0) {
        const location_name =
          typeof window !== "undefined" ? localStorage.getItem("userLocation") : null;
        const result = await addToCart(subserviceId, 1);
        if (result && result.error === "NO_PROVIDER_AVAILABLE") {
          setNotice(`Nobody verified covers this plan in ${location_name || "your area"} yet.`);
        }
      } else {
        await updateQuantity(subserviceId, currentQty + delta);
      }
    },
    [cartMap, addToCart, updateQuantity]
  );

  const openSheet = useCallback((card: SubServiceCard, seeAllHref: string) => {
    setNotice(null);
    setSheet({
      serviceId: card.serviceId,
      subserviceId: card.id,
      fallbackTitle: card.serviceTitle || card.title,
      fallbackImage: card.image,
      seeAllHref,
    });
  }, []);

  // Stable identity, so the sheet's scroll lock is not rebuilt on every render.
  const closeSheet = useCallback(() => setSheet(null), []);

  if (!loading && featured.length === 0) return null;

  return (
    <section className="relative bg-[var(--home-paper)] py-8 sm:py-10">
      <div className="mx-auto flex max-w-7xl flex-col gap-10 px-5 sm:gap-14 sm:px-8">
        {featured.map((cat) => {
          const cards = subservices[cat.id];
          const seeAllHref = `/services?category=${encodeURIComponent(cat.slug || cat.id)}`;
          return (
            <motion.div
              key={cat.id}
              initial={{ opacity: 0, y: 12 }}
              whileInView={{ opacity: 1, y: 0 }}
              viewport={{ once: true }}
              transition={{ duration: 0.4 }}
            >
              {/* Admin-managed banner at the top of this section (placement:
                  homepage_section_<slug>). Renders nothing when no banner is
                  active for this category, so the layout is unchanged. */}
              <BannerSlot placement={`homepage_section_${cat.slug}`} className="mb-5" />

              <div className="flex items-end justify-between gap-4">
                <div>
                  <h2 className="home-display text-[20px] leading-tight sm:text-[24px]">
                    {cat.name}
                  </h2>
                  {cat.description && (
                    <p className="mt-1.5 line-clamp-1 text-[13px] text-[var(--home-ink-2)]">
                      {cat.description}
                    </p>
                  )}
                </div>
                <Link
                  href={seeAllHref}
                  className="home-link group inline-flex shrink-0 items-center gap-1.5 text-[13px] font-medium"
                >
                  See all
                  <ArrowRight
                    size={14}
                    className="transition-transform group-hover:translate-x-0.5"
                    aria-hidden
                  />
                </Link>
              </div>

              <div className="mt-4 flex gap-4 overflow-x-auto pb-2 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                {!cards ? (
                  <RowSkeleton />
                ) : cards.length === 0 ? (
                  <p className="text-[13px] text-[var(--home-ink-2)]">
                    {unreachable[cat.id]
                      ? "Couldn't load these just now — reload to try again."
                      : "No services listed yet — check back soon."}
                  </p>
                ) : (
                  cards.map((card) => (
                    <Card key={card.id} card={card} onOpen={() => openSheet(card, seeAllHref)} />
                  ))
                )}
              </div>
            </motion.div>
          );
        })}
      </div>

      <ServiceDetailSheet
        target={sheet}
        onClose={closeSheet}
        onAddToCart={handleUpdateQuantity}
        cartQuantityOf={(subserviceId) => cartMap[subserviceId] || 0}
        notice={notice}
      />

      {showLoginModal && <LoginModal onClose={() => setShowLoginModal(false)} />}
    </section>
  );
};

export default ServiceSections;
