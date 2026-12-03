import React from "react";
import { homeFontClass } from "@/lib/homeFonts";
import ServicesPageClient from "./ServicesPageClient";
import { createMetadata } from "@/utils/seo";

export const metadata = createMetadata({
  title: 'Home Services in Bengaluru — BharatClap',
  description: 'Explore AC repair, plumbing, electrical, cleaning, beauty and other home services in Bengaluru. Compare packages and book verified professionals.',
  path: '/services',
  keywords: [
    'home services Bengaluru',
    'AC repair',
    'plumbing services',
    'electrician services',
    'home cleaning',
    'beauty services at home',
  ],
});

/**
 * The services index belongs to the same world as the marketing home page: the
 * Navbar and Footer that frame it are already built on the --home-* tokens, so the
 * page opts into `.home-world` rather than restating a palette of its own.
 */
export default function ServicesPage() {
  return (
    <main className={`home-world min-h-screen ${homeFontClass()}`}>
      <ServicesPageClient />
    </main>
  );
}
