import React from 'react';
import Navbar from '@/components/common/Navbar';
import AboutHero from '@/components/about_us/AboutHero';
import AboutSection from '@/components/about_us/AboutSection';
import Mission from '@/components/about_us/Mission';
import Features from '@/components/about_us/Features';
import CTA from '@/components/about_us/CTA';
import Footer from '@/components/common/Footer';
import { createMetadata } from '@/utils/seo';

export const metadata = createMetadata({
  title: 'About BharatClap — Verified Home Service Professionals',
  description: 'Learn about BharatClap, our mission, our values, and how we connect customers with verified home service professionals in Bengaluru.',
  path: '/about',
});

export default function AboutPage() {
  return (
    <main className="min-h-screen bg-white">
      <Navbar />
      <AboutHero />
      <AboutSection />
      <Mission />
      <Features />
      <CTA />
      <Footer />
    </main>
  );
}
