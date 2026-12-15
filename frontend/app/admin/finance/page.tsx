import dynamic from 'next/dynamic';
import ServiceIconsLoader from '@/components/common/ServiceIconsLoader';

const AdminFinanceDashboard = dynamic(
  () => import('@/components/admin/finance/AdminFinanceDashboard'),
  {
    loading: () => (
      <div className="h-96 w-full flex items-center justify-center">
        <ServiceIconsLoader size={64} />
      </div>
    ),
  }
);

export const metadata = {
  title: 'Finance Dashboard | BharatClap Admin',
  description: 'Platform revenue, settlement pipeline, COD management, and financial health overview.',
};

export default function Page() {
  return <AdminFinanceDashboard />;
}
