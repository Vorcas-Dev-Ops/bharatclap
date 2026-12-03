/**
 * Shared, framework-neutral shape for the public platform settings.
 *
 * This module has no "use client" directive on purpose: the root layout (a
 * server component) fetches the settings and needs the same normalization the
 * client provider applies, so both sides import from here instead of one
 * reaching into the other.
 */

export interface SocialLinks {
  facebook: string;
  twitter: string;
  instagram: string;
  linkedin: string;
  youtube: string;
}

export interface LegalDocMeta {
  documentId: string;
  version: string;
  effectiveDate: string;
  lastUpdated: string;
  status: 'Draft' | 'Published' | 'Archived';
}

export const DEFAULT_SOCIAL_LINKS: SocialLinks = {
  facebook: 'https://facebook.com/bharatclap',
  twitter: 'https://twitter.com/bharatclap',
  instagram: 'https://instagram.com/bharatclap',
  linkedin: 'https://linkedin.com/company/bharatclap',
  youtube: 'https://youtube.com/c/bharatclap',
};

export const DEFAULT_LEGAL_DOCS: Record<string, LegalDocMeta> = {
  privacy: { documentId: 'DOC-PRIV-2026-V2.4', version: '2.4', effectiveDate: '2026-08-08', lastUpdated: '2026-08-08', status: 'Published' },
  terms: { documentId: 'DOC-TRMS-2026-V2.4', version: '2.4', effectiveDate: '2026-08-08', lastUpdated: '2026-08-08', status: 'Published' },
  refunds: { documentId: 'DOC-RFND-2026-V2.4', version: '2.4', effectiveDate: '2026-08-08', lastUpdated: '2026-08-08', status: 'Published' },
  cookies: { documentId: 'DOC-COOK-2026-V1.2', version: '1.2', effectiveDate: '2026-08-08', lastUpdated: '2026-08-08', status: 'Published' },
  community: { documentId: 'DOC-COMM-2026-V2.0', version: '2.0', effectiveDate: '2026-08-08', lastUpdated: '2026-08-08', status: 'Published' },
  provider: { documentId: 'DOC-PROV-2026-V2.4', version: '2.4', effectiveDate: '2026-08-08', lastUpdated: '2026-08-08', status: 'Published' },
};

/** Every plain (non-time-derived) field of the public settings, fully defaulted. */
export interface NormalizedPlatformSettings {
  companyName: string;
  platformName: string;
  supportEmail: string;
  businessEmail: string;
  platformLogo: string;
  supportPhone: string;
  companyAddress: string;
  workingHours: string;
  gstNumber: string;
  appVersion: string;
  buildNumber: string;
  emergencyContact: string;
  socialLinks: SocialLinks;
  policiesVersion: string;
  lastUpdated: string;
  legalDocuments: Record<string, LegalDocMeta>;
  supportStatusMode: 'auto' | 'manual';
  manualSupportStatus: 'Open' | 'Busy' | 'Closed' | 'Holiday';
}

/**
 * Accepts either the raw API body or its `.data` wrapper, tolerates camelCase
 * and snake_case keys, and fills every field with its default. Passing nothing
 * (or a failed fetch) yields the safe defaults, so callers never branch on null.
 */
export function normalizePlatformSettings(payload: unknown): NormalizedPlatformSettings {
  const root = (payload ?? {}) as Record<string, any>;
  const data = (root.data ?? root) as Record<string, any>;

  return {
    companyName: data.companyName || data.company_name || 'BharatClap Technologies Private Limited',
    platformName: data.platformName || data.platform_name || 'BharatClap',
    supportEmail: data.supportEmail || data.support_email || 'support@bharatclap.in',
    businessEmail: data.businessEmail || data.business_email || 'business@bharatclap.in',
    platformLogo: data.platformLogo || data.platform_logo || '',
    supportPhone: data.supportPhone || data.support_phone || '+91 99450 49922',
    companyAddress: data.companyAddress || data.company_address || '',
    workingHours: data.workingHours || data.working_hours || 'Monday – Sunday | 8:00 AM – 10:00 PM IST',
    // No invented fallbacks for legally meaningful or safety-critical fields:
    // a placeholder GSTIN on the footer and a dummy emergency number would be
    // dialled or relied on as if they were real. Empty means "admin has not
    // configured it yet", and every renderer guards on it.
    gstNumber: data.gstNumber || data.gst_number || '',
    appVersion: data.appVersion || data.app_version || '1.0.0',
    buildNumber: data.buildNumber || data.build_number || '',
    emergencyContact: data.emergencyContact || data.emergency_contact || '',
    socialLinks: { ...DEFAULT_SOCIAL_LINKS, ...(data.socialLinks ?? {}) },
    policiesVersion: data.policiesVersion || 'v2.4',
    lastUpdated: data.lastUpdated || 'August 8, 2026',
    legalDocuments: data.legalDocuments || DEFAULT_LEGAL_DOCS,
    supportStatusMode: data.supportStatusMode === 'manual' ? 'manual' : 'auto',
    manualSupportStatus: (data.manualSupportStatus || 'Open') as NormalizedPlatformSettings['manualSupportStatus'],
  };
}
