import { createMetadata } from '@/utils/seo';

export const metadata = createMetadata({
  title: 'Customer Account — BharatClap',
  description: 'Manage your BharatClap bookings, profile, payments and support requests.',
  noIndex: true,
});

export default function UserRootLayout({ children }: { children: React.ReactNode }) {
  return children;
}
