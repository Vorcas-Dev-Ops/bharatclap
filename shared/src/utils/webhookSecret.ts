/**
 * Webhook signing secrets.
 *
 * One place decides whether a configured secret may be used to verify an HMAC
 * signature. All six Razorpay webhooks share the same two rules:
 *
 *  - **A missing secret is a configuration error**, never a reason to skip the
 *    signature check. The handler must answer with a non-2xx so the gateway
 *    keeps retrying instead of silently discarding the event.
 *  - **A `<placeholder>` value is as good as unset.** The literal is committed
 *    in `.env.example` and in the deployment templates, so anybody could sign a
 *    payload with it. A placeholder must fail closed.
 *
 * The API key secret is **not** a webhook secret: `RAZORPAY_KEY_SECRET` is the
 * credential sent to Razorpay over the API surface. Falling back to it means
 * accepting webhooks signed with the wrong key, so it must never be passed to
 * {@link resolveWebhookSecret}.
 *
 * The resolution is intentionally explicit about *which* variable was rejected:
 * a variable that is explicitly set to a placeholder is a misconfiguration and
 * must not silently fall through to the next candidate, while a variable that
 * is simply not set may fall back to the next one.
 */

export type WebhookSecretRejection = 'MISSING' | 'PLACEHOLDER';

export interface WebhookSecretResolution {
  /** True only when a usable secret was found. */
  ok: boolean;
  /** The secret to sign with. Only set when `ok` is true. */
  secret: string | null;
  /** The variable that supplied the secret, or the one that was rejected. */
  source: string | null;
  /** Why the secret was rejected. Null when `ok` is true. */
  rejection: WebhookSecretRejection | null;
  /** Every variable that was consulted, in order. */
  consulted: string[];
}

const PLACEHOLDER_PREFIX = '<';

/** True for a value that is literally a `<...>` placeholder. */
export function isPlaceholderSecret(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.trim().startsWith(PLACEHOLDER_PREFIX);
}

/** True when the value may be used as an HMAC key. */
export function isUsableWebhookSecret(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && !trimmed.startsWith(PLACEHOLDER_PREFIX);
}

/**
 * Resolve the signing secret from an ordered list of environment variables.
 *
 * The first variable that is *set* wins. An unset variable falls through to the
 * next candidate; a variable explicitly set to a `<placeholder>` is rejected
 * immediately, because that is a deployment mistake the operator has to see.
 */
export function resolveWebhookSecret(
  env: Record<string, string | undefined> | undefined,
  names: string[]
): WebhookSecretResolution {
  const consulted: string[] = [];

  for (const name of names) {
    consulted.push(name);
    const raw = env ? env[name] : undefined;

    if (raw === undefined || raw === null || raw.trim() === '') {
      // Not configured here - try the next candidate.
      continue;
    }

    if (isPlaceholderSecret(raw)) {
      return { ok: false, secret: null, source: name, rejection: 'PLACEHOLDER', consulted };
    }

    return { ok: true, secret: raw.trim(), source: name, rejection: null, consulted };
  }

  return { ok: false, secret: null, source: null, rejection: 'MISSING', consulted };
}

/** Human-readable reason for a failed resolution, safe to log. */
export function describeWebhookSecretFailure(
  resolution: WebhookSecretResolution,
  fallbackLabel = 'the Razorpay dashboard'
): string {
  if (resolution.rejection === 'PLACEHOLDER') {
    return `${resolution.source} is still a <placeholder> - set it to the exact secret from ${fallbackLabel}`;
  }
  return `no webhook secret configured (checked: ${resolution.consulted.join(', ')})`;
}
