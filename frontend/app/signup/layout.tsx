import { createMetadata } from '@/utils/seo';

export const metadata = createMetadata({
  title: 'Create Your Account — BharatClap',
  description: 'Create a BharatClap customer or service partner account.',
  noIndex: true,
});

export default function SignupRootLayout({ children }: { children: React.ReactNode }) {
  return children;
}
