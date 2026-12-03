/**
 * Validation and normalisation for browser-reported client errors.
 *
 * A client error is attacker-controlled input: anybody can POST anything to
 * the endpoint that accepts it. So the payload is validated and trimmed here,
 * ONCE, and the SAME function runs on both sides of the hop:
 *
 *   browser -> api-gateway (public)  -> service /internal/logs (internal key)
 *
 * The gateway runs it before forwarding and the log route runs it again
 * before writing, so a compromised or buggy intermediary still cannot write a
 * row the browser was not allowed to send.
 *
 * Nothing here trusts the client: unknown fields are dropped, every value is
 * length-capped, and anything that looks like a credential is redacted before
 * it can reach the log table.
 */

export type ClientErrorCategory = 'user' | 'provider';

export type ClientErrorContextValue = string | number | boolean;

export interface ClientErrorContext {
  [key: string]: ClientErrorContextValue;
}

export interface ClientErrorInput {
  message?: unknown;
  stack?: unknown;
  path?: unknown;
  category?: unknown;
  source?: unknown;
  userAgent?: unknown;
  release?: unknown;
  context?: unknown;
}

export interface NormalizedClientError {
  message: string;
  stack: string | null;
  path: string | null;
  category: ClientErrorCategory;
  source: string | null;
  userAgent: string | null;
  release: string | null;
  context: ClientErrorContext;
}

export const CLIENT_ERROR_LIMITS = {
  message: 500,
  stack: 4000,
  path: 300,
  source: 60,
  userAgent: 300,
  release: 60,
  contextValue: 200,
  batchSize: 10,
} as const;

/**
 * The only context keys that are stored. Everything else the browser sends is
 * dropped, so a report can never smuggle an arbitrary JSON blob into the log
 * table (or a field the reader would mistake for something else).
 */
export const CLIENT_ERROR_CONTEXT_KEYS = [
  'route',
  'component',
  'viewport',
  'referrer',
  'appVersion',
  'city',
  'online',
  'referenceId',
] as const;

// A JWT (three dot-separated base64url segments) and a bearer token are the two
// shapes that actually show up inside an error message. Both are redacted
// before the message is stored.
const JWT_PATTERN = /eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;

/** Remove credential-shaped substrings from a free-text field. */
export const redactSecrets = (text: string): string =>
  text.replace(JWT_PATTERN, '[REDACTED_TOKEN]').replace(BEARER_PATTERN, 'Bearer [REDACTED]');

const asTrimmedString = (value: unknown, max: number): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
};

const normalizeCategory = (value: unknown): ClientErrorCategory =>
  value === 'provider' ? 'provider' : 'user';

const normalizeContext = (value: unknown): ClientErrorContext => {
  const context: ClientErrorContext = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return context;
  const source = value as Record<string, unknown>;
  for (const key of CLIENT_ERROR_CONTEXT_KEYS) {
    const raw = source[key];
    if (typeof raw === 'string') {
      const trimmed = asTrimmedString(raw, CLIENT_ERROR_LIMITS.contextValue);
      if (trimmed) context[key] = trimmed;
    } else if (typeof raw === 'number' && Number.isFinite(raw)) {
      context[key] = raw;
    } else if (typeof raw === 'boolean') {
      context[key] = raw;
    }
  }
  return context;
};

export type ClientErrorParseResult =
  | { ok: true; value: NormalizedClientError }
  | { ok: false; error: string };

/** Validate and normalise ONE client error. */
export const normalizeClientError = (body: unknown): ClientErrorParseResult => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'A client error must be a JSON object' };
  }

  const input = body as ClientErrorInput;
  const message = asTrimmedString(input.message, CLIENT_ERROR_LIMITS.message);
  if (!message) {
    return { ok: false, error: 'A client error needs a non-empty "message"' };
  }

  const stack = asTrimmedString(input.stack, CLIENT_ERROR_LIMITS.stack);

  return {
    ok: true,
    value: {
      message: redactSecrets(message),
      stack: stack ? redactSecrets(stack) : null,
      path: asTrimmedString(input.path, CLIENT_ERROR_LIMITS.path),
      category: normalizeCategory(input.category),
      source: asTrimmedString(input.source, CLIENT_ERROR_LIMITS.source),
      userAgent: asTrimmedString(input.userAgent, CLIENT_ERROR_LIMITS.userAgent),
      release: asTrimmedString(input.release, CLIENT_ERROR_LIMITS.release),
      context: normalizeContext(input.context),
    },
  };
};

export type ClientErrorBatchParseResult =
  | { ok: true; value: NormalizedClientError[] }
  | { ok: false; error: string };

/**
 * Validate a batch of client errors.
 *
 * Accepts either `{ errors: [...] }` or a single error object, so the browser
 * can report several errors in one request and a one-off report does not have
 * to be wrapped.
 */
export const normalizeClientErrorBatch = (body: unknown): ClientErrorBatchParseResult => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'A client error report must be a JSON object' };
  }

  const rawErrors = (body as { errors?: unknown }).errors;
  if (!Array.isArray(rawErrors)) {
    const single = normalizeClientError(body);
    return single.ok ? { ok: true, value: [single.value] } : single;
  }

  if (rawErrors.length === 0) {
    return { ok: false, error: 'A client error report needs at least one error' };
  }

  const errors: NormalizedClientError[] = [];
  for (const candidate of rawErrors.slice(0, CLIENT_ERROR_LIMITS.batchSize)) {
    const parsed = normalizeClientError(candidate);
    if (parsed.ok) errors.push(parsed.value);
  }

  if (errors.length === 0) {
    return { ok: false, error: 'No valid client error in the report' };
  }

  return { ok: true, value: errors };
};
