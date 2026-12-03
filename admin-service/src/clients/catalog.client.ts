import axios from 'axios';
import { ENV } from '../config/env';

const baseHeaders = { 'x-internal-service-key': ENV.INTERNAL_SERVICE_KEY };

// catalog-service gates PUT /api/settings behind protect+admin — forward the
// admin bearer token; without it the write would silently never persist.
const authHeaders = (authorization?: string) =>
  authorization ? { ...baseHeaders, Authorization: authorization } : baseHeaders;

export interface CatalogPlatformSettings {
  platform_name: string;
  support_email: string;
  platform_logo: string;
  support_phone: string;
}

export class CatalogClient {
  /** public route */
  static async getPlatformSettings(): Promise<CatalogPlatformSettings | null> {
    try {
      const res = await axios.get(`${ENV.CATALOG_SERVICE_URL}/api/settings`, { headers: baseHeaders, timeout: 5000 });
      const data = res.data || null;
      if (!data || !data.platform_name) return null;
      return data;
    } catch (err) {
      return null;
    }
  }

  /** protect+admin route — needs the admin bearer token */
  static async updatePlatformSettings(updates: Partial<CatalogPlatformSettings>, authorization?: string): Promise<CatalogPlatformSettings | null> {
    if (!authorization) return null;
    try {
      const res = await axios.put(`${ENV.CATALOG_SERVICE_URL}/api/settings`, updates, { headers: authHeaders(authorization), timeout: 6000 });
      return res.data || null;
    } catch (err: any) {
      if (err?.response?.status === 401 || err?.response?.status === 403) throw err;
      return null;
    }
  }

  /**
   * Resolve a set of booking subservice ids into their category (via the
   * internal catalog batch route). Used by the admin BFF to compose category
   * revenue WITHOUT any service reading another's schema (Correction B): the
   * booking-service returns a per-subservice rollup; here we map each subservice
   * to a real catalog category, and the caller files any unmapped id under an
   * explicit 'Unclassified' bucket (never silently dropped — gate 7). Returns
   * null when catalog is unreachable, so the caller can mark the metric
   * unavailable rather than fabricate a mapping.
   */
  static async getCategoriesForSubservices(subserviceIds: string[]): Promise<Record<string, { categoryId: string; categoryName: string }> | null> {
    const ids = Array.from(new Set(subserviceIds.filter(Boolean)));
    if (ids.length === 0) return {};
    try {
      const res = await axios.post(`${ENV.CATALOG_SERVICE_URL}/api/batch`, { subserviceIds: ids, populateRelated: true }, { headers: baseHeaders, timeout: 6000 });
      const data = res.data || {};
      const servicesById: Record<string, any> = {};
      for (const s of data.services || []) servicesById[String(s.id)] = s;
      const categoriesById: Record<string, any> = {};
      for (const c of data.categories || []) categoriesById[String(c.id || c._id)] = c;
      const map: Record<string, { categoryId: string; categoryName: string }> = {};
      for (const sub of data.subservices || []) {
        const svc = servicesById[String(sub.service_id)];
        if (!svc) continue;
        const cat = categoriesById[String(svc.category_id)];
        if (!cat) continue;
        map[String(sub.id)] = { categoryId: String(cat.id || cat._id), categoryName: cat.category_name || cat.name || 'Uncategorized' };
      }
      return map;
    } catch (err) {
      return null;
    }
  }
}
