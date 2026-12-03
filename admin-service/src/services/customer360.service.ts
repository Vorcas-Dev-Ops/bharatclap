import { AuthClient } from '../clients/auth.client';
import { BookingClient } from '../clients/booking.client';
import { CacheService } from '../cache/cache.service';
import { CacheKeys } from '../cache/cacheKeys';
import { CacheTTL } from '../cache/cacheTTL';
import { Customer360DTO } from '../dto/Customer360.dto';
import { maskPhone, maskEmail } from '../utils/pii';

export class Customer360Service {
  /**
   * Aggregates the customer profile from authoritative upstreams only.
   * Phone/email are masked (admin console identifies records by id/code);
   * fields with no upstream source are null with a matching `sources` flag
   * instead of fabricated values.
   */
  static async getCustomer360(customerId: string, authorization?: string): Promise<Customer360DTO | null> {
    const cacheKey = CacheKeys.customer360(customerId);
    const cached = await CacheService.get<Customer360DTO>(cacheKey);
    if (cached) return cached;

    // Throws if auth-service is unreachable — caller must fail closed, not serve mocks
    const user = await AuthClient.getUserInternal(customerId);
    if (!user || user.isDeleted) return null;

    const [bookings, addresses, complaints] = await Promise.all([
      BookingClient.getBookingsByUser(customerId, authorization),
      AuthClient.getCustomerAddresses(customerId),
      BookingClient.getComplaintsByUser(customerId, authorization),
    ]);

    const completedBookings = bookings.filter((b: any) => b.status === 'completed').length;
    const cancelledBookings = bookings.filter((b: any) => b.status === 'cancelled').length;

    const dto: Customer360DTO = {
      _id: customerId,
      user_code: `CUST-${customerId.slice(-6).toUpperCase()}`,
      name: user?.name || null,
      phone: maskPhone(user?.phone),
      email: maskEmail(user?.email),
      status: user?.status || null,
      role: user?.role || 'user',
      createdAt: user?.created_at || user?.createdAt || null,
      avatar: user?.profile_image || user?.avatar || null,
      stats: {
        totalBookings: bookings.length,
        completedBookings,
        cancelledBookings,
        // No per-user payment aggregation endpoint exposed to admin-service
        totalSpent: null,
        walletBalance: typeof user?.wallet_balance === 'number' ? user.wallet_balance : null,
        membershipTier: user?.membership_tier || null,
        avgRatingGiven: null,
      },
      membership: null,
      referral: null,
      addresses,
      bookings,
      payments: [],
      refunds: [],
      complaints,
      sources: {
        user: true,
        bookings: bookings.length > 0 || Boolean(authorization),
        payments: false,
        refunds: false,
        wallet: typeof user?.wallet_balance === 'number',
        membership: false,
        referrals: false,
      },
    };

    await CacheService.set(cacheKey, dto, CacheTTL.CUSTOMER_360);
    return dto;
  }
}
