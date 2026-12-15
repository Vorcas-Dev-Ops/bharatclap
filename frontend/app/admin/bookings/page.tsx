"use client";

import dynamic from 'next/dynamic';
import ServiceIconsLoader from '@/components/common/ServiceIconsLoader';

const BookingTable = dynamic(
  () => import('@/components/admin/bookings/BookingTable'),
  {
    loading: () => (
      <div className="flex items-center justify-center min-h-[60vh]">
        <ServiceIconsLoader size={64} />
      </div>
    ),
  }
);

export default function BookingsPage() {
  return <BookingTable />;
}
