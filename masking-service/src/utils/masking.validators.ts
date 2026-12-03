import { z } from 'zod';

/** Mask phone numbers for logs, API responses, and push payloads (e.g. +91•••••••••• — no subscriber digits revealed) */
export function maskPhone(phone: string | null | undefined): string {
  if (!phone) return '••••••';
  const clean = phone.trim();
  if (clean.length <= 6) return '••••••';
  const digits = clean.replace(/\D/g, '');
  // Keep only the country-code prefix visible, hide every subscriber digit
  const ccLen = digits.length === 12 && digits.startsWith('91') ? 2 : digits.startsWith('91') && digits.length > 10 ? 2 : 0;
  const maskedSubscriber = '•'.repeat(Math.max(1, digits.length - ccLen));
  return `+${digits.slice(0, ccLen) || ''}${maskedSubscriber}`;
}

/** Canonical normalization to E.164 (Indian numbers as +91XXXXXXXXXX); enforces the ITU-T 15-digit maximum */
export function normalizeE164(raw: string | null | undefined): string {
  if (!raw) return '';
  const digits = raw.replace(/\D/g, '');
  // 10 digits Indian mobile
  if (digits.length === 10 && /^[6-9]/.test(digits)) {
    return `+91${digits}`;
  }
  // 11 digits starting with 0 (STD dialed mobile: 09876543210)
  if (digits.length === 11 && digits.startsWith('0') && /^[6-9]/.test(digits.slice(1))) {
    return `+91${digits.slice(1)}`;
  }
  // 12 digits starting with 91 (e.g. 919876543210)
  if (digits.length === 12 && digits.startsWith('91') && /^[6-9]/.test(digits.slice(2))) {
    return `+${digits}`;
  }
  // Already in international format — cap at the ITU-T E.164 maximum of 15 digits
  if (raw.trim().startsWith('+') && digits.length >= 10 && digits.length <= 15) {
    return `+${digits}`;
  }
  return '';
}

export const blockSessionSchema = z.object({
  body: z.object({
    // Strict boolean with coercion for "true"/"false" strings; anything else 400s
    blocked: z.preprocess(
      (v) => (v === 'true' ? true : v === 'false' ? false : v),
      z.boolean().default(true)
    ),
  }),
});

export const addVirtualNumberSchema = z.object({
  body: z.object({
    number: z
      .string()
      .trim()
      .regex(/^\+\d{10,15}$/, 'Number must be E.164 (+ followed by 10-15 digits)'),
    telephony_vendor: z.enum(['exotel']).default('exotel'),
    vendor_ref: z.string().trim().max(120).optional().nullable(),
  }),
});

export const virtualNumberStatusSchema = z.object({
  body: z.object({
    status: z.enum(['active', 'retired', 'quarantined']),
  }),
});

export const openSessionSchema = z.object({
  body: z.object({
    booking_id: z.string().trim().min(1).max(64),
  }),
});
