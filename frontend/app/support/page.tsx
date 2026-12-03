import React from 'react';
import SupportPage from '@/components/user/support/SupportPage';
import { createMetadata } from '@/utils/seo';

export const metadata = createMetadata({
  title: 'BharatClap Support Center — Customer & Partner Help',
  description: 'Get BharatClap support for bookings, payments, refunds, partner onboarding and account issues.',
  path: '/support',
});

export default function Page() {
  return <SupportPage />;
}
