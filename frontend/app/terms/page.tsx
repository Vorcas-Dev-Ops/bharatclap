import React from 'react';
import TermsPageClient from './TermsPageClient';
import { createMetadata } from '@/utils/seo';

export const metadata = createMetadata({
  title: 'Terms & Conditions — BharatClap',
  description: 'Read the BharatClap platform agreement covering customer bookings, service partners, payments, cancellations, refunds and account responsibilities.',
  path: '/terms',
});

export default function TermsPage() {
  return <TermsPageClient />;
}
