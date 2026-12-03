import { createMetadata } from '@/utils/seo';

export const metadata = createMetadata({
  title: 'Refund & Cancellation Policy — BharatClap',
  description: 'Understand BharatClap cancellation windows, cancellation fees, refund methods, refund timelines and the handling of failed or duplicate payments.',
  path: '/refund-policy',
});

export default function RefundPolicyLayout({ children }: { children: React.ReactNode }) {
  return children;
}
