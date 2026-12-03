import { createMetadata } from '@/utils/seo';

export const metadata = createMetadata({
  title: 'Community Guidelines — BharatClap',
  description: 'Read the BharatClap community code for respectful interactions, authentic reviews, account security and safe customer-provider conduct.',
  path: '/community-guidelines',
});

export default function CommunityGuidelinesLayout({ children }: { children: React.ReactNode }) {
  return children;
}
