"use client";

import React, { useState } from "react";
import { Layers } from "lucide-react";

interface CategoryIconProps {
  icon?: string;
  name?: string;
  categoryName?: string;
  className?: string;
  size?: number;
}

/**
 * Resolve an icon source. A relative path like `uploads/...` stays relative so
 * Next.js rewrites it on the same origin, avoiding CORS and host mismatches.
 */
export const resolveCategoryIconSrc = (icon?: string): string => {
  const src = icon || "";
  return src.startsWith("uploads/") ? `/${src}` : src;
};

export const isCategoryImageSrc = (src: string): boolean =>
  Boolean(src) &&
  (src.startsWith("http://") ||
    src.startsWith("https://") ||
    src.startsWith("/uploads/") ||
    src.startsWith("data:") ||
    /\.(svg|png|jpg|jpeg|webp)$/i.test(src));

/**
 * How many requests one image gets before the fallback glyph is accepted as
 * the answer. The retry covers the transient cases - a flaky connection, a
 * server that was still booting - which are common on a slow network and must
 * not end in a permanent placeholder.
 */
export const CATEGORY_ICON_MAX_ATTEMPTS = 2;

/** Pause before the retry, so a burst of failures does not hammer the origin. */
export const CATEGORY_ICON_RETRY_DELAY_MS = 700;

/**
 * How long one request may hang before it counts as failed. A server that
 * accepts the connection and then goes quiet would otherwise leave the
 * placeholder spinning forever.
 */
export const CATEGORY_ICON_LOAD_TIMEOUT_MS = 15000;

export const CategoryIcon: React.FC<CategoryIconProps> = ({
  icon,
  name,
  categoryName,
  className = "w-5 h-5",
  size,
}) => {
  const [imgError, setImgError] = useState(false);
  const [loading, setLoading] = useState(() =>
    Boolean(icon) && isCategoryImageSrc(resolveCategoryIconSrc(icon))
  );
  const [attempt, setAttempt] = useState(0);
  const [lastIcon, setLastIcon] = useState(icon);
  const displayName = name || categoryName;

  // A new source clears the previous failure without an extra effect pass.
  if (lastIcon !== icon) {
    setLastIcon(icon);
    setImgError(false);
    setLoading(Boolean(icon) && isCategoryImageSrc(resolveCategoryIconSrc(icon)));
    setAttempt(0);
  }

  // Resolve image source: relative /uploads/... paths are kept relative so
  // Next.js rewrites them on the same origin.
  const resolvedSrc = resolveCategoryIconSrc(icon);

  const isImageFile =
    Boolean(resolvedSrc) && !imgError && isCategoryImageSrc(resolvedSrc);

  if (isImageFile) {
    const fitClass = className.includes("object-") ? "" : "object-contain";
    const dim = size || 80;

    return (
      <img
        key={`${resolvedSrc}#${attempt}`}
        src={resolvedSrc}
        alt={displayName || "Category icon"}
        width={dim}
        height={dim}
        loading="eager"
        decoding="async"
        onLoad={() => setLoading(false)}
        onError={() => {
          // One retry before the placeholder: a slow or briefly unhappy server
          // is the common case and it recovers on the next request.
          if (attempt + 1 < CATEGORY_ICON_MAX_ATTEMPTS) {
            setTimeout(() => {
              setLoading(true);
              setAttempt((a) => a + 1);
            }, CATEGORY_ICON_RETRY_DELAY_MS);
            return;
          }
          setLoading(false);
          setImgError(true);
        }}
        style={loading ? { opacity: 0, backgroundColor: "#E2E8F0" } : undefined}
        className={`${className} ${fitClass} ${loading ? "animate-pulse" : ""}`.trim()}
      />
    );
  }

  // If no uploaded icon exists, render a clean modern subtle placeholder instead of hardcoded default icons
  return (
    <div className={`flex items-center justify-center rounded-2xl bg-slate-100 text-slate-400 ${className}`}>
      <Layers className="w-1/2 h-1/2 opacity-40" />
    </div>
  );
};

export default CategoryIcon;
