// ponytail: shared CORS primitives.
//
// The origin parsing, the allowlist resolution and the origin callback were
// copy-pasted into admin-service, api-gateway, auth-service and refund-service
// — only the origin lists differed, so the copies drifted apart. Each service
// now keeps just its own allowlist policy and uses these helpers.

/** HTTP methods every service accepts. */
export const CORS_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

/**
 * The origins the PUBLIC API services answer to.
 *
 * auth-service and refund-service both serve the customer and partner apps
 * and both answered to exactly this list, so it is declared once here. The
 * admin control plane (admin-service) and the edge (api-gateway) have their
 * OWN, deliberately different, production allowlists and do not use it.
 */
export const PUBLIC_API_ALLOWED_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:5000',
  'http://127.0.0.1:5000',
  'https://bharatclap.in',
];

/** Headers every service accepts (admin-service drops the internal service key). */
export const CORS_ALLOWED_HEADERS = [
  'Content-Type',
  'Authorization',
  'Cache-Control',
  'Pragma',
  'X-Requested-With',
  'Accept',
  'x-internal-service-key',
  'x-correlation-id',
  'x-idempotency-key',
];

/** Strip a trailing slash so `https://x/` and `https://x` compare equal. */
export const normalizeOrigin = (origin: string): string => origin.trim().replace(/\/$/, '');

/** Split a comma separated origin list (CORS_ORIGINS) into normalized origins. */
export const parseOriginList = (value?: string | null): string[] =>
  value
    ? value
        .split(',')
        .map((origin) => normalizeOrigin(origin))
        .filter(Boolean)
    : [];

/** A single valued origin env var (ADMIN_URL, FRONTEND_URL) as a one element list. */
export const parseSingleOrigin = (value?: string | null): string[] =>
  value ? [normalizeOrigin(value)] : [];

export interface AllowedOriginSources {
  /** Origins allowed in every environment. */
  always?: string[];
  /** Origins allowed only outside production. */
  devOnly?: string[];
  /** Origins allowed only in production. */
  prodOnly?: string[];
  /** Comma separated list (CORS_ORIGINS). */
  envList?: string;
  /** Single valued env vars (ADMIN_URL, FRONTEND_URL), already normalized. */
  extra?: string[];
}

/**
 * Build the allowlist for a service.
 *
 * `always` is honoured in every environment; `devOnly` and `prodOnly` follow
 * NODE_ENV. The result is de-duplicated and keeps the source order, which is
 * what `getAllowedOrigins()` used to return.
 */
export const resolveAllowedOrigins = (sources: AllowedOriginSources): string[] => {
  const isProd = process.env.NODE_ENV === 'production';
  const prodOnly = sources.prodOnly ?? [];
  const base = isProd ? prodOnly : [...prodOnly, ...(sources.devOnly ?? [])];

  return Array.from(
    new Set([
      ...(sources.always ?? []).map(normalizeOrigin),
      ...base.map(normalizeOrigin),
      ...parseOriginList(sources.envList),
      ...(sources.extra ?? []),
    ])
  );
};

/**
 * True when `origin` is an origin this application is served from.
 *
 * A browser sets the Origin header itself and a page on another site cannot
 * forge it, so a match is proof that the request came from the application.
 */
export const isOriginAllowed = (
  origin: string | null | undefined,
  allowedOrigins: string[],
  allowLocalhostInDev = process.env.NODE_ENV !== 'production'
): boolean => {
  if (!origin) return false;
  const cleanOrigin = normalizeOrigin(origin);
  if (!cleanOrigin) return false;
  if (allowedOrigins.includes(cleanOrigin)) return true;
  return allowLocalhostInDev && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(cleanOrigin);
};

export interface OriginCheckerOptions {
  /** Allow any localhost / 127.0.0.1 origin (defaults to non-production only). */
  allowLocalhostInDev?: boolean;
  /** Sink for rejected origins. */
  onReject?: (origin: string, normalized: string) => void;
}

/** The CORS options of a public API service, built from the shared policy. */
export interface PublicApiCorsOptions {
  origin: (origin: string | undefined, callback: (err: Error | null, origin?: any) => void) => void;
  credentials: boolean;
  methods: string[];
  allowedHeaders: string[];
}

/**
 * The CORS options the public API services (auth-service, refund-service) use.
 *
 * The allowlist, the env overrides and the origin callback are all shared, so
 * the two services cannot drift into answering different origins.
 */
export const buildPublicApiCorsOptions = (): PublicApiCorsOptions => {
  const allowedOrigins = resolveAllowedOrigins({
    always: PUBLIC_API_ALLOWED_ORIGINS,
    envList: process.env.CORS_ORIGINS,
    extra: parseSingleOrigin(process.env.ADMIN_URL),
  });

  return {
    origin: createOriginChecker(allowedOrigins),
    credentials: true,
    methods: CORS_METHODS,
    allowedHeaders: CORS_ALLOWED_HEADERS,
  };
};

/** The `origin` callback handed to the cors middleware. */
export const createOriginChecker = (
  allowedOrigins: string[],
  options: OriginCheckerOptions = {}
) => {
  const onReject =
    options.onReject ??
    ((origin: string, normalized: string) =>
      console.warn(`[CORS REJECT] Origin '${origin}' (normalized: '${normalized}') blocked.`));

  return (origin: string | undefined, callback: (err: Error | null, origin?: any) => void): void => {
    if (!origin) return callback(null, true);
    const cleanOrigin = normalizeOrigin(origin);
    if (isOriginAllowed(origin, allowedOrigins, options.allowLocalhostInDev ?? process.env.NODE_ENV !== 'production')) {
      return callback(null, true);
    }
    onReject(origin, cleanOrigin);
    return callback(null, false);
  };
};