export interface HelpFaq {
  id: string;
  category: 'customer' | 'provider' | 'general';
  q: string;
  a: string;
  popular?: boolean;
}

export const HELP_FAQS: HelpFaq[] = [
  {
    id: 'faq-c1',
    category: 'customer',
    popular: true,
    q: 'How to book a service on BharatClap?',
    a: 'Browse categories or search for a service, select your required package, pick a convenient date & time slot, enter your delivery address, and confirm with a secure online payment.',
  },
  {
    id: 'faq-c2',
    category: 'customer',
    popular: true,
    q: 'How to cancel a booking?',
    a: "Go to My Bookings, select the active booking, and tap 'Cancel Booking'. Cancellation is free before a professional is assigned and during the short free window right after booking. After that a cancellation fee applies — the exact amount is always shown before you confirm. See the full Refund & Cancellation Policy for details.",
  },
  {
    id: 'faq-c3',
    category: 'customer',
    q: 'What should I do if my payment failed?',
    a: 'If money was debited during a failed transaction, Razorpay automatically refunds it to your source account within 24 hours. You can also re-try paying via UPI or card.',
  },
  {
    id: 'faq-c4',
    category: 'customer',
    popular: true,
    q: 'How to check my refund status?',
    a: 'Open your cancelled booking under My Bookings, or the Cancellations page. Refunds go back to your original payment method (UPI/net banking 3–5 business days, cards 5–7 business days) once initiated by the gateway.',
  },
  {
    id: 'faq-c5',
    category: 'customer',
    q: 'How does the BharatClap Wallet work?',
    a: 'Your wallet holds cashbacks and referral bonus credits. You can use your wallet balance during checkout for instant discounts. Service refunds are not credited to the wallet — they go to your original payment method.',
  },
  {
    id: 'faq-c6',
    category: 'customer',
    q: 'What benefits come with BharatClap Plus Membership?',
    a: 'Plus members get 0 convenience fees on all bookings, free instant rescheduling, priority provider dispatch, and exclusive 10% discounts on premium services.',
  },
  {
    id: 'faq-c7',
    category: 'customer',
    q: 'How does the Referral Program work?',
    a: 'Share your referral code with friends. When they complete their first booking, both you and your friend receive the wallet credits shown in your referral offer.',
  },
  {
    id: 'faq-c8',
    category: 'customer',
    popular: true,
    q: 'What are OTP issues and why is 6-digit OTP required?',
    a: 'To guarantee job security and quality, you receive a 6-digit OTP on your mobile. Only share this OTP with your provider once the service is completely finished.',
  },
  {
    id: 'faq-p1',
    category: 'provider',
    popular: true,
    q: 'How do I complete KYC verification as a Provider?',
    a: 'Upload your Aadhaar, PAN card, address proof, and bank account details via the Partner App under Profile -> KYC Documents. Verification is completed within 24-48 hours.',
  },
  {
    id: 'faq-p2',
    category: 'provider',
    q: 'How does the Provider Wallet work?',
    a: 'Your wallet credits reflect completed service earnings minus platform commissions. Maintain the minimum balance shown in your partner dashboard to keep receiving new lead dispatches.',
  },
  {
    id: 'faq-p3',
    category: 'provider',
    q: 'How is Cash on Delivery (COD) handled?',
    a: 'COD has been discontinued for new bookings. Legacy COD jobs still in progress are collected in cash as before, and the platform commission for those jobs is automatically deducted from your Provider Wallet balance.',
  },
  {
    id: 'faq-p4',
    category: 'provider',
    q: 'What are Lead Packages?',
    a: 'Lead packages allow service partners to purchase credit packs for high-value booking alerts and guaranteed job dispatch priority.',
  },
  {
    id: 'faq-p5',
    category: 'provider',
    popular: true,
    q: 'When are Settlements and Payouts processed?',
    a: 'Settlements are transferred directly to your verified bank account twice weekly (Tuesdays & Fridays) or instantly on demand via Instant Payouts.',
  },
  {
    id: 'faq-p6',
    category: 'provider',
    q: 'How to manage my Availability?',
    a: 'Toggle your online/offline status in the Partner App top bar, or set custom working hours under Schedule Settings.',
  },
  {
    id: 'faq-g1',
    category: 'general',
    q: 'How to manage my Account settings?',
    a: 'Tap on Profile -> Settings to update your name, email, saved addresses, phone number, and notification preferences.',
  },
  {
    id: 'faq-g2',
    category: 'general',
    q: 'Is my personal data secure with BharatClap?',
    a: 'Yes. All data is encrypted in transit and at rest. We never sell your personal information to third-party advertisers.',
  },
  {
    id: 'faq-g3',
    category: 'general',
    popular: true,
    q: 'What payment methods are supported?',
    a: 'We support Razorpay payments including UPI (GPay, PhonePe, Paytm), Credit Cards, Debit Cards, Netbanking, and BharatClap Wallet. Cash on Delivery has been discontinued for new bookings.',
  },
];
