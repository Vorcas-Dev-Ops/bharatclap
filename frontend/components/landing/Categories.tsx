"use client";

import React, { useState, useEffect, useMemo, useCallback } from "react";
import { ArrowRight } from "lucide-react";
import { motion } from "framer-motion";
import Link from "next/link";
import { useRouter } from "next/navigation";
import CategoryModal from "./CategoryModal";
import { BeautyWellnessModal } from "./BeautyWellnessModal";
import { API_URL } from "@/config/api";
import { useHomeData } from "@/hooks/useHomeData";
import CategoryArt from "./CategoryArt";

interface Category {
  id: string;
  name: string;
  image: string;
  label: string;
  redirectPath?: string;
  groups?: {
    title: string;
    services: {
      id: string;
      name: string;
      image: string;
    }[];
  }[];
}

/** Shape returned by the BFF home payload, before it is normalised. */
interface BffCategory {
  _id?: string;
  id?: string;
  category_name?: string;
  name?: string;
  icon?: string;
  image?: string;
  description?: string;
}

/** Shape of one service row in the catalog response. */
interface BffService {
  _id?: string;
  id?: string;
  service_name?: string;
  name?: string;
  image?: string;
  images?: string[];
  imageUrl?: string;
  category_icon?: string;
}

interface CategoryCardProps {
  cat: Category;
  isActive: boolean;
  onClick: () => void;
}

/**
 * One service in the index. Each entry is a centred tile under its own rule:
 * the artwork is centred on its silhouette and the caption centred beneath it,
 * so the caption keeps the same margin either side however long it runs.
 */
const CategoryCard = ({ cat, isActive, onClick }: CategoryCardProps) => {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-haspopup="dialog"
      className="group flex w-full flex-col items-center border-t border-[var(--home-line)] pb-6 pt-6 text-center focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--home-accent)]"
    >
      <CategoryArt icon={cat.image} />

      <span
        className={`mt-5 max-w-[85%] text-balance text-[14px] font-medium leading-snug transition-colors ${
          isActive
            ? "text-[var(--home-accent)]"
            : "text-[var(--home-ink)] group-hover:text-[var(--home-accent)]"
        }`}
      >
        {cat.name}
      </span>
    </button>
  );
};

const SectionHeading = () => (
  <div className="flex flex-col gap-6 md:flex-row md:items-end md:justify-between">
    <div>
      {/* The hero above already names the city; this kicker only labels the section. */}
      <p className="home-kicker">Our services</p>
      <h2 className="home-display home-title mt-3">
        Home services at your doorstep
      </h2>
      <p className="mt-4 max-w-[46ch] text-[15px] leading-relaxed text-[var(--home-ink-2)]">
        Verified professionals for repairs, cleaning and installation — booked in a few
        taps, priced before you confirm.
      </p>
    </div>

    <Link
      href="/services"
      className="home-link group inline-flex shrink-0 items-center gap-1.5 text-[13.5px] font-medium"
    >
      Explore all services
      <ArrowRight
        size={14}
        className="transition-transform group-hover:translate-x-0.5"
        aria-hidden
      />
    </Link>
  </div>
);

const GridSkeleton = () => (
  <div
    role="status"
    aria-label="Loading services"
    className="mt-12 grid grid-cols-2 gap-x-6 sm:mt-16 sm:grid-cols-4 sm:gap-x-8"
  >
    {[...Array(8)].map((_, i) => (
      <div key={i} className="border-t border-[var(--home-line)] pb-6 pt-6">
        <div className="mx-auto h-[92px] w-[104px] animate-pulse rounded-lg bg-[#F1E9DD] sm:h-[116px] sm:w-[132px]" />
        <div className="mx-auto mt-5 h-3.5 w-24 animate-pulse rounded bg-[#F1E9DD]" />
      </div>
    ))}
  </div>
);

const Categories = () => {
  const router = useRouter();
  const [selectedCategory, setSelectedCategory] = useState<Category | null>(null);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isBeautyModalOpen, setIsBeautyModalOpen] = useState(false);

  // Load fresh categories from BFF (/api/customer/home)
  const { categories: bffCategories, loading: homeLoading } = useHomeData();

  const categories: Category[] = useMemo(() => {
    if (!Array.isArray(bffCategories)) return [];
    return (bffCategories as BffCategory[]).map((cat) => ({
      id: cat._id?.toString() || cat.id?.toString() || "",
      name: cat.category_name || cat.name || "",
      image: cat.icon || cat.image || "",
      label: cat.description || "SERVICE",
    }));
  }, [bffCategories]);

  const handleCategoryClick = useCallback(
    async (category: Category) => {
      if (category.name === "Beauty & Wellness") {
        setIsBeautyModalOpen(true);
        return;
      }

      if (category.redirectPath) {
        router.push(category.redirectPath);
        return;
      }

      // Fetch services for this category to populate groups
      try {
        const response = await fetch(`${API_URL}/services?category_id=${category.id}`);
        const servicesData = await response.json();

        const rawList = Array.isArray(servicesData) ? servicesData : servicesData?.data || [];
        const categoryWithServices: Category = {
          ...category,
          groups: [
            {
              title: "",
              services: (rawList as BffService[]).map((s) => ({
                id: s._id || s.id || "",
                name: s.service_name || s.name || "",
                image:
                  s.image ||
                  (Array.isArray(s.images) && s.images[0]) ||
                  s.imageUrl ||
                  s.category_icon ||
                  category.image ||
                  "",
              })),
            },
          ],
        };

        setSelectedCategory(categoryWithServices);
        setIsModalOpen(true);
      } catch (error) {
        console.error("Error fetching services for category:", error);
        // Fallback: show empty modal or handle error
        setSelectedCategory(category);
        setIsModalOpen(true);
      }
    },
    [router]
  );

  useEffect(() => {
    // Listen for custom event from PromoBanners
    const handleOpenCategoryModal = (event: CustomEvent) => {
      const categorySlugOrUrl = event.detail.url; // e.g., "/services/bulk-booking"

      let targetCat = null;
      if (categorySlugOrUrl.includes("bulk-booking") || categorySlugOrUrl.includes("bulk-ordering")) {
        targetCat = categories.find((c) => c.name.toLowerCase().includes("bulk"));
      } else if (categorySlugOrUrl.includes("loan") || categorySlugOrUrl.includes("emi")) {
        targetCat = categories.find(
          (c) => c.name.toLowerCase().includes("loan") || c.name.toLowerCase().includes("emi")
        );
      }

      if (targetCat) {
        handleCategoryClick(targetCat);
      }
    };

    window.addEventListener("openCategoryModal", handleOpenCategoryModal as EventListener);

    return () => {
      window.removeEventListener("openCategoryModal", handleOpenCategoryModal as EventListener);
    };
  }, [categories, handleCategoryClick]);

  // Hold the grid back until the latest icons from the admin panel arrive, so an
  // older cached icon never flashes and then swaps.
  if (!homeLoading && categories.length === 0) {
    return null;
  }

  return (
    <section className="relative bg-[var(--home-paper)] py-16 sm:py-24">
      <div className="mx-auto max-w-7xl px-5 sm:px-8">
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          whileInView={{ opacity: 1, y: 0 }}
          viewport={{ once: true }}
          transition={{ duration: 0.4 }}
        >
          <SectionHeading />
        </motion.div>

        {homeLoading ? (
          <GridSkeleton />
        ) : (
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            whileInView={{ opacity: 1, y: 0 }}
            viewport={{ once: true }}
            transition={{ duration: 0.4, delay: 0.08 }}
            className="mt-12 grid grid-cols-2 gap-x-6 sm:mt-16 sm:grid-cols-4 sm:gap-x-8"
          >
            {categories.map((cat) => (
              <CategoryCard
                key={cat.id}
                cat={cat}
                isActive={selectedCategory?.id === cat.id}
                onClick={() => handleCategoryClick(cat)}
              />
            ))}
          </motion.div>
        )}
      </div>

      {/* Selection Modal */}
      {selectedCategory && (
        <CategoryModal
          isOpen={isModalOpen}
          onClose={() => setIsModalOpen(false)}
          categoryName={selectedCategory.name}
          categoryIcon={selectedCategory.image}
          serviceGroups={selectedCategory.groups || []}
        />
      )}

      {/* Beauty & Wellness Modal */}
      <BeautyWellnessModal
        isOpen={isBeautyModalOpen}
        onClose={() => setIsBeautyModalOpen(false)}
      />
    </section>
  );
};

export default Categories;
