import { createMetadata } from '@/utils/seo';

export const metadata = createMetadata({
  title: 'Delete Account — BharatClap',
  description: 'Request deletion of your BharatClap account after identity and obligation checks.',
  noIndex: true,
});

export default function DeleteAccountLayout({ children }: { children: React.ReactNode }) {
  return children;
}
