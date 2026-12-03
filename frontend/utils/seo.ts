import type { Metadata } from 'next';
import { SITE_URL } from './site';

export const SITE_NAME = 'BharatClap';
export const SITE_DESCRIPTION =
  'Book verified home service professionals in Bengaluru for AC repair, plumbing, electrical work, cleaning, beauty services and more.';
export const DEFAULT_OG_IMAGE = '/images/hero/bharatclap-technician.jpeg';

export const absoluteUrl = (path = ''): string => {
  if (!path) return SITE_URL;
  if (/^https?:\/\//i.test(path)) return path;
  if (path.startsWith('//')) return `https:${path}`;
  return `${SITE_URL}${path.startsWith('/') ? path : `/${path}`}`;
};

interface CreateMetadataInput {
  title: string;
  description: string;
  path?: string;
  keywords?: string[];
  noIndex?: boolean;
  image?: string;
  type?: 'website' | 'article';
}

export const createMetadata = ({
  title,
  description,
  path,
  keywords,
  noIndex = false,
  image = DEFAULT_OG_IMAGE,
  type = 'website',
}: CreateMetadataInput): Metadata => {
  const canonicalPath = path ? (path.startsWith('/') ? path : `/${path}`) : undefined;
  const url = canonicalPath ? absoluteUrl(canonicalPath) : SITE_URL;
  const imageUrl = absoluteUrl(image);

  return {
    metadataBase: new URL(SITE_URL),
    title,
    description,
    applicationName: SITE_NAME,
    alternates: canonicalPath ? { canonical: canonicalPath } : undefined,
    keywords,
    openGraph: {
      title,
      description,
      url,
      siteName: SITE_NAME,
      locale: 'en_IN',
      type,
      images: [{ url: imageUrl, alt: title }],
    },
    twitter: {
      card: 'summary_large_image',
      title,
      description,
      images: [imageUrl],
    },
    robots: noIndex
      ? { index: false, follow: false, nocache: true }
      : { index: true, follow: true },
    referrer: 'strict-origin-when-cross-origin',
    formatDetection: { telephone: false },
  };
};

const ORGANIZATION_ID = `${SITE_URL}/#organization`;
const WEBSITE_ID = `${SITE_URL}/#website`;

export const organizationSchema = {
  '@context': 'https://schema.org',
  '@type': 'Organization',
  '@id': ORGANIZATION_ID,
  name: SITE_NAME,
  url: SITE_URL,
  logo: {
    '@type': 'ImageObject',
    url: absoluteUrl('/icons/icon-512.png'),
    width: 512,
    height: 512,
  },
  description: SITE_DESCRIPTION,
  areaServed: {
    '@type': 'City',
    name: 'Bengaluru',
  },
  knowsAbout: [
    'Home services',
    'AC repair',
    'Plumbing',
    'Electrical services',
    'Home cleaning',
    'Beauty services at home',
  ],
  contactPoint: {
    '@type': 'ContactPoint',
    contactType: 'customer support',
    url: absoluteUrl('/contact'),
  },
};

export const websiteSchema = {
  '@context': 'https://schema.org',
  '@type': 'WebSite',
  '@id': WEBSITE_ID,
  name: SITE_NAME,
  url: SITE_URL,
  description: SITE_DESCRIPTION,
  publisher: { '@id': ORGANIZATION_ID },
  inLanguage: 'en-IN',
};

export const serviceSchema = ({
  name,
  description,
  path,
  image,
}: {
  name: string;
  description: string;
  path: string;
  image?: string;
}) => ({
  '@context': 'https://schema.org',
  '@type': 'Service',
  name,
  description,
  url: absoluteUrl(path),
  provider: { '@id': ORGANIZATION_ID },
  areaServed: {
    '@type': 'City',
    name: 'Bengaluru',
  },
  serviceType: 'HomeService',
  ...(image ? { image: absoluteUrl(image) } : {}),
});

export const faqSchema = (faqs: ReadonlyArray<{ question: string; answer: string }>) => ({
  '@context': 'https://schema.org',
  '@type': 'FAQPage',
  mainEntity: faqs.map((faq) => ({
    '@type': 'Question',
    name: faq.question,
    acceptedAnswer: {
      '@type': 'Answer',
      text: faq.answer,
    },
  })),
});

export const breadcrumbSchema = (items: ReadonlyArray<{ name: string; path: string }>) => ({
  '@context': 'https://schema.org',
  '@type': 'BreadcrumbList',
  itemListElement: items.map((item, index) => ({
    '@type': 'ListItem',
    position: index + 1,
    name: item.name,
    item: absoluteUrl(item.path),
  })),
});
