import React from "react";
import SignupRoleSelect from "@/components/common/SignupRoleSelect";
import { createMetadata } from "@/utils/seo";

export const metadata = createMetadata({
  title: 'Create Your Account — BharatClap',
  description: 'Create a BharatClap customer or service partner account.',
  path: '/signup',
  noIndex: true,
});

export default function SignupPage() {
  return <SignupRoleSelect />;
}
