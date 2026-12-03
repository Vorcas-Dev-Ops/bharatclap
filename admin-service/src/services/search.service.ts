import { AuthClient } from '../clients/auth.client';
import { ProviderClient } from '../clients/provider.client';
import { maskPhone, maskEmail } from '../utils/pii';

/**
 * Global admin search over real sources (auth users, providers).
 * Bookings/transactions have no internal search endpoint upstream, so they
 * are reported as unavailable instead of returning fabricated rows.
 * Results carry masked contact data — identification is by id/name.
 */
export class SearchService {
  static async globalSearch(query: string) {
    const q = (query || '').trim().slice(0, 100);

    const [customers, providers] = await Promise.all([
      q ? AuthClient.searchUsers(q).catch(() => []) : Promise.resolve([]),
      q ? ProviderClient.searchProviders(q).catch(() => []) : Promise.resolve([]),
    ]);

    return {
      query: q,
      timestamp: new Date().toISOString(),
      results: {
        customers: (Array.isArray(customers) ? customers : []).slice(0, 25).map((u: any) => ({
          id: u.id || u._id,
          name: u.name,
          phone: maskPhone(u.phone),
          email: maskEmail(u.email),
          role: u.role,
        })),
        providers: (Array.isArray(providers) ? providers : []).slice(0, 25).map((p: any) => ({
          id: p.id || p._id,
          name: p.business_name || p.name || p.provider_code,
          provider_code: p.provider_code,
          phone: maskPhone(p.phone),
          status: p.status,
        })),
        bookings: [],
        transactions: [],
      },
      sources: {
        customers: true,
        providers: true,
        bookings: false,
        transactions: false,
      },
    };
  }
}
