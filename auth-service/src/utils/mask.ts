/**
 * Display-safety helpers for the OTP audit log.
 *
 * These are the only sanctioned way to surface an auth.otp_challenges value to
 * an admin screen or a log line. They exist so "never expose the raw identifier
 * or a provider payload verbatim" is one tested function instead of a rule
 * everyone has to remember at every call site.
 *
 * None of these can ever reveal the OTP: the digits are not stored at all
 * (only otp_hash), and these functions only see identifier / provider text.
 */

/** Mask a phone or email for display. Phone → ********34, email → a***@domain. */
export function maskIdentifier(identifier: string | null | undefined): string {
  const value = String(identifier || '').trim();
  if (!value) return '';

  if (value.includes('@')) {
    const [local = '', domain = ''] = value.split('@');
    const head = local.slice(0, 1);
    const safeDomain = domain || 'unknown';
    return `${head}***@${safeDomain}`;
  }

  // Treat everything else as a phone/number: keep only the last two digits so an
  // operator can tell two trailing numbers apart without exposing the full MSISDN.
  const digits = value.replace(/\D/g, '');
  if (digits.length <= 2) return '*'.repeat(digits.length) || '';
  return '*'.repeat(digits.length - 2) + digits.slice(-2);
}

/**
 * Sanitize a free-text provider response for storage/display: collapse control
 * characters, redact any run of 6+ digits (a provider error body can echo a
 * full MSISDN or an OTP), and bound the length. Never returns a code.
 */
export function sanitizeProviderText(text: string | null | undefined, maxLen = 200): string {
  const raw = String(text || '');
  if (!raw) return '';
  return raw
    // strip newlines / tabs / other control chars that could forge log columns
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    // redact long digit runs (phone numbers, request tokens, leaked codes)
    .replace(/\d{6,}/g, '[digits]')
    .trim()
    .slice(0, maxLen);
}
