import { redirect } from 'next/navigation';
import { createMetadata } from '@/utils/seo';

export const metadata = createMetadata({
  title: 'Bulk Booking — BharatClap',
  description: 'Browse bulk home service bookings on BharatClap.',
  noIndex: true,
});

export default function BulkBookingPage() {
  // Redirect to the main services page with the bulk-ordering category filter applied
  redirect('/services?category=bulk-ordering');
}
