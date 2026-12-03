import { createMetadata } from '@/utils/seo';

export const metadata = createMetadata({
  title: 'Service Categories — BharatClap',
  description: 'Browse BharatClap home service categories including AC repair, plumbing, electrical work, cleaning, beauty and more in Bengaluru.',
  path: '/categories',
});

export default function CategoriesLayout({ children }: { children: React.ReactNode }) {
  return children;
}
