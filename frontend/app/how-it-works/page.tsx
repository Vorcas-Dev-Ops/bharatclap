import { redirect } from "next/navigation";
import { createMetadata } from "@/utils/seo";

export const metadata = createMetadata({
  title: "How BharatClap Works",
  description: "Learn how to book a home service with BharatClap.",
  noIndex: true,
});

export default function HowItWorksPage() {
  redirect("/#how-it-works");
}
