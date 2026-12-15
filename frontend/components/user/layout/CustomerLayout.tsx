"use client";

import React, { useState, useEffect } from 'react';
import { usePathname } from 'next/navigation';
import { motion, AnimatePresence } from 'framer-motion';
import CustomerSidebar from './CustomerSidebar';
import CustomerHeader from './CustomerHeader';
import { useAuth } from '@/context/AuthContext';
import ServiceIconsLoader from '@/components/common/ServiceIconsLoader';
import { isAdminSessionRole } from '@/config/adminRoles';

export default function CustomerLayout({ children }: { children: React.ReactNode }) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const { user, isLoading, isReconnecting, isAuthenticated } = useAuth();
  const pathname = usePathname();

  useEffect(() => {
    if (!isLoading && !isReconnecting) {
      if (!isAuthenticated) {
        window.location.replace('/login');
        return;
      }

      const role = user?.role?.toLowerCase();
      if (isAdminSessionRole(role)) {
        window.location.replace('/admin/dashboard');
      } else if (role === 'provider') {
        window.location.replace('/provider/dashboard');
      }
    }
  }, [isLoading, isReconnecting, isAuthenticated, user]);

  if (isLoading || !isAuthenticated || user?.role !== 'customer') {
    return (
      <div className="h-screen w-full flex items-center justify-center bg-[#FCF8FF]">
        <ServiceIconsLoader size={72} />
      </div>
    );
  }

  return (
    <div className="h-screen bg-[#FCF8FF] flex font-sans overflow-hidden">
      <CustomerSidebar isOpen={sidebarOpen} onClose={() => setSidebarOpen(false)} />

      <AnimatePresence>
        {sidebarOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-40 bg-[#0F172A]/80 backdrop-blur-sm lg:hidden"
            onClick={() => setSidebarOpen(false)}
          />
        )}
      </AnimatePresence>

      <div className="flex-1 flex flex-col min-w-0 h-full relative">
        <CustomerHeader onMenuClick={() => setSidebarOpen(true)} />

        <main className="flex-1 overflow-y-auto custom-scrollbar scroll-smooth">
          <AnimatePresence mode="wait">
            <motion.div
              key={pathname}
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -12 }}
              transition={{ duration: 0.3, ease: 'easeOut' }}
              className="w-full"
            >
              {children}
            </motion.div>
          </AnimatePresence>
        </main>
      </div>
    </div>
  );
}
