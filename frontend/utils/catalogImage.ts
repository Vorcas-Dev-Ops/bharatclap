/**
 * Catalog images are stored either as absolute URLs (images.pexels.com,
 * img.icons8.com) or as origin-relative /uploads/... paths written by the
 * admin panel and by catalog-service's image storage.
 *
 * Relative values must stay relative. next.config rewrites /uploads/* to the
 * api-gateway, so the browser resolves them against its own origin, which is
 * what makes them work over LAN, phones and tunnels. Prefixing
 * NEXT_PUBLIC_BACKEND_URL instead bakes one host (http://127.0.0.1:5000) into
 * every src and the image then loads only on the machine running the services.
 */
export const catalogImageUrl = (raw?: string | null): string => {
  if (!raw) return "";
  const url = raw.trim();
  if (!url) return "";
  // Data/blob references and same-origin paths are already loadable as-is.
  if (
    url.startsWith("http://") ||
    url.startsWith("https://") ||
    url.startsWith("/") ||
    url.startsWith("data:") ||
    url.startsWith("blob:")
  ) {
    return url;
  }
  // Some payloads store the path without its leading slash; it has to be
  // root-relative or the rewrite only resolves from whatever page is open.
  if (url.startsWith("uploads/")) return `/${url}`;
  // Anything else has no origin to resolve against; render nothing rather than
  // a src that is guaranteed to 404.
  return "";
};
