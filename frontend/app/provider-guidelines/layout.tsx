import { createMetadata } from '@/utils/seo';

export const metadata = createMetadata({
  title: 'Provider Guidelines — BharatClap',
  description: 'Read the BharatClap service partner code of conduct, OTP requirements, service-quality standards, payout rules and safety expectations.',
  path: '/provider-guidelines',
});

export default function ProviderGuidelinesLayout({ children }: { children: React.ReactNode }) {
  return children;
}
