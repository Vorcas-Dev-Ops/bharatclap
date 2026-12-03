"use client";

import React, { Suspense } from "react";
import Navbar from "@/components/common/Navbar";
import Footer from "@/components/common/Footer";
import ServicesListing from "@/components/services/ServicesListing";

/**
 * Placeholder for the first paint of the listing. It is built from the same
 * surfaces the real cards use, so nothing flashes in a different language, and it
 * stays still: a spinner says the page is working, which the skeleton already says.
 */
const ListingSkeleton = () => (
  <div className="mx-auto max-w-7xl px-5 py-12 sm:px-8 sm:py-16">
    <div className="h-9 w-32 rounded-[10px] bg-[#F1E9DD]" />
    <div className="mt-10 space-y-3">
      {[...Array(4)].map((_, i) => (
        <div key={i} className="h-[104px] rounded-2xl border border-[var(--home-line)] bg-[var(--home-raised)]" />
      ))}
    </div>
  </div>
);

const ServicesPageClient = () => {
  return (
    <>
      <Navbar />

      <Suspense fallback={<ListingSkeleton />}>
        <ServicesListing />
      </Suspense>

      <Footer />
    </>
  );
};

export default ServicesPageClient;
