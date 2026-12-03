import { createMetadata } from '@/utils/seo';

export const metadata = createMetadata({
  title: 'Register as a Service Partner — BharatClap',
  description: 'Join BharatClap as a verified home service professional in Bengaluru. Complete partner registration and onboarding to receive booking opportunities.',
  path: '/provider/register',
  keywords: [
    'BharatClap partner registration',
    'service professional jobs Bengaluru',
    'work as a plumber',
    'work as an electrician',
    'home service partner',
  ],
});

export default function ProviderRegisterLayout({ children }: { children: React.ReactNode }) {
  return children;
}
