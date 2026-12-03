import JsonLd from '@/components/seo/JsonLd';
import { HELP_FAQS } from '@/data/helpFaqs';
import { createMetadata, faqSchema } from '@/utils/seo';

export const metadata = createMetadata({
  title: 'Help Center — BharatClap',
  description: 'Find answers about BharatClap bookings, payments, refunds, OTP verification, partner KYC, wallets, lead packages and payouts.',
  path: '/help',
});

export default function HelpLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <JsonLd data={faqSchema(HELP_FAQS.map((faq) => ({ question: faq.q, answer: faq.a })))} />
      {children}
    </>
  );
}
