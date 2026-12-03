import { MetadataRoute } from 'next';
import { SITE_URL } from '@/utils/site';

export default function sitemap(): MetadataRoute.Sitemap {
  return [
    { url: SITE_URL, changeFrequency: 'daily', priority: 1.0 },
    { url: `${SITE_URL}/services`, changeFrequency: 'daily', priority: 0.9 },
    { url: `${SITE_URL}/categories`, changeFrequency: 'daily', priority: 0.9 },
    { url: `${SITE_URL}/beauty`, changeFrequency: 'weekly', priority: 0.8 },
    { url: `${SITE_URL}/beauty/female`, changeFrequency: 'weekly', priority: 0.7 },
    { url: `${SITE_URL}/beauty/male`, changeFrequency: 'weekly', priority: 0.7 },
    { url: `${SITE_URL}/join-as-provider`, changeFrequency: 'weekly', priority: 0.8 },
    { url: `${SITE_URL}/provider/register`, changeFrequency: 'weekly', priority: 0.8 },
    { url: `${SITE_URL}/help`, changeFrequency: 'weekly', priority: 0.7 },
    { url: `${SITE_URL}/support`, changeFrequency: 'weekly', priority: 0.7 },
    { url: `${SITE_URL}/contact`, changeFrequency: 'monthly', priority: 0.6 },
    { url: `${SITE_URL}/about`, changeFrequency: 'monthly', priority: 0.5 },
    { url: `${SITE_URL}/privacy`, changeFrequency: 'yearly', priority: 0.3 },
    { url: `${SITE_URL}/terms`, changeFrequency: 'yearly', priority: 0.3 },
    { url: `${SITE_URL}/refund-policy`, changeFrequency: 'yearly', priority: 0.4 },
    { url: `${SITE_URL}/provider-guidelines`, changeFrequency: 'yearly', priority: 0.4 },
    { url: `${SITE_URL}/community-guidelines`, changeFrequency: 'yearly', priority: 0.3 },
    { url: `${SITE_URL}/cookies`, changeFrequency: 'yearly', priority: 0.2 },
    { url: `${SITE_URL}/data-rights`, changeFrequency: 'yearly', priority: 0.3 },
  ];
}
