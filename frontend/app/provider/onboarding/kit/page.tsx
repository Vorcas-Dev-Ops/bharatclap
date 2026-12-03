"use client";

import { useEffect, useState, useCallback } from "react";
import { useRouter } from "next/navigation";
import {
  CheckCircle2,
  Package,
  ShoppingBag,
  ChevronRight,
  Plus,
  Minus,
  Truck,
  Shield,
  AlertCircle,
} from "lucide-react";
import Image from "next/image";
import { API_URL } from "@/config/api";

interface ProviderProfile {
  onboarding_status?: string;
  kit_payment_status?: string;
  kit_collection_status?: string;
  access_status?: string;
  user_id?: { name?: string; email?: string };
}
interface StarterKitOrderResponse {
  alreadyProcessed?: boolean;
  key_id?: string;
  orderId?: string;
  amount?: number;
  currency?: string;
  dbOrderId?: string;
}
interface RazorpayPaymentResponse {
  razorpay_order_id: string;
  razorpay_payment_id: string;
  razorpay_signature: string;
}
interface RazorpayFailure {
  error?: { description?: string };
}
interface RazorpayCheckoutOptions {
  key: string;
  amount: number;
  currency: string;
  name: string;
  description: string;
  order_id: string;
  handler: (response: RazorpayPaymentResponse) => Promise<void>;
  prefill: { name: string; email: string };
  theme: { color: string };
}
interface RazorpayCheckout {
  on(event: "payment.failed", handler: (result: RazorpayFailure) => void): void;
  open(): void;
}

interface KitItem {
  name: string;
  description: string;
  stock: number;
}
interface KitSize {
  size: string;
  active: boolean;
  stock: number;
}
interface StarterKit {
  _id: string;
  name: string;
  description: string;
  items: KitItem[];
  sizes: KitSize[];
  price: number;
  gst: number;
  delivery: number;
  convenience: number;
  estimatedDays: number;
  shippingPartner: string;
  paymentMandatory: boolean;
  allowRegistrationWithoutPayment: boolean;
  images?: { kit?: string; banner?: string };
}
interface Accessory {
  _id: string;
  title: string;
  description: string;
  image: string;
  price: number;
  currency: string;
  status: string;
}
interface PricingBreakdown {
  kitBase: number;
  kitGst: number;
  delivery: number;
  convenience: number;
  accSubtotal: number;
  accGst: number;
  grandTotal: number;
}
interface QuoteAccessoryLine {
  accessory_id: string;
  requested_accessory_id?: string;
  name: string;
  quantity: number;
  unit_price: number;
  total_price: number;
}
interface OnboardingQuote {
  kit: { id: string; name: string; size: string };
  currency: string;
  gstRate: number;
  breakdown: PricingBreakdown;
  accessories: QuoteAccessoryLine[];
}

// The provider session is the httpOnly `access_token` cookie, so no token is
// read from script-readable storage here. `X-Requested-With` marks the request
// as script-initiated (cookie-authenticated mutations require it).
const authHeaders = () => ({
  "X-Requested-With": "XMLHttpRequest",
  "Content-Type": "application/json",
});

const readJson = async <T,>(res: Response): Promise<T> => {
  const data: unknown = await res.json().catch(() => null);
  if (!res.ok) {
    const message =
      typeof data === "object" && data !== null && "message" in data &&
      typeof data.message === "string"
        ? data.message
        : "Request failed. Please try again.";
    throw new Error(message);
  }
  return data as T;
};

const errorMessage = (error: unknown, fallback: string): string =>
  error instanceof Error ? error.message : fallback;

const isNonNegativeAmount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;

let fallbackPaymentAttempt: { configuration: string; key: string } | null = null;

const getPaymentAttemptKey = (configuration: string): string => {
  const storageKey = "kit_payment_attempt";
  try {
    const existing = JSON.parse(sessionStorage.getItem(storageKey) || "null");
    if (existing?.configuration === configuration && typeof existing.key === "string") {
      return existing.key;
    }
  } catch {
    // A malformed or unavailable session store must not block a fresh attempt.
  }

  if (fallbackPaymentAttempt?.configuration === configuration) {
    return fallbackPaymentAttempt.key;
  }
  const uuid =
    typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
  const attempt = { configuration, key: `KIT-PAY-${uuid}` };
  fallbackPaymentAttempt = attempt;
  try {
    sessionStorage.setItem(storageKey, JSON.stringify(attempt));
  } catch {
    // The in-memory attempt still protects retries in this browser session.
  }
  return attempt.key;
};

export default function ProviderKitCheckoutPage() {
  const router = useRouter();
  const [provider, setProvider] = useState<ProviderProfile | null>(null);
  const [kit, setKit] = useState<StarterKit | null>(null);
  const [accessories, setAccessories] = useState<Accessory[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [needsAccessories, setNeedsAccessories] = useState(false);
  const [accessoriesLoading, setAccessoriesLoading] = useState(false);
  const [accessoriesError, setAccessoriesError] = useState("");
  const [cart, setCart] = useState<Record<string, number>>({});
  const [selectedSize, setSelectedSize] = useState("");
  const [quote, setQuote] = useState<OnboardingQuote | null>(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState("");
  const [quoteRefreshKey, setQuoteRefreshKey] = useState(0);
  const [submitting, setSubmitting] = useState(false);
  const [paymentError, setPaymentError] = useState("");
  const [termsAccepted, setTermsAccepted] = useState(false);
  const [skipError, setSkipError] = useState("");

  // ─── Fetch kit + provider info ──────────────────────────────────────────────
  const loadData = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    try {
      const [provRes, kitRes] = await Promise.all([
        fetch(`${API_URL}/providers/me`, { headers: authHeaders(), credentials: "include" }),
        fetch(`${API_URL}/providers/onboarding/starter-kit`, {
          headers: authHeaders(),
          credentials: "include",
        }),
      ]);
      const pd = await readJson<ProviderProfile>(provRes);
      const kd = await readJson<StarterKit>(kitRes);

      setProvider(pd);
      if (pd.kit_payment_status === "PAID") {
        if (pd.kit_collection_status !== "COLLECTED") {
          router.replace("/provider/onboarding/kit-collection");
        } else if (pd.access_status !== "ACTIVE") {
          router.replace("/provider/onboarding/access-plan");
        } else {
          router.replace("/provider/dashboard");
        }
        return;
      }
      if (pd.onboarding_status !== "APPROVED") {
        router.replace("/provider/pending");
        return;
      }
      if (!kd?._id || !Array.isArray(kd.sizes)) {
        throw new Error("Starter kit details are unavailable");
      }

      const firstAvailable = kd.sizes.find(
        (size) => size.active && Number.isSafeInteger(size.stock) && size.stock > 0,
      );
      if (!firstAvailable) {
        throw new Error("No starter kit sizes are currently available");
      }
      setKit(kd);
      setSelectedSize(firstAvailable.size);
    } catch (error: unknown) {
      console.error("Error fetching onboarding data", error);
      setLoadError(errorMessage(error, "Unable to load starter kit checkout"));
    } finally {
      setLoading(false);
    }
  }, [router]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // ─── Fetch accessories when checkbox is ticked ───────────────────────────────
  const fetchAccessories = useCallback(async () => {
    setAccessoriesLoading(true);
    setAccessoriesError("");
    try {
      const res = await fetch(`${API_URL}/providers/onboarding/accessories`, {
        headers: authHeaders(),
        credentials: "include",
      });
      const data = await readJson<Accessory[]>(res);
      if (!Array.isArray(data)) throw new Error("Accessories are temporarily unavailable");
      setAccessories(
        data.filter(
          (item) =>
            item?._id &&
            item.status === "active" &&
            item.currency === "INR" &&
            typeof item.price === "number" &&
            Number.isFinite(item.price) &&
            item.price > 0,
        ),
      );
    } catch (error: unknown) {
      console.error("Error fetching accessories", error);
      setAccessoriesError(errorMessage(error, "Unable to load accessories"));
    } finally {
      setAccessoriesLoading(false);
    }
  }, []);

  const handleAccessoriesToggle = (checked: boolean) => {
    setNeedsAccessories(checked);
    if (checked) void fetchAccessories();
    if (!checked) setCart({});
  };

  const updateCart = (id: string, delta: number) => {
    const accessory = accessories.find((item) => item._id === id);
    if (!accessory) return;
    setCart((prev) => {
      const next = Math.min(20, Math.max(0, (prev[id] || 0) + delta));
      if (next === 0) {
        const nextCart = { ...prev };
        delete nextCart[id];
        return nextCart;
      }
      return { ...prev, [id]: next };
    });
  };

  const kitId = kit?._id || "";
  const quoteRequest = JSON.stringify({
    kitId,
    kitSize: selectedSize,
    accessories: Object.entries(cart)
      .map(([accessory_id, quantity]) => ({ accessory_id, quantity }))
      .sort((a, b) => a.accessory_id.localeCompare(b.accessory_id)),
  });

  // ─── Server-authoritative quote ─────────────────────────────────────────────
  useEffect(() => {
    if (!kitId || !selectedSize) {
      setQuote(null);
      setQuoteLoading(false);
      setQuoteError("");
      return;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      setQuote(null);
      setQuoteLoading(true);
      setQuoteError("");
      setPaymentError("");
      try {
        const res = await fetch(`${API_URL}/providers/onboarding/quote`, {
          method: "POST",
          headers: authHeaders(),
          credentials: "include",
          body: quoteRequest,
          signal: controller.signal,
        });
        const data = await readJson<OnboardingQuote>(res);
        const amounts = data?.breakdown;
        if (
          !data ||
          data.currency !== "INR" ||
          !data.kit?.id ||
          !data.kit?.name ||
          data.kit?.size !== selectedSize ||
          !isNonNegativeAmount(data.gstRate) ||
          data.gstRate > 100 ||
          !amounts ||
          !isNonNegativeAmount(amounts.kitBase) ||
          amounts.kitBase <= 0 ||
          !isNonNegativeAmount(amounts.grandTotal) ||
          amounts.grandTotal <= 0 ||
          ![
            amounts.kitBase,
            amounts.kitGst,
            amounts.delivery,
            amounts.convenience,
            amounts.accSubtotal,
            amounts.accGst,
            amounts.grandTotal,
          ].every(isNonNegativeAmount) ||
          !Array.isArray(data.accessories) ||
          data.accessories.some(
            (line) =>
              !line?.accessory_id ||
              !Number.isSafeInteger(line.quantity) ||
              line.quantity < 1 ||
              line.quantity > 20 ||
              !isNonNegativeAmount(line.unit_price) ||
              line.unit_price <= 0 ||
              !isNonNegativeAmount(line.total_price) ||
              line.total_price <= 0,
          )
        ) {
          throw new Error("Starter kit quote is invalid");
        }
        setQuote(data);
      } catch (error: unknown) {
        if (error instanceof Error && error.name === "AbortError") return;
        setQuote(null);
        setQuoteError(errorMessage(error, "Unable to calculate starter kit total"));
      } finally {
        if (!controller.signal.aborted) setQuoteLoading(false);
      }
    }, 250);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [kitId, selectedSize, quoteRequest, quoteRefreshKey]);

  // ─── Payment ────────────────────────────────────────────────────────────────
  const handlePayment = async () => {
    if (
      !kit ||
      !selectedSize ||
      !termsAccepted ||
      !quote ||
      quoteLoading ||
      quoteError ||
      submitting
    ) {
      return;
    }

    setSubmitting(true);
    setPaymentError("");
    try {
      const idempotencyKey = getPaymentAttemptKey(quoteRequest);
      const orderRes = await fetch(`${API_URL}/providers/onboarding/create-order`, {
        method: "POST",
        headers: {
          ...authHeaders(),
          "Idempotency-Key": idempotencyKey,
        },
        body: quoteRequest,
      });
      const orderData = await readJson<StarterKitOrderResponse>(orderRes);

      if (orderData.alreadyProcessed === true) {
        sessionStorage.removeItem("kit_payment_attempt");
        router.replace("/provider/onboarding/kit-collection");
        return;
      }
      if (
        typeof orderData.key_id !== "string" ||
        !orderData.key_id ||
        typeof orderData.orderId !== "string" ||
        !orderData.orderId ||
        typeof orderData.amount !== "number" ||
        !Number.isSafeInteger(orderData.amount) ||
        orderData.amount <= 0 ||
        orderData.currency !== "INR" ||
        !orderData.dbOrderId
      ) {
        throw new Error("Starter kit order is invalid");
      }

      const options = {
        key: orderData.key_id,
        amount: orderData.amount,
        currency: orderData.currency,
        name: "BharatClap",
        description: `Provider Kit${Object.keys(cart).length ? " + Accessories" : ""}`,
        order_id: orderData.orderId,
        handler: async (response: RazorpayPaymentResponse) => {
          setPaymentError("");
          try {
            const verifyRes = await fetch(
              `${API_URL}/providers/onboarding/verify-payment`,
              {
                method: "POST",
                headers: {
                  ...authHeaders(),
                  "Idempotency-Key": `VERIFY-${response.razorpay_payment_id}`,
                },
                body: JSON.stringify({
                  razorpay_order_id: response.razorpay_order_id,
                  razorpay_payment_id: response.razorpay_payment_id,
                  razorpay_signature: response.razorpay_signature,
                  dbOrderId: orderData.dbOrderId,
                }),
              },
            );
            if (!verifyRes.ok) {
              const error = await verifyRes.json().catch(() => ({}));
              throw new Error(error.message || "Payment verification failed. Please contact support.");
            }
            sessionStorage.removeItem("kit_payment_attempt");
            router.replace("/provider/onboarding/kit-collection");
          } catch (error: unknown) {
            setPaymentError(errorMessage(error, "Payment verification failed. Please contact support."));
          }
        },
        prefill: {
          name: provider?.user_id?.name || "",
          email: provider?.user_id?.email || "",
        },
        theme: { color: "#1D2B83" },
      };

      const Razorpay = window.Razorpay as new (
        checkoutOptions: RazorpayCheckoutOptions,
      ) => RazorpayCheckout;
      const rzp = new Razorpay(options);
      rzp.on("payment.failed", (result: RazorpayFailure) => {
        setPaymentError(result.error?.description || "Payment failed. Please try again.");
      });
      rzp.open();
    } catch (error: unknown) {
      setPaymentError(errorMessage(error, "Something went wrong. Please try again."));
    } finally {
      setSubmitting(false);
    }
  };

  // ─── Skip ────────────────────────────────────────────────────────────────────
  const handleSkip = async () => {
    setSubmitting(true);
    setSkipError("");
    try {
      const res = await fetch(`${API_URL}/providers/onboarding/skip`, {
        method: "POST",
        headers: authHeaders(),
        credentials: "include",
      });
      if (res.ok) {
        if (typeof window !== "undefined") {
          sessionStorage.setItem("onboarding_skipped_session", "true");
        }
        router.push("/provider/dashboard");
      } else {
        const data = await res.json().catch(() => ({}));
        setSkipError(data.message || "Cannot skip. Please complete payment.");
      }
    } catch {
      setSkipError("Something went wrong.");
    } finally {
      setSubmitting(false);
    }
  };

  // ─── Loading / error ────────────────────────────────────────────────────────
  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="flex flex-col items-center gap-3">
          <div className="animate-spin rounded-full h-12 w-12 border-t-2 border-b-2 border-[#1D2B83]" />
          <p className="text-slate-500 font-medium">
            Setting up your onboarding…
          </p>
        </div>
      </div>
    );
  }

  if (loadError || !kit) {
    return (
      <div className="min-h-screen flex items-center justify-center px-4">
        <div className="max-w-md rounded-2xl border border-red-200 bg-red-50 p-6 text-center">
          <AlertCircle className="mx-auto mb-3 text-red-600" size={28} />
          <h1 className="font-bold text-slate-900">Checkout unavailable</h1>
          <p className="mt-2 text-sm text-slate-600">{loadError || "Starter kit details are unavailable"}</p>
          <button type="button"
            onClick={() => void loadData()}
            className="mt-5 rounded-lg bg-[#1D2B83] px-5 py-2.5 font-semibold text-white hover:bg-indigo-900"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  const activeSizes = kit.sizes.filter(
    (size) => size.active && Number.isSafeInteger(size.stock) && size.stock > 0,
  );
  const quoteLineFor = (id: string) =>
    quote?.accessories.find(
      (line) => line.accessory_id === id || line.requested_accessory_id === id,
    );

  return (
    <div className="max-w-6xl mx-auto py-8 px-4 sm:px-6 lg:px-8">
      {/* ── Header Banner ────────────────────────────────────────────── */}
      <div className="bg-gradient-to-br from-[#1D2B83] to-indigo-500 rounded-2xl p-8 mb-8 text-white relative overflow-hidden">
        <div className="absolute right-0 top-0 opacity-10 pointer-events-none">
          <Package size={200} />
        </div>
        <div className="inline-flex items-center gap-2 bg-emerald-500/20 text-emerald-200 border border-emerald-400/30 px-4 py-1.5 rounded-full text-xs font-bold uppercase tracking-wider mb-4 backdrop-blur-sm">
          <CheckCircle2 size={16} className="text-emerald-400" /> Account Approved
        </div>
        <h1 className="text-3xl sm:text-4xl font-black mb-3">
          🎉 Welcome to BharatClap!
        </h1>
        <p className="text-indigo-100 max-w-2xl text-base leading-relaxed">
          Congratulations, {provider?.user_id?.name || "Partner"}! Your BharatClap provider application has been approved. You are now officially part of the BharatClap provider network. Complete your one-time Provider Kit payment below to continue with account activation.
        </p>
      </div>

      <div className="grid lg:grid-cols-3 gap-8">
        {/* ── Left: Kit Details + Accessories ──────────────────────── */}
        <div className="lg:col-span-2 space-y-6">
          {/* Kit Card */}
          <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden">
            <div className="bg-slate-50 px-6 py-4 border-b border-slate-100 flex items-center gap-3">
              <div className="p-2 bg-[#1D2B83]/10 rounded-lg">
                <Package size={20} className="text-[#1D2B83]" />
              </div>
              <div>
                <h2 className="font-bold text-slate-800 text-lg">
                  {kit?.name || "Provider Starter Kit"}
                </h2>
                <p className="text-sm text-slate-500">{kit?.description}</p>
              </div>
            </div>

            <div className="p-6 space-y-6">
              {/* Kit Image */}
              {kit?.images?.kit && (
                <div className="rounded-xl overflow-hidden h-48 relative">
                  <Image
                    src={kit.images.kit}
                    alt="Kit"
                    fill
                    className="object-cover"
                  />
                </div>
              )}

              {/* Included Items */}
              <div>
                <h3 className="text-sm font-semibold text-slate-500 uppercase tracking-wide mb-3">
                  What&apos;s Included
                </h3>
                <div className="grid sm:grid-cols-2 gap-2">
                  {kit?.items?.map((item, i) => (
                    <div
                      key={i}
                      className="flex items-center gap-2.5 bg-slate-50 rounded-lg p-3"
                    >
                      <CheckCircle2
                        size={16}
                        className="text-emerald-500 shrink-0"
                      />
                      <div>
                        <p className="font-medium text-slate-800 text-sm">
                          {item.name}
                        </p>
                        {item.description && (
                          <p className="text-xs text-slate-500">
                            {item.description}
                          </p>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Size Selector */}
              {activeSizes.length > 0 && (
                <div>
                  <h3 className="text-sm font-semibold text-slate-500 uppercase tracking-wide mb-3">
                    Select Uniform Size
                  </h3>
                  <div className="flex flex-wrap gap-2">
                    {activeSizes.map((s) => (
                      <button type="button"
                        key={s.size}
                        onClick={() => setSelectedSize(s.size)}
                        disabled={submitting}
                        className={`w-12 h-12 rounded-lg text-sm font-bold border-2 transition-all disabled:cursor-not-allowed disabled:opacity-50 ${
                          selectedSize === s.size
                            ? "border-[#1D2B83] bg-[#1D2B83] text-white shadow-md"
                            : "border-slate-200 text-slate-700 hover:border-[#1D2B83]"
                        }`}
                      >
                        {s.size}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Logistics Info */}
              <div className="flex flex-wrap gap-4 text-sm text-slate-600">
                <span className="flex items-center gap-1.5">
                  <Truck size={15} className="text-slate-400" />
                  Delivered in {kit?.estimatedDays || 5} days via{" "}
                  {kit?.shippingPartner || "Courier"}
                </span>
                <span className="flex items-center gap-1.5">
                  <Shield size={15} className="text-slate-400" />
                  GST {kit?.gst}% included
                </span>
              </div>
            </div>
          </div>

          {/* ── Accessories Toggle ─────────────────────────── */}
          <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6">
            <label className="flex items-start gap-4 cursor-pointer group">
              <div className="pt-0.5">
                <input
                  type="checkbox"
                  checked={needsAccessories}
                  onChange={(e) => handleAccessoriesToggle(e.target.checked)}
                  disabled={submitting}
                  className="w-5 h-5 rounded border-slate-300 text-[#1D2B83] focus:ring-[#1D2B83] cursor-pointer disabled:cursor-not-allowed"
                />
              </div>
              <div className="flex-1">
                <p className="font-semibold text-slate-800 text-base group-hover:text-[#1D2B83] transition-colors">
                  Yes, I would like to purchase additional accessories
                </p>
                <p className="text-sm text-slate-500 mt-1">
                  Browse and select professional tools and equipment specific to
                  your service category.
                </p>
              </div>
              <ShoppingBag
                size={22}
                className="text-slate-300 group-hover:text-[#1D2B83] transition-colors shrink-0"
              />
            </label>

            {/* Accessories Grid */}
            {needsAccessories && (
              <div className="mt-6 pt-6 border-t border-slate-100">
                {accessoriesLoading ? (
                  <div className="text-center py-8 text-slate-500">
                    <div className="animate-spin rounded-full h-8 w-8 border-t-2 border-b-2 border-[#1D2B83] mx-auto mb-3" />
                    <p>Loading accessories for your category…</p>
                  </div>
                ) : accessoriesError ? (
                  <div className="rounded-xl border border-red-200 bg-red-50 p-5 text-center">
                    <AlertCircle className="mx-auto mb-2 text-red-600" size={22} />
                    <p className="text-sm text-red-700">{accessoriesError}</p>
                    <button type="button"
                      onClick={() => void fetchAccessories()}
                      className="mt-3 rounded-lg border border-red-300 px-4 py-2 text-sm font-semibold text-red-700 hover:bg-red-100"
                    >
                      Retry accessories
                    </button>
                  </div>
                ) : accessories.length === 0 ? (
                  <div className="rounded-xl border border-slate-200 bg-slate-50 py-8 text-center text-sm text-slate-500">
                    No accessories are available for your service category.
                  </div>
                ) : (
                  <div className="space-y-4">
                    <h3 className="text-sm font-semibold text-slate-500 uppercase tracking-wide">
                      Available Accessories ({accessories.length})
                    </h3>
                    {accessories.map((acc) => (
                      <div
                        key={acc._id}
                        className="flex gap-4 p-4 rounded-xl border border-slate-200 hover:border-[#1D2B83]/40 hover:bg-slate-50 transition-all"
                      >
                        {/* Image */}
                        <div className="w-20 h-20 rounded-lg bg-slate-100 overflow-hidden shrink-0 relative">
                          {acc.image ? (
                            <Image
                              src={acc.image}
                              alt={acc.title}
                              fill
                              className="object-cover"
                            />
                          ) : (
                            <div className="absolute inset-0 flex items-center justify-center text-slate-300">
                              <ShoppingBag size={28} />
                            </div>
                          )}
                        </div>
                        {/* Details */}
                        <div className="flex-1 min-w-0">
                          <div className="flex items-start justify-between gap-2">
                            <div>
                              <p className="font-semibold text-slate-800">
                                {acc.title}
                              </p>
                              <p className="text-sm text-slate-500 line-clamp-2 mt-0.5">
                                {acc.description}
                              </p>
                            </div>
                            <p className="font-bold text-[#1D2B83] text-lg shrink-0">
                              ₹{acc.price}
                            </p>
                          </div>
                          <div className="flex items-center justify-between mt-3">
                            <span className="text-xs text-slate-400">
                              {quoteLineFor(acc._id)
                                ? `Line total ₹${quoteLineFor(acc._id)?.total_price}`
                                : "GST calculated at checkout"}
                            </span>
                            {cart[acc._id] ? (
                              <div className="flex items-center gap-2 bg-white border border-slate-200 rounded-lg p-1 shadow-sm">
                                <button type="button"
                                  onClick={() => updateCart(acc._id, -1)}
                                  disabled={submitting}
                                  className="w-7 h-7 flex items-center justify-center rounded text-slate-600 hover:bg-red-50 hover:text-red-600 transition-colors disabled:cursor-not-allowed disabled:opacity-50"
                                >
                                  <Minus size={14} />
                                </button>
                                <span className="w-6 text-center font-bold text-slate-800 text-sm">
                                  {cart[acc._id]}
                                </span>
                                <button type="button"
                                  onClick={() => updateCart(acc._id, 1)}
                                  disabled={submitting || cart[acc._id] >= 20}
                                  className="w-7 h-7 flex items-center justify-center rounded text-slate-600 hover:bg-emerald-50 hover:text-emerald-600 transition-colors disabled:cursor-not-allowed disabled:opacity-50"
                                >
                                  <Plus size={14} />
                                </button>
                              </div>
                            ) : (
                              <button type="button"
                                onClick={() => updateCart(acc._id, 1)}
                                disabled={submitting}
                                className="px-4 py-1.5 bg-[#1D2B83]/10 text-[#1D2B83] font-medium text-sm rounded-lg hover:bg-[#1D2B83] hover:text-white transition-all disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                + Add
                              </button>
                            )}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* ── Right: Payment Summary ───────────────────────────────────── */}
        <div className="lg:col-span-1">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-sm p-6 sticky top-6 space-y-5">
            <h2 className="text-xl font-bold text-slate-800 border-b border-slate-100 pb-4">
              Payment Summary
            </h2>

            {quoteLoading ? (
              <div className="flex items-center justify-center gap-3 py-8 text-sm text-slate-500">
                <div className="h-5 w-5 animate-spin rounded-full border-2 border-slate-200 border-t-[#1D2B83]" />
                Calculating secure total…
              </div>
            ) : quoteError ? (
              <div className="rounded-xl border border-red-200 bg-red-50 p-4">
                <p className="text-sm text-red-700">{quoteError}</p>
                <button type="button"
                  onClick={() => setQuoteRefreshKey((value) => value + 1)}
                  className="mt-3 rounded-lg border border-red-300 px-4 py-2 text-sm font-semibold text-red-700 hover:bg-red-100"
                >
                  Retry total
                </button>
              </div>
            ) : !quote ? (
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm text-slate-500">
                Select a uniform size to calculate the secure total.
              </div>
            ) : (
              <>
                {/* Kit Breakdown */}
                <div>
                  <p className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-2">
                    Provider Kit
                  </p>
                  <div className="space-y-1.5 text-sm">
                    <div className="flex justify-between text-slate-700">
                      <span>{quote.kit.name}</span>
                      <span>₹{quote.breakdown.kitBase}</span>
                    </div>
                    {quote.breakdown.kitGst > 0 && (
                      <div className="flex justify-between text-slate-500">
                        <span>GST ({quote.gstRate}%)</span>
                        <span>₹{quote.breakdown.kitGst}</span>
                      </div>
                    )}
                    {quote.breakdown.delivery > 0 && (
                      <div className="flex justify-between text-slate-500">
                        <span>Delivery</span>
                        <span>₹{quote.breakdown.delivery}</span>
                      </div>
                    )}
                    {quote.breakdown.convenience > 0 && (
                      <div className="flex justify-between text-slate-500">
                        <span>Convenience Fee</span>
                        <span>₹{quote.breakdown.convenience}</span>
                      </div>
                    )}
                  </div>
                </div>

                {/* Accessories Breakdown */}
                {quote.accessories.length > 0 && (
                  <div className="border-t border-slate-100 pt-4">
                    <p className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-2">
                      Accessories
                    </p>
                    <div className="space-y-1.5 text-sm">
                      {quote.accessories.map((line) => (
                        <div
                          key={line.accessory_id}
                          className="flex justify-between gap-3 text-slate-700"
                        >
                          <span className="truncate pr-2">
                            {line.name}{" "}
                            <span className="text-slate-400">×{line.quantity}</span>
                          </span>
                          <span className="shrink-0">₹{line.total_price}</span>
                        </div>
                      ))}
                      <div className="flex justify-between text-slate-500">
                        <span>GST ({quote.gstRate}%)</span>
                        <span>₹{quote.breakdown.accGst}</span>
                      </div>
                    </div>
                  </div>
                )}

                {/* Grand Total */}
                <div className="border-t-2 border-slate-900 pt-4 flex justify-between items-center">
                  <span className="font-bold text-slate-900 text-base">
                    Grand Total
                  </span>
                  <span className="text-2xl font-bold text-[#1D2B83]">
                    ₹{quote.breakdown.grandTotal}
                  </span>
                </div>
              </>
            )}

            {/* Terms of Service Box */}
            <div className="bg-slate-50 border border-slate-200/80 rounded-xl p-4 space-y-2.5">
              <p className="text-xs font-bold text-slate-700">
                Terms of Service
              </p>
              <p className="text-xs text-slate-500 mb-1">
                By proceeding, you agree to:
              </p>
              <ul className="text-xs text-slate-600 space-y-1.5 list-disc pl-4">
                <li>Wear the uniform during all jobs.</li>
                <li>Maintain a minimum rating of 4.2 stars.</li>
                <li>Follow the standard pricing guidelines.</li>
                <li>Complete the mandatory training.</li>
              </ul>

              <div className="pt-2 border-t border-slate-200/60 mt-2">
                <label className="flex items-start gap-2.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={termsAccepted}
                    onChange={(e) => setTermsAccepted(e.target.checked)}
                    className="w-4 h-4 mt-0.5 rounded border-slate-300 text-[#1D2B83] focus:ring-[#1D2B83] cursor-pointer"
                  />
                  <span className="text-xs text-slate-600 leading-relaxed font-medium">
                    I have read and agree to the platform guidelines and terms
                    of service.
                  </span>
                </label>
              </div>
            </div>

            {paymentError && (
              <div className="flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-700">
                <AlertCircle size={16} className="mt-0.5 shrink-0" />
                {paymentError}
              </div>
            )}

            {/* Pay Button */}
            <button type="button"
              onClick={handlePayment}
              disabled={
                !termsAccepted ||
                submitting ||
                !selectedSize ||
                !quote ||
                quoteLoading ||
                Boolean(quoteError)
              }
              className={`w-full py-3.5 rounded-xl font-semibold text-base flex items-center justify-center gap-2 transition-all ${
                termsAccepted &&
                !submitting &&
                selectedSize &&
                quote &&
                !quoteLoading &&
                !quoteError
                  ? "bg-[#1D2B83] text-white hover:bg-indigo-900 shadow-md hover:shadow-lg"
                  : "bg-slate-100 text-slate-400 cursor-not-allowed"
              }`}
            >
              {submitting ? (
                <div className="w-5 h-5 border-2 border-white/30 border-t-white rounded-full animate-spin" />
              ) : (
                <>
                  Proceed to Payment <ChevronRight size={18} />
                </>
              )}
            </button>

            {/* Skip */}
            <div className="pt-2 border-t border-slate-100">
              {skipError && (
                <div className="flex items-start gap-2 p-3 bg-red-50 rounded-lg text-sm text-red-700 mb-3">
                  <AlertCircle size={16} className="shrink-0 mt-0.5" />
                  {skipError}
                </div>
              )}
              <button type="button"
                onClick={handleSkip}
                disabled={submitting || (kit.paymentMandatory && !kit.allowRegistrationWithoutPayment)}
                className="w-full text-sm text-slate-500 hover:text-slate-700 py-2 transition-colors underline underline-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
              >
                Skip for now →
              </button>
              <p className="text-xs text-center text-slate-400 mt-1">
                {kit?.paymentMandatory && !kit?.allowRegistrationWithoutPayment
                  ? "Skip is disabled — payment is mandatory"
                  : "You can complete payment later from your profile"}
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
