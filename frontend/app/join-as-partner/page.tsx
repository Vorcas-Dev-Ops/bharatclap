import { redirect } from "next/navigation";
import { createMetadata } from "@/utils/seo";

export const metadata = createMetadata({
  title: "Join as a Service Partner — BharatClap",
  description: "Register as a BharatClap service partner.",
  noIndex: true,
});

export default function JoinAsPartnerPage() {
  redirect("/join-as-provider");
}
