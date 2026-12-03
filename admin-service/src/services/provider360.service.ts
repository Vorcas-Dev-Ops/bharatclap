import { ProviderClient } from '../clients/provider.client';
import { BookingClient } from '../clients/booking.client';
import { CacheService } from '../cache/cache.service';
import { CacheKeys } from '../cache/cacheKeys';
import { CacheTTL } from '../cache/cacheTTL';
import { Provider360DTO } from '../dto/Provider360.dto';
import { maskPhone, maskEmail } from '../utils/pii';

export class Provider360Service {
  /**
   * Aggregates the provider profile from authoritative upstreams only.
   * Phone/email are masked; fields with no upstream source are null with a
   * matching `sources` flag instead of fabricated values.
   */
  static async getProvider360(providerId: string, authorization?: string): Promise<Provider360DTO | null> {
    const cacheKey = CacheKeys.provider360(providerId);
    const cached = await CacheService.get<Provider360DTO>(cacheKey);
    if (cached) return cached;

    const [provider, wallet] = await Promise.all([
      ProviderClient.getProviderProfile(providerId),
      ProviderClient.getProviderWallet(providerId, authorization),
    ]);
    // Provider not found in authoritative source — no mock fallback
    if (!provider) return null;

    const [bookings, payouts, reviews] = await Promise.all([
      BookingClient.getBookingsByProvider(providerId, authorization),
      ProviderClient.getProviderPayouts(providerId, authorization),
      BookingClient.getReviewsByProvider(providerId),
    ]);

    const dto: Provider360DTO = {
      _id: providerId,
      provider_code: `PROV-${providerId.slice(-6).toUpperCase()}`,
      name: provider?.name || null,
      phone: maskPhone(provider?.phone),
      email: maskEmail(provider?.email),
      status: provider?.status || null,
      kycStatus: provider?.kyc_status || null,
      serviceCategory: provider?.category_name || provider?.service_category || null,
      experienceYears: typeof provider?.experience_years === 'number' ? provider.experience_years : null,
      rating: typeof provider?.rating === 'number' ? provider.rating : null,
      totalJobsCompleted: bookings.filter((b: any) => b.status === 'completed').length,
      location: {
        latitude: provider?.location?.coordinates?.[1] ?? null,
        longitude: provider?.location?.coordinates?.[0] ?? null,
        addressName: provider?.address || provider?.service_area || null,
      },
      wallet: wallet
        ? {
            balance: typeof wallet.balance === 'number' ? wallet.balance : (typeof wallet.historical_balance === 'number' ? wallet.historical_balance : null),
            pendingSettlements: typeof wallet.pending_settlements === 'number' ? wallet.pending_settlements : null,
            codCollectedToday: typeof wallet.cod_collected_today === 'number' ? wallet.cod_collected_today : null,
          }
        : null,
      bookings,
      payouts,
      reviews,
      leadPackages: null,
      performance: null,
      sources: {
        provider: true,
        bookings: Boolean(authorization),
        wallet: Boolean(wallet),
        payouts: Boolean(authorization),
        reviews: true,
        leadPackages: false,
        performance: false,
      },
    };

    await CacheService.set(cacheKey, dto, CacheTTL.PROVIDER_360);
    return dto;
  }
}
