"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { Layers } from "lucide-react";
import {
  CATEGORY_ICON_LOAD_TIMEOUT_MS,
  CATEGORY_ICON_MAX_ATTEMPTS,
  CATEGORY_ICON_RETRY_DELAY_MS,
  isCategoryImageSrc,
  resolveCategoryIconSrc,
} from "@/components/common/CategoryIcon";

/** The frame every render is fitted into, in CSS px at the desktop scale. */
const ART_WIDTH = 132;
const ART_HEIGHT = 116;

/** Pixels at or below this alpha are treated as empty margin. */
const ALPHA_FLOOR = 8;

interface Crop {
  /** Opaque bounding box inside the source file. */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Source size, needed to size the <img> so the crop lands at the right scale. */
  naturalW: number;
  naturalH: number;
}

/** One scan per file per session; admins rarely change a category icon twice. */
const cropCache = new Map<string, Crop | null>();

const measureCrop = (img: HTMLImageElement): Crop | null => {
  const naturalW = img.naturalWidth;
  const naturalH = img.naturalHeight;
  if (!naturalW || !naturalH) return null;

  const canvas = document.createElement("canvas");
  canvas.width = naturalW;
  canvas.height = naturalH;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0);

  let data: Uint8ClampedArray;
  try {
    data = ctx.getImageData(0, 0, naturalW, naturalH).data;
  } catch {
    // A cross-origin icon taints the canvas; draw it uncropped instead.
    return null;
  }

  let x0 = naturalW;
  let y0 = naturalH;
  let x1 = -1;
  let y1 = -1;
  let painted = 0;

  for (let y = 0; y < naturalH; y++) {
    const row = y * naturalW * 4;
    for (let x = 0; x < naturalW; x++) {
      if (data[row + x * 4 + 3] > ALPHA_FLOOR) {
        painted++;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }

  if (painted < 8) return null;
  return {
    x: x0,
    y: y0,
    w: x1 - x0 + 1,
    h: y1 - y0 + 1,
    naturalW,
    naturalH,
  };
};

interface CategoryArtProps {
  icon?: string;
  className?: string;
  /**
   * `md` is the full artwork frame, for the wide category grid. `sm` is a
   * quarter-scale frame for dense icon tiles, where the desktop box is wider
   * than the card. `xs` is a list bullet, sized against a line of body copy.
   * Scaling a wrapper instead does not work: a transform on an inline span is
   * ignored, so the artwork keeps overflowing its tile.
   */
  size?: "xs" | "sm" | "md";
}

/** Box each size occupies in the layout, the scale from the art frame, and the glyph that stands in for a missing render. */
const FRAMES = {
  xs: { box: "h-9 w-9", scale: "scale-[0.2727]", glyph: 22 },
  sm: { box: "h-[64px] w-[72px]", scale: "scale-[0.5455]", glyph: 34 },
  md: {
    box: "h-[92px] w-[104px] sm:h-[116px] sm:w-[132px]",
    scale: "scale-[0.7879] sm:scale-100",
    glyph: 52,
  },
} as const;

/**
 * The four states a tile can be in.
 *
 * `empty` means there is no artwork to fetch at all, so the glyph is the
 * answer from the start. `loading` is a request in flight. `loaded` is the
 * artwork. `failed` is a request that ran out of attempts.
 */
type ArtStatus = "empty" | "loading" | "loaded" | "failed";

/**
 * A category render, cropped to its artwork instead of its canvas.
 *
 * The admin-uploaded webp files all arrive 256px square but each one keeps a
 * different amount of transparent margin — 0 to 48px on the left alone — so
 * laying them out as plain images leaves every figure starting on a different
 * line. This measures each file's opaque box from its alpha channel and fits
 * that box, rather than the file, into a shared frame: centred on the artwork
 * horizontally, and resting on a shared baseline.
 *
 * The tile has three states. While the file is in flight the artwork frame
 * holds a pulsing placeholder, so a slow connection or a server that is
 * struggling reads as "still loading" instead of an empty gap. A request that
 * fails is tried once more, because a flaky connection or a server that was
 * still booting is the common case and it recovers on the next request. Only
 * when the file is genuinely unavailable does the fallback glyph take over.
 */
const CategoryArt = ({ icon, className = "", size = "md" }: CategoryArtProps) => {
  const frame = FRAMES[size];
  const src = resolveCategoryIconSrc(icon);
  const isImage = isCategoryImageSrc(src);

  const [crop, setCrop] = useState<Crop | null>(() => cropCache.get(src) ?? null);
  const [settled, setSettled] = useState(() => cropCache.has(src));
  const [status, setStatus] = useState<ArtStatus>(() =>
    !isImage ? "empty" : cropCache.has(src) ? "loaded" : "loading"
  );
  const [attempt, setAttempt] = useState(0);
  const [renderedSrc, setRenderedSrc] = useState(src);

  const imgRef = useRef<HTMLImageElement | null>(null);
  const statusRef = useRef<ArtStatus>(status);
  const attemptRef = useRef(0);
  const retryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hangTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // A new source starts the cycle over: the crop, the failure and the attempt
  // count all belong to the file that was there before.
  if (renderedSrc !== src) {
    setRenderedSrc(src);
    setCrop(cropCache.get(src) ?? null);
    setSettled(cropCache.has(src));
    statusRef.current = !isImage ? "empty" : cropCache.has(src) ? "loaded" : "loading";
    setStatus(statusRef.current);
    setAttempt(0);
    attemptRef.current = 0;
  }

  const clearTimers = useCallback(() => {
    if (retryTimer.current) {
      clearTimeout(retryTimer.current);
      retryTimer.current = null;
    }
    if (hangTimer.current) {
      clearTimeout(hangTimer.current);
      hangTimer.current = null;
    }
  }, []);

  const setPhase = useCallback((next: ArtStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  const read = useCallback(() => {
    const img = imgRef.current;
    if (!img || !img.naturalWidth) return;

    if (!cropCache.has(src)) {
      const next = measureCrop(img);
      if (cropCache.size > 64) cropCache.clear();
      cropCache.set(src, next);
      setCrop(next);
    }
    setSettled(true);
    setPhase("loaded");
  }, [src, setPhase]);

  /**
   * The request failed. It is tried once more before the fallback glyph is
   * accepted, because a slow or briefly unhappy server is the common case and
   * it recovers on the next request.
   */
  const fail = useCallback(() => {
    if (statusRef.current === "failed" || statusRef.current === "loaded") return;
    clearTimers();
    attemptRef.current += 1;

    if (attemptRef.current < CATEGORY_ICON_MAX_ATTEMPTS) {
      retryTimer.current = setTimeout(() => {
        retryTimer.current = null;
        setSettled(false);
        setPhase("loading");
        setAttempt(attemptRef.current);
      }, CATEGORY_ICON_RETRY_DELAY_MS);
      return;
    }

    setPhase("failed");
  }, [clearTimers, setPhase]);

  useEffect(() => {
    // An image served from cache is already decoded when the effect runs, so its
    // load event never fires.
    if (imgRef.current?.complete) read();
  }, [read, attempt]);

  // A request that never settles (a server that accepts the connection and then
  // goes quiet) must not leave the tile shimmering forever.
  useEffect(() => {
    if (status !== "loading") return;
    hangTimer.current = setTimeout(fail, CATEGORY_ICON_LOAD_TIMEOUT_MS);
    return () => {
      if (hangTimer.current) {
        clearTimeout(hangTimer.current);
        hangTimer.current = null;
      }
    };
  }, [status, attempt, fail]);

  useEffect(() => clearTimers, [clearTimers]);

  if (status === "empty" || status === "failed") {
    return (
      <span
        className={`flex items-center justify-center text-[var(--home-ink-3)] ${frame.box} ${className}`}
      >
        <Layers size={frame.glyph} strokeWidth={1.5} aria-hidden />
      </span>
    );
  }

  const scale = crop ? Math.min(ART_WIDTH / crop.w, ART_HEIGHT / crop.h) : 0;

  const imgStyle: React.CSSProperties = crop
    ? {
        position: "absolute",
        left: 0,
        top: 0,
        maxWidth: "none",
        width: crop.naturalW * scale,
        height: crop.naturalH * scale,
        transform: `translate(${(ART_WIDTH - crop.w * scale) / 2 - crop.x * scale}px, ${
          ART_HEIGHT - (crop.y + crop.h) * scale
        }px)`,
      }
    : {
        position: "absolute",
        left: 0,
        top: 0,
        width: "100%",
        height: "100%",
        objectFit: "contain",
      };

  return (
    <span
      className={`relative block shrink-0 ${frame.box} ${className}`}
    >
      {status === "loading" && (
        <span
          aria-hidden
          className="absolute inset-0 animate-pulse rounded-lg bg-[#F1E9DD]"
        />
      )}
      <span
        className={`absolute left-0 top-0 origin-top-left ${frame.scale}`}
        style={{ width: ART_WIDTH, height: ART_HEIGHT }}
      >
        <img
          key={`${src}#${attempt}`}
          ref={imgRef}
          src={src}
          alt=""
          aria-hidden
          decoding="async"
          onLoad={read}
          onError={fail}
          style={imgStyle}
          className={`transition-opacity duration-200 ${settled ? "opacity-100" : "opacity-0"}`}
        />
      </span>
    </span>
  );
};

export default CategoryArt;
