import React from 'react';
import AdminLayout from '@/components/admin/layout/AdminLayout';
import { createMetadata } from '@/utils/seo';

export const metadata = createMetadata({
  title: 'Admin Portal — BharatClap',
  description: 'BharatClap administration portal.',
  noIndex: true,
});

export default function AdminRootLayout({ children }: { children: React.ReactNode }) {
  return (
    <AdminLayout>
      {children}
    </AdminLayout>
  );
}
