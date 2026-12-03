import { CacheService } from '../cache/cache.service';
import { Logger } from '../logger/logger';

interface FlagDefinition {
  key: string;
  name: string;
  category: string;
  defaultEnabled: boolean;
}

/**
 * Catalog of flags the platform actually implements. Defaults are env-driven
 * (single source of truth per deployment); the admin overlay lives only in
 * cache for the TTL window because there is no durable flag store yet —
 * responses surface `persisted: false` so the console cannot present an
 * ephemeral toggle as a live platform change.
 */
const FLAG_DEFINITIONS: FlagDefinition[] = [
  { key: 'referral_system', name: 'Referral System', category: 'marketing', defaultEnabled: true },
  { key: 'memberships', name: 'Membership Subscriptions', category: 'core', defaultEnabled: true },
  { key: 'wallet', name: 'Customer Wallet', category: 'payments', defaultEnabled: true },
  { key: 'cod_payments', name: 'Cash On Delivery (COD)', category: 'payments', defaultEnabled: true },
  { key: 'coupons', name: 'Coupons & Discounts', category: 'marketing', defaultEnabled: true },
  { key: 'fcm_notifications', name: 'Push Notifications (FCM)', category: 'system', defaultEnabled: true },
  { key: 'sms_alerts', name: 'SMS Alerts (DLT)', category: 'system', defaultEnabled: true },
  { key: 'maintenance_mode', name: 'Global Maintenance Mode', category: 'system', defaultEnabled: false },
];

export const KNOWN_FEATURE_FLAG_KEYS = FLAG_DEFINITIONS.map((f) => f.key);

const OVERLAY_KEY = 'admin:feature_flags:overlay';
const OVERLAY_TTL_SEC = 3600;

function envDefault(def: FlagDefinition): boolean {
  const envKey = `FEATURE_FLAG_${def.key.toUpperCase()}`;
  const raw = process.env[envKey];
  if (raw === undefined || raw === '') return def.defaultEnabled;
  return ['1', 'true', 'yes', 'on'].includes(String(raw).toLowerCase());
}

async function getOverlay(): Promise<Record<string, boolean>> {
  return (await CacheService.get<Record<string, boolean>>(OVERLAY_KEY)) || {};
}

export class FeatureFlagsService {
  static async getFeatureFlags() {
    const overlay = await getOverlay();
    const flags = FLAG_DEFINITIONS.map((def) => ({
      id: def.key,
      key: def.key,
      name: def.name,
      category: def.category,
      enabled: overlay[def.key] !== undefined ? overlay[def.key] : envDefault(def),
    }));

    return {
      flags,
      persisted: false,
      note: 'Toggles are cached for 1h and env defaults are per-deployment; there is no durable feature-flag store yet.',
    };
  }

  /** Returns { ok, status, data|error } — unknown keys and non-boolean values rejected */
  static async toggleFeatureFlag(key: string, enabled: unknown): Promise<{ ok: boolean; status: number; data?: any; error?: string }> {
    if (!KNOWN_FEATURE_FLAG_KEYS.includes(key)) {
      return { ok: false, status: 404, error: `Unknown feature flag [${key}]` };
    }
    if (typeof enabled !== 'boolean') {
      return { ok: false, status: 400, error: 'enabled must be a boolean' };
    }

    const overlay = await getOverlay();
    overlay[key] = enabled;
    await CacheService.set(OVERLAY_KEY, overlay, OVERLAY_TTL_SEC);
    Logger.info('FEATURE_FLAG_TOGGLED', { key, enabled, ephemeral: true });

    return { ok: true, status: 200, data: await this.getFeatureFlags() };
  }
}
