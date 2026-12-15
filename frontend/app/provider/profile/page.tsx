"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import ServiceIconsLoader from '@/components/common/ServiceIconsLoader';

export default function ProfilePage() {
  const router = useRouter();

  useEffect(() => {
    router.replace("/provider/dashboard?edit=profile");
  }, [router]);

  return (
    <div className="min-h-screen flex items-center justify-center bg-slate-50">
      <ServiceIconsLoader size={56} />
    </div>
  );
}
