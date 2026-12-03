import React from "react";
import { BeautyWellnessModal } from "@/components/landing/BeautyWellnessModal";
import Navbar from "@/components/common/Navbar";
import Hero from "@/components/landing/Hero";
import Categories from "@/components/landing/Categories";
import PromoBanners from "@/components/landing/PromoBanners";
import TrustSection from "@/components/landing/TrustSection";
import HowItWorks from "@/components/landing/HowItWorks";
import PartnerSection from "@/components/landing/PartnerSection";
import FAQ from "@/components/landing/FAQ";
import FinalCTA from "@/components/landing/FinalCTA";
import Footer from "@/components/common/Footer";
import BeautyCatalogPage from "@/components/beauty/BeautyCatalogPage";
import { createMetadata } from "@/utils/seo";

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug?: string[] }>;
}) {
  const { slug = [] } = await params;
  const isCatalog = slug[0] === "female" || slug[0] === "male";
  const path = isCatalog ? `/beauty/${slug.join("/")}` : "/beauty";
  const audience = slug[0] === "female" ? "Women" : slug[0] === "male" ? "Men" : "Customers";

  return createMetadata({
    title: isCatalog
      ? `${audience} Beauty & Wellness at Home in Bengaluru — BharatClap`
      : "Beauty & Wellness at Home in Bengaluru — BharatClap",
    description: isCatalog
      ? `Browse beauty and wellness packages for ${audience.toLowerCase()} in Bengaluru. Compare salon-style services, choose a slot and book a verified professional.`
      : "Explore beauty and wellness services at home in Bengaluru, including salon, grooming, skincare and other packages in the live BharatClap catalog.",
    path,
    noIndex: slug.length > 0 && !isCatalog,
  });
}

export default async function BeautyPage({
  params,
}: {
  params: Promise<{ slug?: string[] }>;
}) {
  const { slug } = await params;

  // Resolve slug segments
  const gender = slug?.[0] as "female" | "male" | undefined;
  const group = slug?.[1];
  const segment = slug?.[2];

  // If gender is set → render full catalog page
  if (gender === "female" || gender === "male") {
    return (
      <main className="min-h-screen bg-gray-50">
        <Navbar />
        <BeautyCatalogPage
          gender={gender}
          initialGroup={group}
          initialTier={segment}
        />
        <Footer />
      </main>
    );
  }

  return (
    <main className="min-h-screen">
      <Navbar />
      <Hero />
      <Categories />
      <PromoBanners />
      <TrustSection />
      <HowItWorks />
      <PartnerSection />
      <FAQ />
      <FinalCTA />
      <Footer />
      <BeautyWellnessModal isOpen={true} />
    </main>
  );
}
