import Image from 'next/image';

/**
 * The service-icons loading animation.
 *
 * BharatClap is a marketplace of home services, so the brand mark is a ring of
 * service icons - a wrench, a toolbox, a hammer, a plug, a bulb, a leaf, a
 * drink. The loading and refresh states show that same ring: the icons appear
 * one after another in a circle.
 *
 * The asset is a 150x150 animated GIF with 120 frames. It lives in /public and
 * is served as-is (`unoptimized`), because the image optimizer would
 * otherwise re-encode it and the animation would be lost.
 *
 * The GIF has a transparent background, so it drops onto any surface - the
 * slate page shells, the white admin cards - without a tile behind it.
 *
 * It is deliberately only used for the full-page and section loaders and for
 * the standalone refresh indicators. The busy spinners inside buttons stay
 * as they are: at button size the ring collapses into an unreadable smear.
 */
export const SERVICE_ICONS_LOADING_SRC = '/loading/service-icons-loading-v2.gif';

interface ServiceIconsLoaderProps {
  /** Rendered edge length in pixels. */
  size?: number;
  /** Extra classes for the wrapper (margins, alignment). */
  className?: string;
  /** Announced by screen readers while the state is active. */
  label?: string;
}

export default function ServiceIconsLoader({
  size = 64,
  className = '',
  label = 'Loading',
}: ServiceIconsLoaderProps) {
  return (
    <span
      role="status"
      aria-live="polite"
      className={['flex shrink-0 items-center justify-center', className]
        .filter(Boolean)
        .join(' ')}
    >
      <Image
        src={SERVICE_ICONS_LOADING_SRC}
        alt=""
        aria-hidden="true"
        width={size}
        height={size}
        loading="eager"
        unoptimized
      />
      <span className="sr-only">{label}</span>
    </span>
  );
}