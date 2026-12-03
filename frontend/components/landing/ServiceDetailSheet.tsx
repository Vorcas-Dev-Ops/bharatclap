"use client";

import React, { useEffect, useMemo, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { AnimatePresence, motion } from "framer-motion";
import { ChevronDown, Minus, Plus, Star, X } from "lucide-react";
import { API_URL } from "@/config/api";
import { catalogImageUrl } from "@/utils/catalogImage";
import { formatDuration } from "@/utils/duration";

/**
 * The service sheet: one parent service, its bookable plans, and whatever
 * editorial content an admin has written around them.
 *
 * Everything here is read from the catalog. Sections with no authored rows are
 * not rendered at all — no placeholder step, no stock aftercare advice, no
 * rating that nobody gave. The plans are the service's own sub-services, which
 * is also how the services index prices them.
 */

export interface SheetTarget {
  /** Parent service the sheet describes. */
  serviceId: string;
  /** Plan selected when the sheet was opened. */
  subserviceId: string;
  /** Title to show while the service itself is still loading. */
  fallbackTitle: string;
  /** Artwork to show while the service itself is still loading. */
  fallbackImage?: string;
  /** Where "see all" leads; the row already knows its own category. */
  seeAllHref?: string;
}

interface ServiceDetailSheetProps {
  target: SheetTarget | null;
  onClose: () => void;
  onAddToCart: (subserviceId: string, delta: number) => void;
  cartQuantityOf: (subserviceId: string) => number;
  /** Cart-side answer the parent wants shown, e.g. no provider in this area. */
  notice?: string | null;
}

interface Plan {
  id: string;
  name: string;
  description: string;
  price: string;
  duration: string;
}

interface Step {
  title: string;
  description: string;
  image: string;
}

interface Tip {
  title: string;
  tip: string;
}

interface Faq {
  question: string;
  answer: string;
}

interface Content {
  steps: Step[];
  aftercare: Tip[];
  faqs: Faq[];
}

/** The sub-service fields the sheet reads; the nested parent may be an object. */
interface RawSubService {
  _id?: string;
  id?: string;
  subservice_name?: string;
  name?: string;
  description?: string;
  base_price?: number | string;
  duration?: number;
  packages?: { base_price?: number | string }[];
}

interface RawService {
  _id?: string;
  id?: string;
  service_name?: string;
  name?: string;
  description?: string;
  image?: string;
  images?: string[];
}

interface RawStep {
  title?: string;
  description?: string;
  image?: string;
}

interface RawTip {
  title?: string;
  tip?: string;
}

interface RawFaq {
  question?: string;
  answer?: string;
}

interface RawContent {
  steps?: RawStep[];
  aftercare?: RawTip[];
  faqs?: RawFaq[];
}

const EMPTY_CONTENT: Content = { steps: [], aftercare: [], faqs: [] };

const str = (value: unknown): string => (value === null || value === undefined ? "" : String(value));

const listOf = <T,>(source: unknown): T[] => (Array.isArray(source) ? (source as T[]) : []);

const priceOf = (item: RawSubService): string => {
  const value = Number(item.packages?.[0]?.base_price ?? item.base_price ?? 0) || 0;
  return value > 0 ? `₹${value}` : "Price on request";
};

const readContent = (data: RawContent | null): Content => ({
  steps: listOf<RawStep>(data?.steps).map((row) => ({
    title: str(row?.title),
    description: str(row?.description),
    image: catalogImageUrl(str(row?.image)),
  })),
  aftercare: listOf<RawTip>(data?.aftercare).map((row) => ({
    title: str(row?.title),
    tip: str(row?.tip),
  })),
  faqs: listOf<RawFaq>(data?.faqs).map((row) => ({
    question: str(row?.question),
    answer: str(row?.answer),
  })),
});

interface SheetPanelProps {
  target: SheetTarget;
  onClose: () => void;
  onAddToCart: (subserviceId: string, delta: number) => void;
  cartQuantityOf: (subserviceId: string) => number;
  notice: string | null | undefined;
}

/**
 * The panel is mounted per service and keyed by it, so opening a second card
 * starts from a clean sheet instead of flashing the previous service's plans.
 */
const SheetPanel = ({
  target,
  onClose,
  onAddToCart,
  cartQuantityOf,
  notice,
}: SheetPanelProps) => {
  const [service, setService] = useState<RawService | null>(null);
  const [plans, setPlans] = useState<Plan[] | null>(null);
  const [content, setContent] = useState<Content | null>(null);
  const [heroFailed, setHeroFailed] = useState(false);
  const [plansFailed, setPlansFailed] = useState(false);
  const [chosen, setChosen] = useState(target.subserviceId);
  const [openFaq, setOpenFaq] = useState<number | null>(null);

  useEffect(() => {
    let mounted = true;
    const serviceId = target.serviceId;

    fetch(`${API_URL}/services/${serviceId}`, { signal: AbortSignal.timeout(20000) })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: RawService | null) => mounted && setService(data))
      .catch(() => undefined);

    fetch(`${API_URL}/sub-services?service_id=${serviceId}`, { signal: AbortSignal.timeout(20000) })
      .then((r) => {
        // A dead hop and a service with no plans are different answers: one
        // asks the customer to reload, the other just says there are none.
        if (!r.ok) throw new Error(`sub-services ${r.status}`);
        return r.json();
      })
      .then((data: unknown) => {
        if (!mounted) return;
        setPlans(
          listOf<RawSubService>(data).map((item) => ({
            id: str(item?._id ?? item?.id),
            name: str(item?.subservice_name ?? item?.name) || "Service",
            description: str(item?.description),
            price: priceOf(item),
            duration: formatDuration(Number(item?.duration || 0)),
          }))
        );
      })
      .catch(() => {
        if (mounted) {
          setPlans([]);
          setPlansFailed(true);
        }
      });

    fetch(`${API_URL}/services/${serviceId}/content`, { signal: AbortSignal.timeout(20000) })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: RawContent | null) => mounted && setContent(readContent(data)))
      .catch(() => {
        if (mounted) setContent(EMPTY_CONTENT);
      });

    return () => {
      mounted = false;
    };
  }, [target.serviceId]);

  // Scroll lock and Escape belong to the panel, which only exists while it is
  // open, so neither needs unwinding by hand anywhere else.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = previous;
    };
  }, [onClose]);

  // No fallback effect: if the plan the card came from is gone, the first plan
  // is simply what the footer quotes.
  const activePlan = useMemo(() => {
    if (!plans || plans.length === 0) return null;
    return plans.find((plan) => plan.id === chosen) || plans[0];
  }, [plans, chosen]);

  const title = str(service?.service_name ?? service?.name) || target.fallbackTitle;
  const tagline = str(service?.description);
  const heroImage =
    catalogImageUrl(str(service?.image)) ||
    listOf<string>(service?.images).map(catalogImageUrl).find(Boolean) ||
    target.fallbackImage ||
    "";
  const quantity = activePlan ? cartQuantityOf(activePlan.id) : 0;
  const sections = content || EMPTY_CONTENT;
  const planHref = activePlan && service ? `/service/${target.serviceId}?subservice=${activePlan.id}` : "";

  return (
    <>
      <motion.div
        initial={{ opacity: 0 }}
        animate={{ opacity: 1 }}
        exit={{ opacity: 0 }}
        transition={{ duration: 0.18 }}
        onClick={onClose}
        className="fixed inset-0 z-[200] bg-[var(--home-ink)]/45"
      />

      <div className="fixed inset-0 z-[201] flex items-end justify-center pointer-events-none sm:items-center sm:p-6">
        <motion.div
          initial={{ y: 40, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          exit={{ y: 24, opacity: 0 }}
          transition={{ type: "spring", damping: 32, stiffness: 380 }}
          role="dialog"
          aria-modal="true"
          aria-label={title}
          className="pointer-events-auto flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-t-[20px] bg-[var(--home-paper)] sm:max-h-[86dvh] sm:max-w-[680px] sm:rounded-[20px]"
        >
          {/* ── artwork ─────────────────────────────────────────── */}
          <div className="relative h-[150px] shrink-0 bg-[#F1E9DD] sm:h-[190px]">
            {heroImage && !heroFailed ? (
              <Image
                src={heroImage}
                alt={title}
                fill
                sizes="100vw"
                className="object-cover"
                unoptimized={heroImage.startsWith("data:")}
                onError={() => setHeroFailed(true)}
              />
            ) : (
              <span className="flex h-full w-full items-center justify-center text-[var(--home-ink-3)]">
                <Star size={34} strokeWidth={1.25} aria-hidden />
              </span>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close"
              className="absolute right-3 top-3 grid h-9 w-9 place-items-center rounded-full border border-[var(--home-line)] bg-[var(--home-raised)]/95 text-[var(--home-ink-2)] transition-colors hover:text-[var(--home-ink)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--home-accent)]"
            >
              <X size={16} />
            </button>
          </div>

          {/* ── the sheet ───────────────────────────────────────── */}
          <div className="min-h-0 flex-1 overflow-y-auto">
            <div className="px-5 pb-6 pt-5 sm:px-7">
              <h2 className="home-display text-[22px] leading-tight sm:text-[26px]">{title}</h2>
              {tagline && (
                <p className="mt-2 text-[13.5px] leading-relaxed text-[var(--home-ink-2)]">
                  {tagline}
                </p>
              )}

              {/* plans: the service's own sub-services */}
              <section className="mt-6">
                <p className="home-kicker">Choose a plan</p>
                {plans === null ? (
                  <div className="mt-3 flex gap-3 overflow-hidden">
                    {[...Array(3)].map((_, i) => (
                      <div
                        key={i}
                        className="h-[78px] w-[152px] shrink-0 animate-pulse rounded-xl bg-[#F1E9DD]"
                      />
                    ))}
                  </div>
                ) : plans.length === 0 ? (
                  <p className="mt-2 text-[13px] text-[var(--home-ink-2)]">
                    {plansFailed
                      ? "Couldn't load these just now — reload to try again."
                      : "No plans listed yet — check back soon."}
                  </p>
                ) : (
                  <div className="mt-3 flex gap-3 overflow-x-auto pb-2 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                    {plans.map((plan) => {
                      const isActive = activePlan?.id === plan.id;
                      return (
                        <button
                          key={plan.id}
                          type="button"
                          onClick={() => setChosen(plan.id)}
                          aria-pressed={isActive}
                          className={`w-[152px] shrink-0 rounded-xl border p-3 text-left transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--home-accent)] ${
                            isActive
                              ? "border-[var(--home-accent)] bg-[var(--home-raised)]"
                              : "border-[var(--home-line)] bg-[var(--home-raised)] hover:border-[var(--home-line-strong)]"
                          }`}
                        >
                          <span className="line-clamp-2 block text-[13px] font-medium leading-snug text-[var(--home-ink)]">
                            {plan.name}
                          </span>
                          <span className="home-tnum mt-1.5 block text-[13px] font-medium text-[var(--home-ink)]">
                            {plan.price}
                          </span>
                          {plan.duration && (
                            <span className="home-tnum mt-0.5 block text-[11.5px] text-[var(--home-ink-2)]">
                              {plan.duration}
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}

                {activePlan?.description && (
                  <p className="mt-3 text-[13px] leading-relaxed text-[var(--home-ink-2)]">
                    {activePlan.description}
                  </p>
                )}
              </section>

              {/* how it works */}
              {sections.steps.length > 0 && (
                <section className="mt-7 border-t border-[var(--home-line)] pt-6">
                  <p className="home-kicker">How it works</p>
                  <ol className="mt-3 space-y-4">
                    {sections.steps.map((step, index) => (
                      <li key={`${step.title}-${index}`} className="flex gap-3.5">
                        <span className="home-tnum grid h-6 w-6 shrink-0 place-items-center rounded-full border border-[var(--home-line-strong)] text-[11.5px] font-medium text-[var(--home-ink-2)]">
                          {index + 1}
                        </span>
                        <div className="flex min-w-0 flex-1 gap-3">
                          <div className="min-w-0 flex-1">
                            <p className="text-[13.5px] font-medium leading-snug text-[var(--home-ink)]">
                              {step.title}
                            </p>
                            {step.description && (
                              <p className="mt-1 text-[13px] leading-relaxed text-[var(--home-ink-2)]">
                                {step.description}
                              </p>
                            )}
                          </div>
                          {step.image && (
                            <div className="relative h-[62px] w-[62px] shrink-0 overflow-hidden rounded-[10px] bg-[#F1E9DD]">
                              <Image
                                src={step.image}
                                alt=""
                                fill
                                sizes="62px"
                                className="object-cover"
                                unoptimized={step.image.startsWith("data:")}
                              />
                            </div>
                          )}
                        </div>
                      </li>
                    ))}
                  </ol>
                </section>
              )}

              {/* aftercare */}
              {sections.aftercare.length > 0 && (
                <section className="mt-7 border-t border-[var(--home-line)] pt-6">
                  <p className="home-kicker">Aftercare tips</p>
                  <ul className="mt-3 space-y-3">
                    {sections.aftercare.map((tip, index) => (
                      <li
                        key={`${tip.tip}-${index}`}
                        className="border-b border-dashed border-[var(--home-line)] pb-3 last:border-b-0 last:pb-0"
                      >
                        {tip.title && (
                          <p className="text-[13.5px] font-medium text-[var(--home-ink)]">
                            {tip.title}
                          </p>
                        )}
                        <p className="mt-1 text-[13px] leading-relaxed text-[var(--home-ink-2)]">
                          {tip.tip}
                        </p>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {/* faq */}
              {sections.faqs.length > 0 && (
                <section className="mt-7 border-t border-[var(--home-line)] pt-6">
                  <p className="home-kicker">Questions before you book</p>
                  <div className="mt-3 divide-y divide-[var(--home-line)]">
                    {sections.faqs.map((faq, index) => (
                      <div key={`${faq.question}-${index}`}>
                        <button
                          type="button"
                          onClick={() => setOpenFaq(openFaq === index ? null : index)}
                          aria-expanded={openFaq === index}
                          className="flex w-full items-center justify-between gap-4 py-3 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--home-accent)]"
                        >
                          <span className="text-[13.5px] font-medium leading-snug text-[var(--home-ink)]">
                            {faq.question}
                          </span>
                          <ChevronDown
                            size={15}
                            aria-hidden
                            className={`shrink-0 text-[var(--home-ink-2)] transition-transform duration-200 ${
                              openFaq === index ? "rotate-180" : ""
                            }`}
                          />
                        </button>
                        {openFaq === index && (
                          <p className="pb-3 pr-6 text-[13px] leading-relaxed text-[var(--home-ink-2)]">
                            {faq.answer}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {/* the ways out, kept honest: only links that resolve to a real page */}
              <div className="mt-7 flex flex-wrap gap-x-5 gap-y-2">
                {planHref && (
                  <Link
                    href={planHref}
                    className="home-link text-[13px] font-medium"
                    onClick={onClose}
                  >
                    Booking details and time slots
                  </Link>
                )}
                {target.seeAllHref && (
                  <Link href={target.seeAllHref} className="home-link text-[13px] font-medium">
                    See all in this category
                  </Link>
                )}
              </div>
            </div>
          </div>

          {/* ── the answer, then the action ─────────────────────── */}
          {notice && (
            <p className="shrink-0 border-t border-[var(--home-line)] bg-[var(--home-note)] px-5 py-2.5 text-[12.5px] leading-relaxed text-[var(--home-note-ink)] sm:px-7">
              {notice}
            </p>
          )}

          {activePlan && (
            <div className="flex shrink-0 items-center gap-4 border-t border-[var(--home-line)] bg-[var(--home-raised)] px-5 py-3.5 sm:px-7">
              <div className="min-w-0 flex-1">
                <p className="truncate text-[12.5px] text-[var(--home-ink-2)]">{activePlan.name}</p>
                <p className="home-tnum text-[15px] font-medium text-[var(--home-ink)]">
                  {activePlan.price}
                </p>
              </div>

              {quantity > 0 ? (
                <span className="flex items-center gap-1.5">
                  <button
                    type="button"
                    aria-label={`Remove one ${activePlan.name}`}
                    onClick={() => onAddToCart(activePlan.id, -1)}
                    className="grid h-9 w-9 place-items-center rounded-[10px] border border-[var(--home-line)] text-[var(--home-ink-2)] transition-colors hover:border-[var(--home-line-strong)] hover:text-[var(--home-ink)]"
                  >
                    <Minus size={15} />
                  </button>
                  <span className="home-tnum w-6 text-center text-[14px] font-medium text-[var(--home-ink)]">
                    {quantity}
                  </span>
                  <button
                    type="button"
                    aria-label={`Add another ${activePlan.name}`}
                    onClick={() => onAddToCart(activePlan.id, 1)}
                    className="grid h-9 w-9 place-items-center rounded-[10px] border border-[var(--home-line)] text-[var(--home-ink-2)] transition-colors hover:border-[var(--home-line-strong)] hover:text-[var(--home-ink)]"
                  >
                    <Plus size={15} />
                  </button>
                </span>
              ) : (
                <button
                  type="button"
                  onClick={() => onAddToCart(activePlan.id, 1)}
                  className="home-button inline-flex h-10 items-center justify-center rounded-[10px] px-6 text-[13.5px] font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--home-accent)]"
                >
                  Add to cart
                </button>
              )}
            </div>
          )}
        </motion.div>
      </div>
    </>
  );
};

const ServiceDetailSheet: React.FC<ServiceDetailSheetProps> = ({
  target,
  onClose,
  onAddToCart,
  cartQuantityOf,
  notice,
}) => (
  <AnimatePresence>
    {target && (
      <SheetPanel
        key={target.serviceId}
        target={target}
        onClose={onClose}
        onAddToCart={onAddToCart}
        cartQuantityOf={cartQuantityOf}
        notice={notice}
      />
    )}
  </AnimatePresence>
);

export default ServiceDetailSheet;
