import { redirect } from 'next/navigation';
import { createMetadata } from '@/utils/seo';

export const metadata = createMetadata({
  title: 'Service Payment Options — BharatClap',
  description: 'View available BharatClap service payment options.',
  noIndex: true,
});

export default function LoansPage() {
  // Redirect to the main services page with the loans category filter applied
  redirect('/services?category=loans');
}
