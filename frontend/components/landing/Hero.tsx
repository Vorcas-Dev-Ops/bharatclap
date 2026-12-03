"use client";

import React, { useMemo, useRef, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { useRouter } from "next/navigation";
import Cookies from "js-cookie";
import { ArrowRight, LoaderCircle, MapPin, Navigation, Search } from "lucide-react";

import { API_URL } from "@/config/api";
import { isCityServiceable } from "@/config/cities";
import { reverseGeocode } from "@/utils/geocode";

/**
 * The field answers with real catalog rows, read from the same endpoints the
 * services page uses, so a suggestion can only point at something that exists.
 * There is no search endpoint to call and the catalog is small: it is fetched
 * once, on first focus, then matched in memory as the customer types.
 */
type Suggestion = {
  key: string;
  label: string;
  context: string;
  href: string;
  price: number;
};

/** The two lists from the catalog API share most of these fields; both are read from here. */
type CatalogPayload = {
  _id?: string;
  id?: string;
  name?: string;
  category_name?: string;
  subservice_name?: string;
  base_price?: number | string;
  packages?: { base_price?: number | string }[];
  service_id?:
    | string
    | {
        _id?: string;
        id?: string;
        service_name?: string;
        category_id?: { category_name?: string };
      };
};

const MIN_QUERY = 2;
const SUGGESTION_LIMIT = 6;

const asList = (payload: unknown): CatalogPayload[] =>
  Array.isArray(payload)
    ? (payload as CatalogPayload[])
    : ((payload as { data?: CatalogPayload[] })?.data ?? []);

const toSlug = (name: string) => name.toLowerCase().replace(/ /g, "-");

/**
 * Match on whole words, never on substrings: "ac" should find AC Repair and not
 * Facial. Every word the customer types has to open a word of the name or of the
 * service it belongs to, and a name that starts with it ranks first.
 */
const wordsOf = (value: string) =>
  value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

const scoreSuggestion = (suggestion: Suggestion, query: string) => {
  const tokens = wordsOf(query);
  if (!tokens.length) return 0;

  if (suggestion.label.toLowerCase() === query) return 200;

  const labelWords = wordsOf(suggestion.label);
  const contextWords = wordsOf(suggestion.context);

  let total = 0;
  for (const token of tokens) {
    if (labelWords[0]?.startsWith(token)) total += 100;
    else if (labelWords.some((word) => word.startsWith(token))) total += 70;
    else if (contextWords.some((word) => word.startsWith(token))) total += 30;
    else return 0;
  }
  return total / tokens.length;
};

/** Keep the typed letters darker than the rest of the name, so the match is visible at a glance. */
const MatchMark = ({ label, query }: { label: string; query: string }) => {
  const at = query ? label.toLowerCase().indexOf(query.toLowerCase()) : -1;
  if (at === -1) return <>{label}</>;
  return (
    <>
      {label.slice(0, at)}
      <mark className="bg-transparent font-medium text-[var(--home-ink)]">
        {label.slice(at, at + query.length)}
      </mark>
      {label.slice(at + query.length)}
    </>
  );
};

const Hero = () => {
  const router = useRouter();
  const [searchQuery, setSearchQuery] = useState("");
  const [detecting, setDetecting] = useState(false);
  const [outOfAreaNotice, setOutOfAreaNotice] = useState<string | null>(null);
  const [userRole, setUserRole] = useState<string | null>(null);

  const [catalog, setCatalog] = useState<Suggestion[] | null>(null);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);

  const fieldRef = useRef<HTMLFormElement | null>(null);
  const catalogRequested = useRef(false);

  React.useEffect(() => {
    setUserRole(Cookies.get("userRole") || null);
  }, []);

  // One read of the catalog, on first focus. Never again in this mount.
  const loadCatalog = async () => {
    if (catalogRequested.current) return;
    catalogRequested.current = true;

    try {
      const [categoriesRes, subServicesRes] = await Promise.all([
        fetch(`${API_URL}/categories`).catch(() => null),
        fetch(`${API_URL}/sub-services?limit=300`).catch(() => null),
      ]);

      const rows: Suggestion[] = [];

      if (categoriesRes?.ok) {
        for (const category of asList(await categoriesRes.json())) {
          const name = String(category.category_name || category.name || "").trim();
          if (!name) continue;
          rows.push({
            key: `category-${category._id || category.id || name}`,
            label: name,
            context: "Category",
            href: `/services?category=${encodeURIComponent(toSlug(name))}`,
            price: 0,
          });
        }
      }

      if (subServicesRes?.ok) {
        const seen = new Set<string>();
        for (const item of asList(await subServicesRes.json())) {
          const id = String(item._id || item.id || "");
          const label = String(item.subservice_name || item.name || "").trim();
          if (!id || !label || seen.has(id)) continue;
          seen.add(id);

          const service =
            item.service_id && typeof item.service_id === "object" ? item.service_id : null;
          const serviceId = service
            ? String(service._id || service.id || "")
            : String(item.service_id || "");
          const serviceName = String(service?.service_name || "");
          const categoryName = String(service?.category_id?.category_name || "");

          rows.push({
            key: `service-${id}`,
            label,
            context: [serviceName, categoryName].filter(Boolean).join(" · ") || "Service",
            href: serviceId
              ? `/service/${serviceId}?subservice=${id}`
              : `/services?search=${encodeURIComponent(label)}`,
            price: Number(item.packages?.[0]?.base_price ?? item.base_price ?? 0),
          });
        }
      }

      setCatalog(rows);
    } catch {
      setCatalog([]);
    }
  };

  // Dismiss on any click outside the field.
  React.useEffect(() => {
    if (!suggestOpen) return;
    const closeOnOutsideClick = (event: MouseEvent) => {
      if (fieldRef.current && !fieldRef.current.contains(event.target as Node)) {
        setSuggestOpen(false);
      }
    };
    document.addEventListener("mousedown", closeOnOutsideClick);
    return () => document.removeEventListener("mousedown", closeOnOutsideClick);
  }, [suggestOpen]);

  const query = searchQuery.trim();
  const showSuggestions = suggestOpen && query.length >= MIN_QUERY;

  const matches = useMemo(() => {
    const lowered = query.toLowerCase();
    if (!catalog || lowered.length < MIN_QUERY) return [];

    return catalog
      .map((suggestion) => ({ suggestion, score: scoreSuggestion(suggestion, lowered) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.suggestion.label.length - b.suggestion.label.length)
      .slice(0, SUGGESTION_LIMIT)
      .map((entry) => entry.suggestion);
  }, [catalog, query]);

  const goToSuggestion = (suggestion: Suggestion) => {
    setSuggestOpen(false);
    router.push(suggestion.href);
  };

  const handleSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (!showSuggestions) return;

    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((current) => Math.min(current + 1, Math.max(matches.length - 1, 0)));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((current) => Math.max(current - 1, 0));
    } else if (event.key === "Escape") {
      setSuggestOpen(false);
    } else if (event.key === "Enter" && matches[activeIndex]) {
      event.preventDefault();
      goToSuggestion(matches[activeIndex]);
    }
  };

  const handleDetectLocation = () => {
    if (!navigator.geolocation) return;
    setDetecting(true);
    setOutOfAreaNotice(null);

    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        try {
          const { latitude, longitude } = pos.coords;
          const result = await reverseGeocode(latitude, longitude);
          const detectedCity = result.city || "";

          if (!isCityServiceable(detectedCity)) {
            setOutOfAreaNotice(
              `You appear to be near ${detectedCity || "an area we have not listed yet"}. BharatClap covers Bengaluru only, for now.`
            );
          } else {
            setOutOfAreaNotice(null);
          }
        } catch {
          // Graceful fallback
        } finally {
          setDetecting(false);
        }
      },
      () => {
        setDetecting(false);
      },
      { timeout: 10000 }
    );
  };

  const handleSearch = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setSuggestOpen(false);
    if (searchQuery.trim()) {
      router.push(`/services?search=${encodeURIComponent(searchQuery.trim())}`);
    } else {
      router.push("/services");
    }
  };

  return (
    <section className="relative overflow-hidden">
      <div className="grid grid-cols-1 lg:grid-cols-2">
        {/* ── The words ─────────────────────────────────────────────────── */}
        <div className="flex items-center">
          <div className="w-full px-5 pb-12 pt-10 sm:px-8 lg:py-24 lg:pl-[max(2rem,calc((100vw-80rem)/2+2rem))] lg:pr-10">
            {/* Out-of-area notice: quiet, dismissible, never blocks the page */}
            {outOfAreaNotice && (
              <div
                role="status"
                className="mb-8 flex items-start gap-3 rounded-lg border border-[var(--home-line)] bg-[var(--home-note)] p-3 text-[13px] leading-[20px] text-[var(--home-note-ink)]"
              >
                <MapPin size={16} strokeWidth={1.5} className="mt-0.5 shrink-0" aria-hidden />
                <p className="flex-1">{outOfAreaNotice}</p>
                <button
                  type="button"
                  onClick={() => setOutOfAreaNotice(null)}
                  className="shrink-0 text-[12px] font-medium underline underline-offset-2"
                >
                  Dismiss
                </button>
              </div>
            )}

            <p className="flex items-center gap-2 text-[13px] font-medium text-[var(--home-ink-3)]">
              <MapPin size={16} strokeWidth={1.5} aria-hidden />
              Now serving Bengaluru
            </p>

            <h1 className="home-display mt-5 text-balance text-[2.5rem] leading-[1.04] sm:text-[3rem] lg:text-[3.25rem] xl:text-[3.75rem]">
              Book home services in Bengaluru
            </h1>

            <p className="mt-5 max-w-[46ch] text-[15px] leading-[24px] text-[var(--home-ink-2)] sm:text-base">
              AC repair, deep cleaning, electrical and plumbing work — carried out by
              verified technicians at your door, at a price you agree to first.
            </p>

            {/* One field, one button. The field answers with the catalog as you type. */}
            <form
              ref={fieldRef}
              role="search"
              onSubmit={handleSearch}
              className="relative z-20 mt-8 max-w-[38rem]"
            >
              <div className="flex items-center gap-1 rounded-xl border border-[var(--home-line)] bg-[var(--home-raised)] p-1.5 shadow-[0_1px_2px_rgba(36,28,20,0.05)] transition-colors focus-within:border-[var(--home-line-strong)]">
                <button
                  type="button"
                  onClick={handleDetectLocation}
                  disabled={detecting}
                  title="Check that we cover your area"
                  aria-busy={detecting}
                  className="flex shrink-0 items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] font-medium text-[var(--home-ink-2)] transition-colors hover:bg-[var(--home-plinth)] hover:text-[var(--home-ink)] disabled:opacity-50"
                >
                  {detecting ? (
                    <LoaderCircle size={16} strokeWidth={1.5} className="animate-spin" aria-hidden />
                  ) : (
                    <Navigation size={16} strokeWidth={1.5} aria-hidden />
                  )}
                  <span className="hidden sm:inline">Bengaluru</span>
                </button>

                <span className="h-6 w-px shrink-0 bg-[var(--home-line)]" aria-hidden />

                <label htmlFor="hero-search" className="sr-only">
                  Search for a service
                </label>
                <input
                  id="hero-search"
                  type="text"
                  role="combobox"
                  autoComplete="off"
                  aria-expanded={showSuggestions && matches.length > 0}
                  aria-controls={matches.length > 0 ? "hero-search-suggestions" : undefined}
                  aria-autocomplete="list"
                  aria-activedescendant={
                    showSuggestions && matches[activeIndex]
                      ? `hero-option-${activeIndex}`
                      : undefined
                  }
                  placeholder="AC repair, deep cleaning, electrician"
                  value={searchQuery}
                  onFocus={() => {
                    setSuggestOpen(true);
                    void loadCatalog();
                  }}
                  onBlur={(event) => {
                    if (!fieldRef.current?.contains(event.relatedTarget as Node)) {
                      setSuggestOpen(false);
                    }
                  }}
                  onChange={(event) => {
                    setSearchQuery(event.target.value);
                    setActiveIndex(0);
                    setSuggestOpen(true);
                  }}
                  onKeyDown={handleSearchKeyDown}
                  className="min-w-0 flex-1 bg-transparent px-2 py-2 text-[15px] text-[var(--home-ink)] outline-none placeholder:text-[var(--home-ink-3)]"
                />

                <button
                  type="submit"
                  className="home-button flex shrink-0 items-center gap-2 rounded-lg px-3.5 py-2.5 text-[14px] font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--home-accent)]"
                >
                  <Search size={16} strokeWidth={1.5} aria-hidden />
                  <span className="hidden sm:inline">Search</span>
                </button>
              </div>

              {showSuggestions && (
                <div className="absolute left-0 right-0 top-full z-30 mt-2 overflow-hidden rounded-xl border border-[var(--home-line)] bg-[var(--home-raised)] shadow-[0_8px_24px_rgba(36,28,20,0.06)]">
                  {!catalog ? (
                    <p
                      role="status"
                      className="flex items-center gap-2 px-3 py-3 text-[13px] text-[var(--home-ink-3)]"
                    >
                      <LoaderCircle size={16} strokeWidth={1.5} className="animate-spin" aria-hidden />
                      Searching the catalog…
                    </p>
                  ) : matches.length === 0 ? (
                    <p
                      role="status"
                      className="px-3 py-3 text-[13px] leading-[20px] text-[var(--home-ink-3)]"
                    >
                      No service matches “{query}”. Try AC, cleaning or electrician.
                    </p>
                  ) : (
                    <>
                      <div
                        id="hero-search-suggestions"
                        role="listbox"
                        aria-label="Matching services"
                        className="py-1"
                      >
                        {matches.map((suggestion, index) => (
                          <button
                            key={suggestion.key}
                            id={`hero-option-${index}`}
                            type="button"
                            role="option"
                            aria-selected={index === activeIndex}
                            onMouseDown={(event) => event.preventDefault()}
                            onMouseEnter={() => setActiveIndex(index)}
                            onClick={() => goToSuggestion(suggestion)}
                            className={`flex w-full items-center gap-3 px-3 py-2 text-left transition-colors ${
                              index === activeIndex ? "bg-[var(--home-plinth)]" : ""
                            }`}
                          >
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-[14px] leading-[20px] text-[var(--home-ink)]">
                                <MatchMark label={suggestion.label} query={query} />
                              </span>
                              <span className="mt-0.5 block truncate text-[12px] leading-[16px] text-[var(--home-ink-3)]">
                                {suggestion.context}
                              </span>
                            </span>
                            {suggestion.price > 0 && (
                              <span className="home-tnum shrink-0 text-[12px] font-medium text-[var(--home-ink-2)]">
                                ₹{suggestion.price}
                              </span>
                            )}
                          </button>
                        ))}
                      </div>

                      <button
                        type="submit"
                        className="flex w-full items-center justify-between gap-3 border-t border-[var(--home-line)] px-3 py-2.5 text-left text-[13px] text-[var(--home-ink-3)] transition-colors hover:bg-[var(--home-plinth)] hover:text-[var(--home-ink)]"
                      >
                        <span className="truncate">See all results for “{query}”</span>
                        <ArrowRight size={16} strokeWidth={1.5} className="shrink-0" aria-hidden />
                      </button>
                    </>
                  )}
                </div>
              )}
            </form>

            {!userRole && (
              <Link
                href="/services"
                className="home-link mt-6 inline-flex items-center gap-2 text-[14px] font-medium"
              >
                Browse all services
                <ArrowRight size={16} strokeWidth={1.5} aria-hidden />
              </Link>
            )}
          </div>
        </div>

        {/* ── The room: one photograph, the visit itself ───────────────── */}
        <div className="relative h-[72vw] max-h-[420px] w-full sm:h-[52vw] lg:h-auto lg:max-h-none lg:min-h-[620px]">
          {/* Cover crops this 1385x1136 frame hard between 1024 and 1150 wide: bias the
              window left to keep the print on the uniform, up to keep both heads in the
              short tablet band. */}
          <Image
            src="/images/hero/bharatclap-technician.jpeg"
            alt="A BharatClap technician in uniform taking a seated customer's temperature with a non-contact thermometer"
            fill
            priority
            sizes="(min-width: 1024px) 50vw, 100vw"
            className="object-cover object-[30%_10%]"
          />
        </div>
      </div>
    </section>
  );
};

export default Hero;
