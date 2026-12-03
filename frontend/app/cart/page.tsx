import CartClient from "@/components/user/cart/CartClient";
import { createMetadata } from "@/utils/seo";

export const metadata = createMetadata({
  title: "Your Cart — BharatClap",
  description: "Review and book your selected home services.",
  path: "/cart",
  noIndex: true,
});

export default function CartPage() {
  return <CartClient />;
}
