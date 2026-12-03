import React from 'react';
import Navbar from '@/components/common/Navbar';
import ContactHero from '@/components/contact/ContactHero';
import ContactSection from '@/components/contact/ContactSection';
import Footer from '@/components/common/Footer';
import { createMetadata } from '@/utils/seo';

export const metadata = createMetadata({
  title: 'Contact BharatClap — Customer & Partner Support',
  description: 'Contact BharatClap for help with bookings, payments, refunds, partner onboarding or other customer and business support requests.',
  path: '/contact',
});

export default function ContactPage() {
  return (
    <main className="min-h-screen bg-slate-50 font-sans">
      <Navbar />
      <ContactHero />
      <ContactSection />
      <Footer />
    </main>
  );
}
