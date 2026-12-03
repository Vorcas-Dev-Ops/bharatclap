"use client";

import React, { useEffect, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { Minus, Plus, Star } from "lucide-react";
import { formatDuration } from "@/utils/duration";

interface ServiceCardProps {
  id: string;
  subserviceId?: string;
  image: string;
  title: string;
  rating: number;
  price: string;
  category?: string;
  duration?: number;
  description?: string;
  onAddToCart?: (subserviceId: string, delta: number) => void;
  cartQuantity?: number;
}

/**
 * One bookable job in the services index.
 *
 * Laid out as a listing rather than a poster: the words carry the decision, so the
 * artwork sits small beside them instead of dominating the tile. Price, duration and
 * description come straight from the catalog and are dropped when absent — a job with
 * no rating shows no rating rather than a number nobody gave it.
 */
const ServiceCard: React.FC<ServiceCardProps> = ({
  id,
  subserviceId,
  image,
  title,
  rating,
  price,
  duration,
  description,
  onAddToCart,
  cartQuantity = 0,
}) => {
  const [imgSrc, setImgSrc] = useState(image || "");

  useEffect(() => {
    setImgSrc(image || "");
  }, [image]);

  const href = subserviceId ? `/service/${id}?subservice=${subserviceId}` : `/service/${id}`;
  const length = formatDuration(duration);
  const hasRating = Number(rating) > 0;

  const guard = (event: React.MouseEvent, delta: number) => {
    if (!onAddToCart || !subserviceId) return;
    event.preventDefault();
    event.stopPropagation();
    onAddToCart(subserviceId, delta);
  };

  const stepClass =
    "grid h-7 w-7 place-items-center rounded-[8px] border border-[var(--home-line)] " +
    "text-[var(--home-ink-2)] transition-colors duration-150 " +
    "hover:border-[var(--home-line-strong)] hover:text-[var(--home-ink)] " +
    "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--home-accent)]";

  return (
    <div className="group flex h-full items-start gap-4 rounded-2xl border border-[var(--home-line)] bg-[var(--home-raised)] p-4 transition-[border-color] duration-150 hover:border-[var(--home-line-strong)]">
      {/* ── the listing ─────────────────────────────────────────── */}
      <div className="flex min-w-0 flex-1 flex-col">
        <Link
          href={href}
          className="text-[15px] font-medium leading-snug text-[var(--home-ink)] transition-colors duration-150 hover:text-[var(--home-accent)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--home-accent)]"
        >
          {title}
        </Link>

        {(hasRating || length) && (
          <p className="home-tnum mt-1.5 flex items-center gap-1.5 text-[12.5px] text-[var(--home-ink-2)]">
            {hasRating && (
              <span className="inline-flex items-center gap-1">
                <Star size={12} strokeWidth={1.5} className="text-[var(--home-ink-2)]" aria-hidden />
                {Number(rating).toFixed(1)}
              </span>
            )}
            {hasRating && length && <span aria-hidden>·</span>}
            {length && <span>{length}</span>}
          </p>
        )}

        <p className="home-tnum mt-1.5 text-[14px] font-medium text-[var(--home-ink)]">{price}</p>

        {description && (
          <p className="mt-3 line-clamp-2 border-t border-dashed border-[var(--home-line)] pt-3 text-[13px] leading-relaxed text-[var(--home-ink-2)]">
            {description}
          </p>
        )}

        <Link
          href={href}
          className="home-link mt-3 self-start text-[13px] font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--home-accent)]"
        >
          View details
        </Link>
      </div>

      {/* ── the artwork, kept small enough to sit beside the words ─ */}
      <div className="flex shrink-0 flex-col items-center gap-2">
        <div className="relative h-[88px] w-[88px] shrink-0 overflow-hidden rounded-[10px] bg-[#F1E9DD] sm:h-[112px] sm:w-[112px]">
          {imgSrc ? (
            <Image
              src={imgSrc}
              alt={title}
              fill
              sizes="(max-width: 639px) 88px, 112px"
              className="object-cover"
              unoptimized={imgSrc.startsWith("data:")}
              onError={() => setImgSrc("")}
            />
          ) : (
            <span className="flex h-full w-full items-center justify-center text-[var(--home-ink-3)]">
              <Star size={24} strokeWidth={1.25} aria-hidden />
            </span>
          )}
        </div>

        {onAddToCart && subserviceId && (
          cartQuantity > 0 ? (
            <span className="flex items-center gap-1">
              <button
                type="button"
                aria-label={`Remove one ${title}`}
                onClick={(event) => guard(event, -1)}
                className={stepClass}
              >
                <Minus size={14} />
              </button>
              <span className="home-tnum w-5 text-center text-[13px] font-medium text-[var(--home-ink)]">
                {cartQuantity}
              </span>
              <button
                type="button"
                aria-label={`Add another ${title}`}
                onClick={(event) => guard(event, 1)}
                className={stepClass}
              >
                <Plus size={14} />
              </button>
            </span>
          ) : (
            <button
              type="button"
              onClick={(event) => guard(event, 1)}
              className="inline-flex h-8 w-[72px] items-center justify-center rounded-[8px] border border-[var(--home-line-strong)] text-[13px] font-medium text-[var(--home-ink)] transition-colors duration-150 hover:border-[var(--home-accent)] hover:text-[var(--home-accent)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--home-accent)]"
            >
              Add
            </button>
          )
        )}
      </div>
    </div>
  );
};

export default ServiceCard;
