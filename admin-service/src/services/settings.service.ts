import { CatalogClient } from '../clients/catalog.client';
import { CacheService } from '../cache/cache.service';
import { Logger } from '../logger/logger';

/**
 * Platform settings are backed by the durable catalog.platform_settings store
 * (via catalog-service) for the fields that store actually supports:
 * platform_name, support_email, platform_logo, support_phone.
 *
 * Updates are strictly allow-listed — arbitrary client keys can no longer be
 * mass-assigned into the settings blob. Static branding/company values come
 * from environment configuration with packaged defaults, and the response
 * surfaces `editableFields` + `sources` so the console shows what is real.
 */

export const EDITABLE_SETTINGS_FIELDS = ['platformName', 'supportEmail', 'platformLogo', 'supportPhone'] as const;
type EditableField = (typeof EDITABLE_SETTINGS_FIELDS)[number];

const CACHE_KEY = 'admin:cache:settings:catalog';
const CACHE_TTL_SEC = 300;

const env = (key: string, fallback: string) => (process.env[key] || fallback);

function staticBrandingSettings() {
  return {
    companyName: env('COMPANY_NAME', 'BharatClap Technologies Private Limited'),
    companyAddress: env('COMPANY_ADDRESS', 'BharatClap Tech Park, 4th Floor, 100ft Road, Indiranagar, Bengaluru, KA 560038'),
    businessEmail: env('BUSINESS_EMAIL', 'business@bharatclap.in'),
    workingHours: env('WORKING_HOURS', 'Monday – Sunday | 8:00 AM – 10:00 PM IST'),
    gstNumber: env('COMPANY_GST_NUMBER', ''),
    appVersion: env('APP_VERSION', '1.0.0'),
    buildNumber: env('BUILD_NUMBER', ''),
    emergencyContact: env('EMERGENCY_CONTACT', ''),
    currency: 'INR',
    socialLinks: {
      facebook: env('SOCIAL_FACEBOOK', 'https://facebook.com/bharatclap'),
      twitter: env('SOCIAL_TWITTER', 'https://twitter.com/bharatclap'),
      instagram: env('SOCIAL_INSTAGRAM', 'https://instagram.com/bharatclap'),
      linkedin: env('SOCIAL_LINKEDIN', 'https://linkedin.com/company/bharatclap'),
      youtube: env('SOCIAL_YOUTUBE', 'https://youtube.com/c/bharatclap'),
    },
  };
}

function validateEditable(partial: Record<string, any>): string[] {
  const errors: string[] = [];
  if (partial.platformName != null && (typeof partial.platformName !== 'string' || !partial.platformName.trim() || partial.platformName.length > 100)) {
    errors.push('platformName must be a non-empty string (max 100 chars)');
  }
  if (partial.supportEmail != null && (typeof partial.supportEmail !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(partial.supportEmail) || partial.supportEmail.length > 254)) {
    errors.push('supportEmail must be a valid email address');
  }
  if (partial.supportPhone != null && (typeof partial.supportPhone !== 'string' || !/^\+?[0-9 \-()]{7,20}$/.test(partial.supportPhone))) {
    errors.push('supportPhone must be a valid phone number');
  }
  if (partial.platformLogo != null && (typeof partial.platformLogo !== 'string' || partial.platformLogo.length > 2048)) {
    errors.push('platformLogo must be a URL string (max 2048 chars)');
  }
  return errors;
}

export class SettingsService {
  /** Live durable settings from catalog-service, cached, with packaged fallback */
  static async getPlatformSettings(): Promise<any> {
    const cached: any = await CacheService.get(CACHE_KEY);
    if (cached) return { ...cached, ...staticBrandingSettings(), sources: { live: true } };

    const live = await CatalogClient.getPlatformSettings();
    if (!live) {
      Logger.warn('SETTINGS_UPSTREAM_UNAVAILABLE', { message: 'catalog-service /api/settings unreachable; serving packaged defaults' });
      return {
        platformName: 'BharatClap',
        supportEmail: 'support@bharatclap.in',
        supportPhone: '',
        platformLogo: '',
        ...staticBrandingSettings(),
        sources: { live: false },
      };
    }

    const resolved = {
      platformName: live.platform_name,
      supportEmail: live.support_email,
      supportPhone: live.support_phone,
      platformLogo: live.platform_logo,
    };
    await CacheService.set(CACHE_KEY, resolved, CACHE_TTL_SEC);
    return { ...resolved, ...staticBrandingSettings(), sources: { live: true } };
  }

  static async getPublicSettings(): Promise<any> {
    const settings: any = await this.getPlatformSettings();
    return {
      companyName: settings.companyName,
      platformName: settings.platformName,
      supportEmail: settings.supportEmail,
      businessEmail: settings.businessEmail,
      supportPhone: settings.supportPhone,
      platformLogo: settings.platformLogo,
      companyAddress: settings.companyAddress,
      workingHours: settings.workingHours,
      gstNumber: settings.gstNumber,
      appVersion: settings.appVersion,
      buildNumber: settings.buildNumber,
      emergencyContact: settings.emergencyContact,
      socialLinks: settings.socialLinks,
    };
  }

  /**
   * Allow-listed durable update. Returns:
   * - { ok, data } on success
   * - { ok:false, rejected[], validationErrors } instead of mass-assigning
   * - { ok:false, unavailable } when the durable store could not be reached
   */
  static async updatePlatformSettings(body: any, authorization?: string): Promise<{ ok: boolean; status: number; data?: any; rejected?: string[]; validationErrors?: string[]; unavailable?: boolean }> {
    const payload = body && typeof body === 'object' && !Array.isArray(body) ? body : {};

    const keys = Object.keys(payload);
    const rejected = keys.filter((k) => !(EDITABLE_SETTINGS_FIELDS as readonly string[]).includes(k));
    const editable: Record<string, any> = {};
    for (const k of keys) {
      if ((EDITABLE_SETTINGS_FIELDS as readonly string[]).includes(k)) editable[k] = payload[k];
    }

    if (Object.keys(editable).length === 0) {
      return { ok: false, status: 400, rejected, validationErrors: ['No editable settings fields supplied'] };
    }

    const validationErrors = validateEditable(editable);
    if (validationErrors.length > 0) {
      return { ok: false, status: 400, rejected, validationErrors };
    }

    const current = await CatalogClient.getPlatformSettings();
    const merged: Record<string, string> = {
      platform_name: current?.platform_name || 'BHARATCLAP',
      support_email: current?.support_email || 'support@bharatclap.in',
      platform_logo: current?.platform_logo || '',
      support_phone: current?.support_phone || '',
    };
    if (editable.platformName != null) merged.platform_name = String(editable.platformName).trim();
    if (editable.supportEmail != null) merged.support_email = String(editable.supportEmail).trim();
    if (editable.platformLogo != null) merged.platform_logo = String(editable.platformLogo).trim();
    if (editable.supportPhone != null) merged.support_phone = String(editable.supportPhone).trim();

    let saved = null;
    try {
      saved = await CatalogClient.updatePlatformSettings(merged as any, authorization);
    } catch (err: any) {
      const upstream = err?.response?.status;
      if (upstream === 401 || upstream === 403) {
        return { ok: false, status: 502, rejected, validationErrors: ['Durable settings store rejected admin credentials'] };
      }
      saved = null;
    }

    if (!saved) {
      return { ok: false, status: 503, rejected, validationErrors: ['Settings were not persisted — catalog-service unavailable'] };
    }

    const resolved = {
      platformName: saved.platform_name,
      supportEmail: saved.support_email,
      supportPhone: saved.support_phone,
      platformLogo: saved.platform_logo,
    };
    await CacheService.set(CACHE_KEY, resolved, CACHE_TTL_SEC);

    return {
      ok: true,
      status: 200,
      data: {
        ...resolved,
        ...staticBrandingSettings(),
        persisted: true,
        rejectedFields: rejected,
        sources: { live: true },
      },
    };
  }
}
