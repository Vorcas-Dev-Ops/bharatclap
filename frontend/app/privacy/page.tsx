import React from 'react';
import PrivacyPageClient from './PrivacyPageClient';
import { createMetadata } from '@/utils/seo';

export const metadata = createMetadata({
  title: 'Privacy Policy — BharatClap',
  description: 'Read how BharatClap collects, uses, shares and protects personal data, including account deletion and data-principal rights under India\u0027s DPDP Act 2023.',
  path: '/privacy',
});

export default function PrivacyPage() {
  return <PrivacyPageClient />;
}
