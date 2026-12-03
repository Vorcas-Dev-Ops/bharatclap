/**
 * PII redaction helpers for admin-facing aggregation.
 * Convention (aligned with booking-service masking module): admin consoles
 * identify records by id/code; plaintext phone numbers are never emitted.
 */

export function maskPhone(phone: string | null | undefined): string | null {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, '');
  if (digits.length < 4) return '••••';
  // Keep country-code hint + last 2 digits only: +91••••••••70
  const last2 = digits.slice(-2);
  const cc = digits.length > 10 ? digits.slice(0, digits.length - 10) : '';
  const stars = '•'.repeat(Math.max(4, digits.length - (cc ? cc.length + 2 : 2)));
  return cc ? `+${cc}${stars}${last2}` : `${stars}${last2}`;
}

export function maskEmail(email: string | null | undefined): string | null {
  if (!email) return null;
  const [local, domain] = String(email).split('@');
  if (!domain) return '••••';
  const visible = local.slice(0, 2);
  return `${visible}${'•'.repeat(Math.max(3, local.length - 2))}@${domain}`;
}

/** Strip obviously secret-bearing keys before caching/logging upstream payloads */
export function redactSecrets(obj: any): any {
  if (!obj || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(redactSecrets);
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (/password|secret|token|api_?key|otp|hash|authorization|bearer|auth_/i.test(k)) continue;
    out[k] = redactSecrets(v);
  }
  return out;
}
