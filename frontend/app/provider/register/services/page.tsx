import { redirect } from "next/navigation";
import { createMetadata } from "@/utils/seo";

export const metadata = createMetadata({
  title: "Partner Onboarding — BharatClap",
  description: "Continue BharatClap partner onboarding.",
  noIndex: true,
});

export default function ProviderServicesRedirect() {
  redirect("/signup/provider/services");
}
