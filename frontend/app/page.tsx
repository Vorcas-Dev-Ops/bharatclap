import { homeFontClass } from "@/lib/homeFonts";
import Navbar from "@/components/common/Navbar";
import Hero from "@/components/landing/Hero";
import ServiceSections from "@/components/landing/ServiceSections";
import BannerSlot from "@/components/common/BannerSlot";
import TrustSection from "@/components/landing/TrustSection";
import HowItWorks from "@/components/landing/HowItWorks";
import PartnerSection from "@/components/landing/PartnerSection";
import FAQ from "@/components/landing/FAQ";
import FinalCTA from "@/components/landing/FinalCTA";
import Footer from "@/components/common/Footer";
import JsonLd from "@/components/seo/JsonLd";
import { HOME_FAQS } from "@/data/siteFaqs";
import {
  createMetadata,
  faqSchema,
  organizationSchema,
  websiteSchema,
} from "@/utils/seo";

export const metadata = createMetadata({
  title: "BharatClap — Book Trusted Home Service Professionals in Bengaluru",
  description:
    "Book verified AC repair, plumbing, electrical, cleaning and beauty professionals in Bengaluru. Choose a service and slot, see the price before booking, and pay securely.",
  path: "/",
  keywords: [
    "home services Bengaluru",
    "AC repair Bengaluru",
    "plumber near me",
    "electrician near me",
    "home cleaning Bengaluru",
    "beauty services at home",
  ],
});

/**
 * The home page is the only surface that uses the warm display face. Loading it
 * here (rather than in the root layout) keeps it out of the product pages, and
 * `.home-world` in globals.css applies it to this page's subtree only. The fonts
 * themselves live in lib/homeFonts so the services index binds the same pair.
 */
export default function Home() {
  return (
    <main className={`home-world min-h-screen ${homeFontClass()}`}>
      <JsonLd data={[organizationSchema, websiteSchema, faqSchema(HOME_FAQS)]} />
      <Navbar />
      <Hero />
      {/* Dynamic Banner Slot: After Hero */}
      <BannerSlot placement="homepage_after_hero" />

      <TrustSection />
      {/* Dynamic Banner Slot: After Services / Trust */}
      <BannerSlot placement="homepage_after_services" />

      <ServiceSections />
      {/* Dynamic Banner Slot: After Categories */}
      <BannerSlot placement="homepage_after_categories" />

      <HowItWorks />
      <PartnerSection />
      <FAQ />

      {/* Dynamic Banner Slot: Bottom before Footer/FinalCTA */}
      <BannerSlot placement="homepage_bottom" />

      <FinalCTA />
      <Footer />
    </main>
  );
}
