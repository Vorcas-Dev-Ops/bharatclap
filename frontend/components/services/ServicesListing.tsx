"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { motion, AnimatePresence } from "framer-motion";
import { ChevronDown, Search, X } from "lucide-react";
import { API_URL } from "@/config/api";
import { catalogImageUrl } from "@/utils/catalogImage";
import { useCart } from "@/context/CartContext";
import { LoginModal } from "@/components/services/booking/LoginModal";
import TimeSlotModal from "@/components/services/booking/TimeSlotModal";
import CategoryArt from "@/components/landing/CategoryArt";
import ServiceCard from "@/components/services/ServiceCard";
import { hasStoredSession } from "@/utils/sessionToken";

interface CategoryItem {
  id: string;
  name: string;
  slug: string;
  icon?: string;
  image?: string;
  description?: string;
}

interface SubServiceItem {
  id: string;
  serviceId: string;
  serviceName?: string;
  image: string;
  title: string;
  rating: number;
  price: string;
  priceValue: number;
  duration?: number;
  description?: string;
  category?: string;
}

const mapSubServiceItem = (item: any): SubServiceItem => {
  const serviceObj = item.service_id || item.service;
  const rawImg =
    item.image ||
    serviceObj?.image ||
    (Array.isArray(serviceObj?.images) && serviceObj.images[0]) ||
    serviceObj?.category_icon ||
    serviceObj?.category_id?.icon ||
    serviceObj?.category_id?.category_icon ||
    item.category_icon ||
    item.images?.[0];

  const imageUrl = catalogImageUrl(rawImg);

  const basePrice = item.packages?.[0]?.base_price ?? item.base_price ?? 0;

  return {
    id: item._id || item.id,
    serviceId: serviceObj?._id || serviceObj?.id || serviceObj || item.service_id,
    serviceName: serviceObj?.service_name || serviceObj?.name || "",
    image: imageUrl,
    title: item.subservice_name || item.name || "Service",
    // Absent figures stay absent: a card with no rating shows no rating rather
    // than a number nobody gave it.
    rating: Number(item.avg_rating ?? item.rating ?? 0) || 0,
    price: basePrice > 0 ? `₹${basePrice}` : "Price on request",
    priceValue: basePrice,
    duration: Number(item.duration ?? 0) || 0,
    description: item.description || "",
    category:
      serviceObj?.category_id?.category_name?.toLowerCase().replace(/ /g, "-") ||
      "other",
  };
};

/** Shared easing for every transition on this page. */
const EASE: [number, number, number, number] = [0.22, 1, 0.36, 1];

/** A section rule: the same height, type and hairline everywhere on the page. */
const SectionHeading = ({
  title,
  meta,
  action,
}: {
  title: string;
  meta?: string;
  action?: React.ReactNode;
}) => (
  <div className="flex items-baseline justify-between gap-4 border-b border-[var(--home-line)] pb-3">
    <h2 className="text-[15px] font-medium text-[var(--home-ink)]">{title}</h2>
    {(meta || action) && (
      <span className="flex shrink-0 items-baseline gap-4">
        {meta && <span className="home-tnum text-[12px] text-[var(--home-ink-3)]">{meta}</span>}
        {action}
      </span>
    )}
  </div>
);

const CardGridSkeleton = ({ count = 4 }: { count?: number }) => (
  <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
    {[...Array(count)].map((_, i) => (
      <div
        key={i}
        className="flex items-start gap-4 rounded-2xl border border-[var(--home-line)] bg-[var(--home-raised)] p-4"
      >
        <div className="min-w-0 flex-1 space-y-2">
          <div className="h-3.5 w-3/4 animate-pulse rounded bg-[#F1E9DD]" />
          <div className="h-3 w-1/3 animate-pulse rounded bg-[#F1E9DD]" />
          <div className="h-3 w-1/2 animate-pulse rounded bg-[#F1E9DD]" />
          <div className="mt-3 h-3 w-full animate-pulse rounded bg-[#F1E9DD]" />
        </div>
        <div className="h-[88px] w-[88px] shrink-0 animate-pulse rounded-[10px] bg-[#F1E9DD] sm:h-[112px] sm:w-[112px]" />
      </div>
    ))}
  </div>
);

const ServicesListing = () => {
  const searchParams = useSearchParams();

  const [categories, setCategories] = useState<CategoryItem[]>([]);
  const [popularServices, setPopularServices] = useState<SubServiceItem[]>([]);
  const [categorySubServices, setCategorySubServices] = useState<Record<string, SubServiceItem[]>>({});
  const [loadingCategoryIds, setLoadingCategoryIds] = useState<Record<string, boolean>>({});
  const [expandedCategoryIds, setExpandedCategoryIds] = useState<Record<string, boolean>>({});

  const [initialLoading, setInitialLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState(searchParams.get("search") || "");
  const [selectedCategorySlug, setSelectedCategorySlug] = useState<string>("all");

  const [showLoginModal, setShowLoginModal] = useState(false);
  const [noProviderModal, setNoProviderModal] = useState<{
    open: boolean;
    serviceName: string;
    location: string;
  } | null>(null);
  const [slotModal, setSlotModal] = useState<{
    open: boolean;
    subserviceId: string;
    serviceName: string;
  } | null>(null);

  const { cart: contextCart, addToCart, updateQuantity } = useCart();
  const categorySectionRefs = useRef<Record<string, HTMLDivElement | null>>({});

  // Quick lookup for cart item quantities
  const cartMap = useMemo(() => {
    const record: Record<string, number> = {};
    contextCart?.items?.forEach((item: any) => {
      const id = item.subservice_id?._id || item.subservice_id;
      if (id) record[id] = item.quantity;
    });
    return record;
  }, [contextCart]);

  // Fetch the sub-services of one category, once.
  const loadCategorySubServices = useCallback(async (categoryId: string) => {
    setLoadingCategoryIds((prev) => ({ ...prev, [categoryId]: true }));
    try {
      const res = await fetch(`${API_URL}/sub-services?category_id=${categoryId}`, {
        cache: "no-store",
      });
      const data = res.ok ? await res.json() : [];
      const list = Array.isArray(data) ? data : (data as any)?.data || [];
      setCategorySubServices((prev) => ({ ...prev, [categoryId]: list.map(mapSubServiceItem) }));
    } catch (err) {
      console.error(`Error fetching subservices for category ${categoryId}:`, err);
      setCategorySubServices((prev) => ({ ...prev, [categoryId]: [] }));
    } finally {
      setLoadingCategoryIds((prev) => ({ ...prev, [categoryId]: false }));
    }
  }, []);

  // Expand / collapse a category row, loading its jobs on first open.
  const toggleCategory = useCallback(
    (categoryId: string, forceOpen?: boolean) => {
      let willBeOpen = false;
      setExpandedCategoryIds((prev) => {
        const currentlyOpen = !!prev[categoryId];
        willBeOpen = forceOpen !== undefined ? forceOpen : !currentlyOpen;
        return { ...prev, [categoryId]: willBeOpen };
      });

      if (willBeOpen && !categorySubServices[categoryId] && !loadingCategoryIds[categoryId]) {
        void loadCategorySubServices(categoryId);
      }
    },
    [categorySubServices, loadingCategoryIds, loadCategorySubServices],
  );

  // Initial load: Fetch categories and popular services
  const loadInitialData = useCallback(async () => {
    setInitialLoading(true);
    try {
      const [catsRes, popularRes] = await Promise.all([
        fetch(`${API_URL}/categories?activeOnly=true`, { cache: "no-store" }).catch(() => null),
        fetch(`${API_URL}/sub-services?limit=8`, { cache: "no-store" }).catch(() => null),
      ]);

      if (catsRes && catsRes.ok) {
        const catData = await catsRes.json();
        const list = Array.isArray(catData) ? catData : catData.data || [];
        const mappedCats: CategoryItem[] = list.map((c: any) => ({
          id: c._id?.toString() || c.id?.toString() || "",
          name: c.category_name || c.name || "Category",
          slug: (c.category_name || c.name || "").toLowerCase().replace(/ /g, "-"),
          icon: c.icon || c.image || "",
          image: c.image || c.icon || "",
          description: c.description || "",
        }));
        setCategories(mappedCats);

        // If URL has a category parameter, pre-select and expand it
        const paramCat = searchParams.get("category");
        if (paramCat && paramCat !== "all") {
          const matched = mappedCats.find((c) => c.slug === paramCat || c.id === paramCat);
          if (matched) {
            setSelectedCategorySlug(matched.slug);
            toggleCategory(matched.id, true);
          }
        }
      }

      if (popularRes && popularRes.ok) {
        const popData = await popularRes.json();
        const list = Array.isArray(popData) ? popData : popData.data || [];
        setPopularServices(list.map(mapSubServiceItem));
      }
    } catch (err) {
      console.error("Error loading services data:", err);
    } finally {
      setInitialLoading(false);
    }
  }, [searchParams, toggleCategory]);

  useEffect(() => {
    void loadInitialData();
    // The payload is fetched once per mount; searchParams is read inside it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Search narrows the category set; the chip below then narrows it to one.
  const searchedCategories = useMemo(() => {
    if (!searchQuery.trim()) return categories;
    const q = searchQuery.toLowerCase().trim();
    return categories.filter(
      (c) => c.name.toLowerCase().includes(q) || c.description?.toLowerCase().includes(q),
    );
  }, [categories, searchQuery]);

  const visibleCategories = useMemo(() => {
    if (selectedCategorySlug === "all") return searchedCategories;
    return searchedCategories.filter((c) => c.slug === selectedCategorySlug);
  }, [searchedCategories, selectedCategorySlug]);

  const isNarrowed =
    selectedCategorySlug !== "all" || searchedCategories.length !== categories.length;

  // Handle clicking a category chip: it filters the list below to that one
  // category and opens it, so the click lands somewhere useful.
  const handleCategoryChipClick = (cat: CategoryItem | "all") => {
    if (cat === "all") {
      setSelectedCategorySlug("all");
      return;
    }

    setSelectedCategorySlug(cat.slug);
    // Expand category if not open
    toggleCategory(cat.id, true);

    // Scroll smoothly to that category
    setTimeout(() => {
      const el = categorySectionRefs.current[cat.id];
      if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 100);
  };

  // Cart operations
  const handleUpdateQuantity = async (subserviceId: string, delta: number) => {

    if (!hasStoredSession()) {
      setShowLoginModal(true);
      return;
    }

    const currentQty = cartMap[subserviceId] || 0;
    const newQty = currentQty + delta;

    if (currentQty === 0 && delta > 0) {
      const location_id = typeof window !== "undefined" ? localStorage.getItem("userLocationId") : null;
      const location_name = typeof window !== "undefined" ? localStorage.getItem("userLocation") : null;
      const params = new URLSearchParams({ subservice_id: subserviceId });
      if (location_id) params.set("location_id", location_id);
      if (location_name) params.set("location_name", location_name);

      let available = true;
      try {
        const res = await fetch(`${API_URL}/providers/check-availability?${params.toString()}`);
        const data = await res.json();
        available = !!data.available;
      } catch {
        available = true;
      }

      const result = await addToCart(subserviceId, 1);
      if (result && result.error === "NO_PROVIDER_AVAILABLE") {
        setNoProviderModal({
          open: true,
          serviceName: "This service",
          location: location_name || "your area",
        });
      }
    } else {
      await updateQuantity(subserviceId, newQty);
    }
  };

  const handleSlotConfirmed = async (date: string, slot: string) => {
    if (!slotModal) return;
    setSlotModal(null);
    const result = await addToCart(slotModal.subserviceId, 1, date, slot);
    if (result && result.error === "NO_PROVIDER_AVAILABLE") {
      const locationName =
        typeof window !== "undefined" ? localStorage.getItem("userLocation") || "your area" : "your area";
      setNoProviderModal({
        open: true,
        serviceName: slotModal.serviceName,
        location: locationName,
      });
    }
  };

  const query = searchQuery.trim();

  return (
    <div className="pb-20">
      {/* ── Page header ───────────────────────────────────────────── */}
      <section className="border-b border-[var(--home-line)]">
        <div className="mx-auto max-w-7xl px-5 py-12 sm:px-8 sm:py-16">
          <div className="flex flex-col gap-10 lg:flex-row lg:items-end lg:justify-between lg:gap-16">
            <div className="max-w-[44ch]">
              <p className="home-kicker">BharatClap</p>
              <h1 className="home-display home-title mt-3">Services</h1>
              <p className="mt-4 text-[15px] leading-relaxed text-[var(--home-ink-2)]">
                Verified professionals for repairs, installation and cleaning — booked in a
                few taps, priced before you confirm.
              </p>
            </div>

            <div className="w-full lg:max-w-[320px]">
              <label htmlFor="service-search" className="sr-only">
                Search services
              </label>
              <div className="flex h-10 items-center gap-2 rounded-[10px] border border-[var(--home-line)] bg-[var(--home-raised)] px-3 transition-colors duration-150 focus-within:border-[var(--home-line-strong)]">
                <Search size={16} strokeWidth={1.5} className="shrink-0 text-[var(--home-ink-3)]" aria-hidden />
                <input
                  id="service-search"
                  type="text"
                  autoComplete="off"
                  placeholder="Search services"
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  className="w-full bg-transparent text-[14px] text-[var(--home-ink)] placeholder-[var(--home-ink-3)] focus:outline-none"
                />
                {searchQuery && (
                  <button
                    type="button"
                    aria-label="Clear search"
                    onClick={() => setSearchQuery("")}
                    className="grid h-6 w-6 shrink-0 place-items-center rounded-[6px] text-[var(--home-ink-3)] transition-colors duration-150 hover:bg-[var(--home-plinth)] hover:text-[var(--home-ink)]"
                  >
                    <X size={14} strokeWidth={1.5} />
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </section>

      <div className="mx-auto max-w-7xl space-y-12 px-5 pt-10 sm:px-8 sm:pt-12">
        {/* ── 1. Categories ───────────────────────────────────────── */}
        <section>
          <SectionHeading
            title="Categories"
            meta={initialLoading || !isNarrowed ? undefined : `${visibleCategories.length} of ${categories.length}`} 
            action={
              selectedCategorySlug !== "all" ? (
                <button
                  type="button"
                  onClick={() => handleCategoryChipClick("all")}
                  className="home-link text-[12px] font-medium"
                >
                  Clear filter
                </button>
              ) : undefined
            }
          />

          {initialLoading ? (
            <div className="flex flex-wrap gap-2 py-4">
              {[...Array(6)].map((_, i) => (
                <div key={i} className="h-9 w-32 animate-pulse rounded-[10px] bg-[#F1E9DD]" />
              ))}
            </div>
          ) : (
            <div className="flex flex-wrap gap-2 py-4">
              <button
                type="button"
                onClick={() => handleCategoryChipClick("all")}
                className={`h-9 shrink-0 rounded-[10px] border px-3 text-[13px] font-medium transition-colors duration-150 ${
                  selectedCategorySlug === "all" && !query
                    ? "border-[var(--home-line-strong)] bg-[var(--home-plinth)] text-[var(--home-ink)]"
                    : "border-[var(--home-line)] text-[var(--home-ink-2)] hover:border-[var(--home-line-strong)] hover:text-[var(--home-ink)]"
                }`}
              >
                All
              </button>

              {searchedCategories.map((cat) => {
                const isActive = selectedCategorySlug === cat.slug;
                return (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => handleCategoryChipClick(cat)}
                    aria-pressed={isActive}
                    title={cat.name}
                    className={`h-9 max-w-full shrink-0 truncate rounded-[10px] border px-3 text-[13px] font-medium transition-colors duration-150 ${
                      isActive
                        ? "border-[var(--home-line-strong)] bg-[var(--home-plinth)] text-[var(--home-ink)]"
                        : "border-[var(--home-line)] text-[var(--home-ink-2)] hover:border-[var(--home-line-strong)] hover:text-[var(--home-ink)]"
                    }`}
                  >
                    {cat.name}
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* ── 2. Newest catalog jobs ──────────────────────────────── */}
        {!query && (
          <section>
            <SectionHeading title="Recently added" />
            {initialLoading ? (
              <div className="pt-4">
                <CardGridSkeleton />
              </div>
            ) : popularServices.length > 0 ? (
              <div className="grid grid-cols-1 gap-4 pt-4 md:grid-cols-2 lg:grid-cols-3">
                {popularServices.slice(0, 4).map((service) => (
                  <ServiceCard
                    key={service.id}
                    id={service.serviceId}
                    subserviceId={service.id}
                    image={service.image}
                    title={service.title}
                    rating={service.rating}
                    price={service.price}
                    duration={service.duration}
                    description={service.description}
                    category={service.category}
                    onAddToCart={handleUpdateQuantity}
                    cartQuantity={cartMap[service.id]}
                  />
                ))}
              </div>
            ) : (
              <p className="pt-4 text-[14px] text-[var(--home-ink-2)]">
                Nothing new in the catalog right now — browse the full list below.
              </p>
            )}
          </section>
        )}

        {/* ── 3. All services, by category ────────────────────────── */}
        <section>
          <SectionHeading
            title="All services"
            meta={`${visibleCategories.length} ${visibleCategories.length === 1 ? "category" : "categories"}`}
          />

          {initialLoading ? (
            <div className="space-y-3 pt-4">
              {[...Array(4)].map((_, i) => (
                <div
                  key={i}
                  className="h-[150px] animate-pulse rounded-2xl border border-[var(--home-line)] bg-[var(--home-raised)]"
                />
              ))}
            </div>
          ) : visibleCategories.length === 0 ? (
            <div className="mt-4 rounded-2xl border border-[var(--home-line)] bg-[var(--home-raised)] p-8 text-center sm:p-12">
              <p className="text-[15px] font-medium text-[var(--home-ink)]">
                No category matches “{query}”
              </p>
              <button
                type="button"
                onClick={() => setSearchQuery("")}
                className="home-link mt-3 text-[13.5px] font-medium"
              >
                Clear search
              </button>
            </div>
          ) : (
            <div className="space-y-3 pt-4">
              {visibleCategories.map((cat) => {
                const isExpanded = !!expandedCategoryIds[cat.id];
                const isLoadingSub = !!loadingCategoryIds[cat.id];
                const loaded = categorySubServices[cat.id];
                const subServices = loaded || [];

                return (
                  <div
                    key={cat.id}
                    ref={(el) => {
                      categorySectionRefs.current[cat.id] = el;
                    }}
                    className="scroll-mt-24 overflow-hidden rounded-2xl border border-[var(--home-line)] bg-[var(--home-raised)]"
                  >
                    <button
                      type="button"
                      onClick={() => toggleCategory(cat.id)}
                      aria-expanded={isExpanded}
                      className="flex w-full items-center gap-4 px-4 py-4 text-left transition-colors duration-150 hover:bg-[var(--home-plinth)] focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--home-accent)] sm:gap-5 sm:px-6"
                    >
                      <span className="grid h-[72px] w-[88px] shrink-0 place-items-center rounded-[10px] bg-[#F1E9DD]">
                        <CategoryArt icon={cat.icon} size="sm" />
                      </span>

                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[15px] font-medium text-[var(--home-ink)]">
                          {cat.name}
                        </span>
                        {cat.description && (
                          <span className="mt-1 block truncate text-[13px] text-[var(--home-ink-2)]">
                            {cat.description}
                          </span>
                        )}
                      </span>

                      {loaded && (
                        <span className="home-tnum hidden shrink-0 text-[12px] text-[var(--home-ink-3)] sm:block">
                          {loaded.length} {loaded.length === 1 ? "service" : "services"}
                        </span>
                      )}

                      <span
                        className={`grid h-8 w-8 shrink-0 place-items-center rounded-[8px] border transition-[transform,border-color,background-color] duration-150 ${
                          isExpanded
                            ? "rotate-180 border-[var(--home-line-strong)] bg-[var(--home-plinth)] text-[var(--home-ink)]"
                            : "border-[var(--home-line)] text-[var(--home-ink-2)]"
                        }`}
                      >
                        <ChevronDown size={16} strokeWidth={1.5} aria-hidden />
                      </span>
                    </button>

                    <AnimatePresence initial={false}>
                      {isExpanded && (
                        <motion.div
                          key="body"
                          initial={{ opacity: 0 }}
                          animate={{ opacity: 1 }}
                          exit={{ opacity: 0 }}
                          transition={{ duration: 0.18, ease: EASE }}
                          className="border-t border-[var(--home-line)] p-4 sm:p-6"
                        >
                          {isLoadingSub ? (
                            <CardGridSkeleton count={3} />
                          ) : subServices.length > 0 ? (
                            <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
                              {subServices.map((sub) => (
                                <ServiceCard
                                  key={sub.id}
                                  id={sub.serviceId}
                                  subserviceId={sub.id}
                                  image={sub.image || cat.icon || cat.image || ""}
                                  title={sub.title}
                                  rating={sub.rating}
                                  price={sub.price}
                                  duration={sub.duration}
                                  description={sub.description}
                                  category={sub.category || cat.name}
                                  onAddToCart={handleUpdateQuantity}
                                  cartQuantity={cartMap[sub.id]}
                                />
                              ))}
                            </div>
                          ) : (
                            <p className="text-[14px] text-[var(--home-ink-2)]">
                              Nothing is listed under {cat.name} yet.
                            </p>
                          )}
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>

      {/* ── Modals ────────────────────────────────────────────────── */}
      {showLoginModal && <LoginModal onClose={() => setShowLoginModal(false)} />}

      <AnimatePresence>
        {noProviderModal?.open && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.18, ease: EASE }}
              onClick={() => setNoProviderModal(null)}
              className="fixed inset-0 z-[300] bg-[rgba(30,24,19,0.45)]"
            />
            <div className="fixed inset-0 z-[301] flex items-center justify-center p-4">
              <motion.div
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 6 }}
                transition={{ duration: 0.2, ease: EASE }}
                role="dialog"
                aria-modal="true"
                aria-label="No providers available"
                className="w-full max-w-sm rounded-2xl border border-[var(--home-line)] bg-[var(--home-note)] p-6 shadow-[0_8px_24px_rgba(36,28,20,0.10)]"
              >
                <h3 className="text-[16px] font-medium leading-snug text-[var(--home-note-ink)]">
                  {noProviderModal.serviceName} isn&apos;t available in{" "}
                  {noProviderModal.location} yet
                </h3>
                <p className="mt-2 text-[14px] leading-relaxed text-[var(--home-ink-2)]">
                  No verified provider covers this service at your location right now.
                </p>
                <button
                  type="button"
                  onClick={() => setNoProviderModal(null)}
                  className="home-button mt-6 h-10 w-full rounded-[10px] text-[14px] font-medium"
                >
                  Got it
                </button>
              </motion.div>
            </div>
          </>
        )}
      </AnimatePresence>

      {slotModal && (
        <TimeSlotModal
          isOpen={slotModal.open}
          serviceName={slotModal.serviceName}
          mode="add"
          onClose={() => setSlotModal(null)}
          onConfirm={handleSlotConfirmed}
        />
      )}
    </div>
  );
};

export default ServicesListing;
