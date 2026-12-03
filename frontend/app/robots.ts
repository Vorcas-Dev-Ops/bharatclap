import { MetadataRoute } from 'next';
import { SITE_URL } from '@/utils/site';

export default function robots(): MetadataRoute.Robots {
  return {
    rules: {
      userAgent: '*',
      allow: '/',
      disallow: [
        '/admin',
        '/api/',
        '/user/',
        '/cart',
        '/login',
        '/signup/',
        '/forgot-password',
        '/delete-account',
        '/unauthorized',
        '/maintenance',
        '/provider/onboarding/',
        '/provider/dashboard',
        '/provider/bookings',
        '/provider/earnings',
        '/provider/finance',
        '/provider/calendar',
        '/provider/availability',
        '/provider/documents',
        '/provider/notifications',
        '/provider/pending',
        '/provider/performance',
        '/provider/profile',
        '/provider/refer',
        '/provider/reviews',
        '/provider/services',
        '/provider/settings',
        '/provider/shop',
        '/provider/area',
        '/provider/login',
      ],
    },
    sitemap: `${SITE_URL}/sitemap.xml`,
  };
}
