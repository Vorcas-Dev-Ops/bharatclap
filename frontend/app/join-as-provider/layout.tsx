import { createMetadata } from '@/utils/seo';

export const metadata = createMetadata({
  title: 'Join as a Service Partner — BharatClap',
  description: 'Grow your home service business with BharatClap. Register as a verified professional, choose your services and receive local booking opportunities in Bengaluru.',
  path: '/join-as-provider',
  keywords: [
    'BharatClap partner',
    'service partner registration',
    'home service jobs Bengaluru',
    'technician jobs',
  ],
});

export default function JoinAsProviderLayout({ children }: { children: React.ReactNode }) {
  return children;
}
