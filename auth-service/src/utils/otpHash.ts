import crypto from 'crypto';

/**
 * Single definition of the OTP digest used across auth-service.
 *
 * SECURITY: there is deliberately NO committed fallback pepper. A known
 * constant in source means anyone with a database read can mint HMAC digests
 * for chosen OTPs, so the "hashing" of the challenge buys nothing. The pepper
 * must come from the environment, unique per deployment.
 *
 *   - production : OTP_PEPPER is mandatory. Booting without it throws, so a
 *                  misconfigured deploy fails loudly instead of silently
 *                  running on a public constant.
 *   - non-production: an ephemeral per-process pepper is generated. It is never
 *                  written to disk and never committed. Codes are short-lived
 *                  (5-10 min) and issued/verified in the same process, so this
 *                  keeps local development working without a checked-in secret.
 *
 * The pepper is part of the digest, so every producer and consumer of a code
 * must agree on it. Keeping one module avoids the situation where a code is
 * issued with one pepper and verified in a process where the variable differs,
 * which silently turns every code into a mismatch.
 */
function resolvePepper(): string {
  const fromEnv = (process.env.OTP_PEPPER || '').trim();
  if (fromEnv) return fromEnv;

  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      '[OTP] OTP_PEPPER environment variable is required in production. ' +
      'Refusing to start with an insecure fallback. Generate one per environment ' +
      '(e.g. `node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"`).',
    );
  }

  // Development / test only. Ephemeral, never persisted, never committed.
  console.warn(
    '[OTP] OTP_PEPPER not set — using an ephemeral per-process pepper. ' +
    'Codes will not survive a restart. Set OTP_PEPPER for any shared environment.',
  );
  return crypto.randomBytes(32).toString('hex');
}

const OTP_PEPPER = resolvePepper();

export function hashOtp(otp: string, identifier: string): string {
  return crypto.createHmac('sha256', OTP_PEPPER).update(`${identifier}:${otp}`).digest('hex');
}

/**
 * Constant-time comparison for hex digests. Guards the length check first
 * because `timingSafeEqual` throws on mismatched buffer sizes.
 */
export function safeEqualHex(expected: string, submitted: string): boolean {
  const left = Buffer.from(String(expected || ''), 'utf8');
  const right = Buffer.from(String(submitted || ''), 'utf8');
  if (left.length === 0 || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}
