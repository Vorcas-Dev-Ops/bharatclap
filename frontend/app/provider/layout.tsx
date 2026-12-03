import React from "react";
import ProviderLayout from "@/components/provider/ProviderLayout";
import { createMetadata } from "@/utils/seo";

export const metadata = createMetadata({
  title: "Partner Portal — BharatClap",
  description: "BharatClap service partner portal.",
  noIndex: true,
});

export default function ProviderRootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return <ProviderLayout>{children}</ProviderLayout>;
}
