"use client";

import React, { Suspense } from 'react';
import NotificationsManager from '@/components/admin/notifications/NotificationsManager';
import ServiceIconsLoader from '@/components/common/ServiceIconsLoader';

export default function NotificationBroadcastPage() {
  return (
    <Suspense
      fallback={
        <div className="bg-white rounded-2xl p-12 border border-slate-200 text-center">
          <ServiceIconsLoader size={56} className="mx-auto mb-3" />
          <p className="text-sm font-medium text-slate-500">Loading Notification Center...</p>
        </div>
      }
    >
      <NotificationsManager />
    </Suspense>
  );
}
