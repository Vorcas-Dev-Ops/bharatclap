import { cache } from 'react';
import JsonLd from '@/components/seo/JsonLd';
import { catalogImageUrl } from '@/utils/catalogImage';
import {
  breadcrumbSchema,
  createMetadata,
  serviceSchema,
} from '@/utils/seo';

interface CatalogService {
  service_name?: unknown;
  name?: unknown;
  title?: unknown;
  description?: unknown;
  images?: unknown;
  image?: unknown;
}

interface BookingOverviewResponse {
  service?: CatalogService;
}

const SERVER_API_BASE = process.env.API_GATEWAY_INTERNAL_URL
  ? `${process.env.API_GATEWAY_INTERNAL_URL.replace(/\/+$/, '')}/api`
  : '';

const text = (value: unknown): string =>
  typeof value === 'string' ? value.trim() : '';

const getService = cache(async (id: string): Promise<CatalogService | null> => {
  if (!SERVER_API_BASE || !id || id.length > 160) return null;

  try {
    const response = await fetch(
      `${SERVER_API_BASE}/services/booking-overview/${encodeURIComponent(id)}`,
      {
        next: { revalidate: 300 },
        signal: AbortSignal.timeout(5000),
      },
    );
    if (!response.ok) return null;

    const payload = (await response.json()) as BookingOverviewResponse;
    return payload.service && typeof payload.service === 'object' ? payload.service : null;
  } catch {
    return null;
  }
});

const serviceName = (service: CatalogService | null): string =>
  text(service?.service_name) || text(service?.name) || text(service?.title);

const serviceDescription = (service: CatalogService | null, name: string): string =>
  text(service?.description) ||
  `Book ${name || 'a home service'} in Bengaluru with BharatClap. Compare available packages, choose a convenient slot and see the price before confirming.`;

const serviceImage = (service: CatalogService | null): string | undefined => {
  const firstImage = Array.isArray(service?.images) ? service.images[0] : undefined;
  const image = catalogImageUrl(text(firstImage) || text(service?.image));
  return image && (/^https?:\/\//i.test(image) || image.startsWith('/')) ? image : undefined;
};

export async function generateMetadata({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const service = await getService(id);
  const name = serviceName(service);
  const path = `/service/${encodeURIComponent(id)}`;

  return createMetadata({
    title: name ? `${name} in Bengaluru — BharatClap` : 'Home Service Booking — BharatClap',
    description: serviceDescription(service, name),
    path,
    image: serviceImage(service),
    noIndex: !service,
  });
}

export default async function ServiceDetailLayout({
  children,
  params,
}: {
  children: React.ReactNode;
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const service = await getService(id);
  const name = serviceName(service);

  if (!service || !name) return children;

  const path = `/service/${encodeURIComponent(id)}`;
  const schema = [
    serviceSchema({
      name,
      description: serviceDescription(service, name),
      path,
      image: serviceImage(service),
    }),
    breadcrumbSchema([
      { name: 'Home', path: '/' },
      { name: 'Services', path: '/services' },
      { name, path },
    ]),
  ];

  return (
    <>
      <JsonLd data={schema} />
      {children}
    </>
  );
}
