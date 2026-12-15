import dynamic from 'next/dynamic';
import ServiceIconsLoader from '@/components/common/ServiceIconsLoader';

const AdminSettlementsPage = dynamic(
  () => import('@/components/admin/settlements/AdminSettlementsPage'),
  {
    loading: () => (
      <div className="h-96 w-full flex items-center justify-center">
        <ServiceIconsLoader size={64} />
      </div>
    ),
  }
);

export const metadata = {
  title: 'Settlements & Payouts | BharatClap Admin',
  description: 'Manage provider commission settlements, escrow holds, and bank payouts.',
};

export default function Page() {
  return <AdminSettlementsPage />;
}
