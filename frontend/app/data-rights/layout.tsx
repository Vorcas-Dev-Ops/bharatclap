import { createMetadata } from '@/utils/seo';

export const metadata = createMetadata({
  title: 'Data Principal Rights — BharatClap',
  description: 'Submit a BharatClap data-principal request for access, correction, deletion, grievance redressal or nomination under India\u0027s DPDP Act 2023.',
  path: '/data-rights',
});

export default function DataRightsLayout({ children }: { children: React.ReactNode }) {
  return children;
}
