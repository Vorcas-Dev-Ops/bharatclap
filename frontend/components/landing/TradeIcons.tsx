import React from "react";

/**
 * Trade marks drawn for the partner section.
 *
 * The previous set borrowed lucide, where three trades collapsed into the same
 * silhouette at small size: a cog stood for appliance repair, a heart for
 * beauty, and a sparkle for cleaning — so the list read as a settings menu.
 *
 * These are drawn to one construction instead: a 24px grid, a 1.5 stroke,
 * round joins, no fills except the two dot accents, and every figure centred on
 * the same optical baseline. That is what makes ten different objects read as
 * one tool roll rather than ten borrowed glyphs.
 */
export interface TradeIconProps {
  size?: number;
  className?: string;
}

const Frame = ({
  size = 20,
  className,
  children,
}: TradeIconProps & { children: React.ReactNode }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth={1.5}
    strokeLinecap="round"
    strokeLinejoin="round"
    className={className}
    aria-hidden
    focusable="false"
  >
    {children}
  </svg>
);

/** Spray bottle: the one mark whose action reaches past its own frame. */
export const CleaningIcon = (props: TradeIconProps) => (
  <Frame {...props}>
    <rect x="7.2" y="9.4" width="9.2" height="11.2" rx="2.2" />
    <path d="M9.8 9.4V6.8h4v2.6" />
    <path d="M13.8 6.8h4.6" />
    <path d="M18.4 5.2v3.2" />
    <circle cx="20.5" cy="8.8" r="0.7" fill="currentColor" stroke="none" />
    <circle cx="21.3" cy="11.6" r="0.7" fill="currentColor" stroke="none" />
  </Frame>
);

/** Shears: two blades crossing over two rings. */
export const SalonIcon = (props: TradeIconProps) => (
  <Frame {...props}>
    <circle cx="6.6" cy="18.4" r="2.4" />
    <circle cx="17.4" cy="18.4" r="2.4" />
    <path d="M8.5 16.5 16.7 3.6" />
    <path d="M15.5 16.5 7.3 3.6" />
  </Frame>
);

/** Split unit with airflow underneath. */
export const AcIcon = (props: TradeIconProps) => (
  <Frame {...props}>
    <rect x="3.2" y="5" width="17.6" height="8.8" rx="2.2" />
    <path d="M6.6 10.8h10.8" />
    <path d="M8.2 13.8v2.6M12 13.8v4M15.8 13.8v2.6" />
  </Frame>
);

/** Three-pin plug: prongs, body, lead. */
export const ElectricalIcon = (props: TradeIconProps) => (
  <Frame {...props}>
    <path d="M9 3.2v4M15 3.2v4" />
    <path d="M6.4 7.2h11.2v3.6a5.6 5.6 0 0 1-11.2 0V7.2Z" />
    <path d="M12 16.4v4.4" />
  </Frame>
);

/** Pipe elbow with a union coupling at each open end. */
export const PlumbingIcon = (props: TradeIconProps) => (
  <Frame {...props}>
    <path d="M6 20.4V10.8a5 5 0 0 1 5-5h9.6" />
    <path d="M3.4 16.8h5.2M3.4 20.4h5.2" />
    <path d="M17.4 2.8v5.2M20.6 2.8v5.2" />
  </Frame>
);

/** Roller frame with its grip. */
export const PaintingIcon = (props: TradeIconProps) => (
  <Frame {...props}>
    <rect x="3" y="3.8" width="12.6" height="5.4" rx="1.8" />
    <path d="M15.6 6.5h2.2a1.7 1.7 0 0 1 1.7 1.7v2.1a1.7 1.7 0 0 1-1.7 1.7h-6.3" />
    <path d="M11.5 10.3v4.9" />
    <rect x="9.9" y="15.2" width="3.2" height="6" rx="1.6" />
  </Frame>
);

/** Joiner's mallet, hung by its head. */
export const CarpentryIcon = (props: TradeIconProps) => (
  <Frame {...props}>
    <rect x="6.4" y="6.2" width="11.2" height="4.6" rx="2.2" />
    <path d="M11.6 10.8v10" />
    <path d="M9.3 8.5h5.4" />
  </Frame>
);

/** Beetle seen from above: shell split, six legs, two antennae. */
export const PestControlIcon = (props: TradeIconProps) => (
  <Frame {...props}>
    <ellipse cx="12" cy="13.6" rx="4.2" ry="5.4" />
    <path d="M12 8.6v10.2" />
    <path d="M9.6 6.8 8 4.6M14.4 6.8 16 4.6" />
    <path d="M7.9 11.4 5.2 10.2M7.9 15.8 5.2 17M16.1 11.4l2.7-1.2M16.1 15.8 18.8 17" />
  </Frame>
);

/** Front-loading appliance: door plus the two control marks. */
export const ApplianceIcon = (props: TradeIconProps) => (
  <Frame {...props}>
    <rect x="3.4" y="3.4" width="17.2" height="17.2" rx="3" />
    <circle cx="12" cy="13.8" r="4.4" />
    <circle cx="7" cy="7.4" r="0.75" fill="currentColor" stroke="none" />
    <circle cx="9.9" cy="7.4" r="0.75" fill="currentColor" stroke="none" />
  </Frame>
);

/** Lotus over a still line. */
export const BeautyIcon = (props: TradeIconProps) => (
  <Frame {...props}>
    <path d="M12 3.8c2.4 2.6 3.4 5 3.4 7.4 0 2.7-1.5 4.7-3.4 6.4-1.9-1.7-3.4-3.7-3.4-6.4 0-2.4 1-4.8 3.4-7.4Z" />
    <path d="M12 17.6c-3.2-.1-6-1.6-7.6-4.3 2.8-1.2 5.4-.8 7 1" />
    <path d="M12 17.6c3.2-.1 6-1.6 7.6-4.3-2.8-1.2-5.4-.8-7 1" />
    <path d="M6.6 20.5h10.8" />
  </Frame>
);
