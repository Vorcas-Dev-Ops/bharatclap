import { createMetadata } from '@/utils/seo';

export const metadata = createMetadata({
  title: 'Cookie Policy — BharatClap',
  description: 'Learn how BharatClap uses essential, session, analytics and preference cookies, and how to manage cookie consent.',
  path: '/cookies',
});

export default function CookiePolicyLayout({ children }: { children: React.ReactNode }) {
  return children;
}
