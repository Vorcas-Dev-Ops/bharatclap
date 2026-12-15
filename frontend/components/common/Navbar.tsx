"use client";

import React, { useState, useEffect, useRef } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  MapPin,
  ChevronDown,
  ChevronRight,
  Menu,
  X,
  User,
  ShoppingCart,
  Briefcase,
  LogOut,
  Settings,
  Calendar,
  Bell,
  Heart,
  CreditCard,
  Gift,
  Star,
  HelpCircle,
  Info,
  RefreshCcw,
  List,
  Ticket,
  Home,
  Phone,
  Lock,
  Zap,
} from "lucide-react";
import AddressFormModal from "../user/profile/AddressFormModal";
import AddressDropdown from "./AddressDropdown";
import ProfileModal from "../user/profile/ProfileModal";
import AddressModal from "../user/profile/AddressModal";
import { motion, AnimatePresence } from "framer-motion";
import { useCart } from "@/context/CartContext";
import Cookies from 'js-cookie';
import { useSettings } from '@/context/SettingsContext';
import { useAuth } from '@/context/AuthContext';
import { apiClient } from "@/config/api";
import { connectSocket } from "@/services/socket";
import { hasStoredSession } from "@/utils/sessionToken";
import { isAdminSessionRole } from "@/config/adminRoles";

const Navbar = () => {
  const [isLocationModalOpen, setIsLocationModalOpen] = useState(false);
  const [isAddressDropdownOpen, setIsAddressDropdownOpen] = useState(false);
  const locationBtnRef = useRef<HTMLButtonElement>(null);
  const [locationObj, setLocationObj] = useState<{ title: string; subtitle: string } | null>(null);
  const [isLoggedIn, setIsLoggedIn] = useState(false);
  const [user, setUser] = useState<any>(null);
  const { platformName, platformLogo } = useSettings();
  const [isDrawerOpen, setIsDrawerOpen] = useState(false);
  const [isProfileOpen, setIsProfileOpen] = useState(false);
  const [isProfileModalOpenState, setIsProfileModalOpenState] = useState(false);
  const [isAddressModalOpen, setIsAddressModalOpen] = useState(false);
  const [mounted, setMounted] = useState(false);

  const { itemCount } = useCart();
  const [unreadNotificationCount, setUnreadNotificationCount] = useState(0);

  const fetchUnreadCount = async () => {

    if (!hasStoredSession()) return;
    try {
      const res = await apiClient.get('/notifications', { silent: true });
      const data = Array.isArray(res.data) ? res.data : (res.data?.data ?? []);
      const unread = data.filter((n: any) => !n.is_read).length;
      setUnreadNotificationCount(unread);
    } catch {
      // Non-critical background count sync
    }
  };

  useEffect(() => {
    const currentUserId = user?.id || user?._id;
    if (isLoggedIn && currentUserId) {
      fetchUnreadCount();

      const socket = connectSocket(currentUserId, 'user');
      const handleSocketUpdate = () => {
        fetchUnreadCount();
      };

      socket.on('booking_status_update', handleSocketUpdate);
      socket.on('user_notification', handleSocketUpdate);

      return () => {
        socket.off('booking_status_update', handleSocketUpdate);
        socket.off('user_notification', handleSocketUpdate);
      };
    } else {
      setUnreadNotificationCount(0);
    }
  }, [isLoggedIn, user]);

  const syncDefaultAddress = async () => {
    if (!hasStoredSession()) return;
    try {
      const { apiClient } = await import("@/config/api");
      const res = await apiClient.get('/addresses');
      const addresses = res.data;
      if (!Array.isArray(addresses) || addresses.length === 0) {
        setLocationObj(null);
        localStorage.removeItem("userLocationObj");
        localStorage.removeItem("userLocationId");
        localStorage.removeItem("userLocation");
        return;
      }

      // Priority 1: User's selected address for this session
      const selectedId = localStorage.getItem("userLocationId");
      let targetAddr = null;
      if (selectedId) {
        targetAddr = addresses.find((a: any) => a._id === selectedId);
      }

      // Priority 2: User's default address
      if (!targetAddr) {
        targetAddr = addresses.find((a: any) => a.is_default) || addresses[0];
      }

      if (!targetAddr) return;

      const typeLabel =
        targetAddr.address_type === "Other" && targetAddr.label
          ? targetAddr.label
          : targetAddr.address_type || "Address";
      const areaLabel = [targetAddr.area_locality, targetAddr.city]
        .filter(Boolean)
        .join(", ");
        
      const newLocObj = { title: typeLabel, subtitle: areaLabel };
      setLocationObj(newLocObj);
      localStorage.setItem("userLocationObj", JSON.stringify(newLocObj));
      localStorage.setItem("userLocationId", targetAddr._id);
    } catch (err: any) {
      if (process.env.NODE_ENV === "development") {
        console.warn("Address sync deferred:", err?.message || err);
      }
    }
  };

  const { user: authUser, isAuthenticated: authIsLoggedIn, logout: authLogout } = useAuth();

  useEffect(() => {
    setMounted(true);

    const loadUser = () => {
      if (authIsLoggedIn && authUser) {
        setIsLoggedIn(true);
        setUser(authUser as any);
      } else {
        setIsLoggedIn(false);
        setUser(null);
      }
    };

    loadUser();
    const savedLocationObjStr = localStorage.getItem("userLocationObj");
    if (savedLocationObjStr) {
      try {
        setLocationObj(JSON.parse(savedLocationObjStr));
      } catch {
        setLocationObj(null);
      }
    } else {
      setLocationObj(null);
    }
    
    if (authIsLoggedIn) {
      syncDefaultAddress();
    }

    const handleAuthLogin = () => {
      loadUser();
      setTimeout(async () => {
        await syncDefaultAddress();
        if (!localStorage.getItem("userLocation")) {
          setIsAddressDropdownOpen(true);
        }
      }, 100);
    };

    window.addEventListener("storage", loadUser);
    window.addEventListener("auth-login", handleAuthLogin);
    window.addEventListener("addressChanged", syncDefaultAddress);
    window.addEventListener("defaultAddressChanged", syncDefaultAddress);

    const handleLocationStorage = (e: StorageEvent) => {
      if (e.key === "userLocationObj") {
        try {
          setLocationObj(JSON.parse(e.newValue || "null"));
        } catch {
          setLocationObj(null);
        }
      }
    };
    window.addEventListener("storage", handleLocationStorage);

    return () => {
      window.removeEventListener("storage", loadUser);
      window.removeEventListener("auth-login", handleAuthLogin);
      window.removeEventListener("addressChanged", syncDefaultAddress);
      window.removeEventListener("defaultAddressChanged", syncDefaultAddress);
      window.removeEventListener("storage", handleLocationStorage);
    };
  }, [authIsLoggedIn, authUser]);

  const handleLogout = async () => {
    localStorage.removeItem("userLocation");
    localStorage.removeItem("userLocationId");
    await authLogout();
  };

  const pathname = usePathname();

  // Auto-close drawer on navigation
  useEffect(() => {
    setIsDrawerOpen(false);
  }, [pathname]);

  // Close drawer on ESC key
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setIsDrawerOpen(false);
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  // Lock body scroll when drawer open
  useEffect(() => {
    document.body.style.overflow = isDrawerOpen ? "hidden" : "";
    return () => { document.body.style.overflow = ""; };
  }, [isDrawerOpen]);

  const handleLocationSelect = (newLocation: string, id: string) => {
    localStorage.setItem("userLocationId", id);
    setIsLocationModalOpen(false);
    setIsAddressDropdownOpen(false);
    window.dispatchEvent(new Event("addressChanged"));
  };

  // ─── Drawer menu structure ───────────────────────────────────────────
  const guestNavItems = [
    { icon: Home, label: "Home", href: "/" },
    { icon: List, label: "Services", href: "/services" },
    { icon: Zap, label: "How It Works", href: "/#how-it-works" },
    { icon: Briefcase, label: "Join as a Service Provider", href: "/join-as-provider" },
    { icon: Lock, label: "Provider Login", href: "/provider/login" },
    { icon: Info, label: "About Us", href: "/about" },
    { icon: Phone, label: "Contact Us", href: "/contact" },
    { icon: HelpCircle, label: "Help Center", href: "/help" },
  ];

  const mainNavItems = [
    { icon: Home, label: "Home", href: "/" },
    ...(isAdminSessionRole(user?.role)
      ? [{ icon: Briefcase, label: "Admin Dashboard", href: "/admin/dashboard" }]
      : []
    ),
    ...(user?.role === "provider"
      ? [{ icon: Briefcase, label: "Provider Dashboard", href: "/provider/dashboard" }]
      : []
    ),
    { icon: List, label: "Categories", href: "/categories" },
    { icon: ShoppingCart, label: "Cart", href: "/user/cart", badge: itemCount > 0 ? itemCount : undefined },
    { icon: Calendar, label: "My Bookings", href: "/user/bookings" },
    { icon: RefreshCcw, label: "Refunds & Cancellations", href: "/user/refunds" },
    { icon: CreditCard, label: "Payments", href: "/user/billing" },
  ];

  const moreNavItems = [
    ...(user?.role === "customer"
      ? [{ icon: Briefcase, label: "Join as a Service Provider", href: "/join-as-provider" }]
      : []
    ),
    { icon: Ticket, label: "Offers & Coupons", href: "/user/offers" },
    { icon: MapPin, label: "Saved Addresses", href: "#addresses", action: () => setIsAddressModalOpen(true) },
  ];

  const supportItems = [
    { icon: HelpCircle, label: "Help & Support", href: "/user/support" },
    { icon: Info, label: `About ${platformName}`, href: "/about" },
    { icon: Settings, label: "Settings", href: "/user/settings" },
    { icon: Phone, label: "Contact Us", href: "/contact" },
  ];

  const profileMenuItems = [
    ...(isAdminSessionRole(user?.role)
      ? [{ icon: Briefcase, label: "Admin Dashboard", href: "/admin/dashboard" }]
      : []
    ),
    ...(user?.role === "provider"
      ? [{ icon: Briefcase, label: "Provider Dashboard", href: "/provider/dashboard" }]
      : []
    ),
    { icon: User, label: "My Profile", action: () => { setIsProfileModalOpenState(true); setIsProfileOpen(false); } },
    { icon: MapPin, label: "Saved Addresses", action: () => { setIsAddressModalOpen(true); setIsProfileOpen(false); } },
  ];

  const DrawerLink = ({ item }: { item: any }) => {
    const isActive = pathname === item.href;
    const Icon = item.icon;
    const inner = (
      <span
        className={`flex items-center gap-3 px-4 py-3 rounded-xl transition-colors duration-200 group relative cursor-pointer
          ${isActive
            ? "bg-[var(--home-dark-raised)] text-[var(--home-dark-text)] border border-[var(--home-dark-line)]"
            : "text-[var(--home-dark-mute)] hover:bg-[var(--home-dark-raised)] hover:text-[var(--home-dark-text)]"
          }`}
      >
        {isActive && (
          <span className="absolute left-0 top-1/4 bottom-1/4 w-[3px] bg-[var(--home-dark-text)] rounded-r-full" />
        )}
        <span className={isActive ? "text-[var(--home-dark-text)]" : "group-hover:text-[var(--home-dark-text)] transition-colors"}>
          <Icon size={18} strokeWidth={1.5} />
        </span>
        <span className={`text-[13px] font-medium flex-1 ${isActive ? "text-[var(--home-dark-text)]" : ""}`}>
          {item.label}
        </span>
        {item.badge !== undefined && (
          <span className="min-w-[20px] h-5 px-1.5 bg-[var(--home-dark-text)] text-[var(--home-dark)] text-[10px] font-medium rounded-full flex items-center justify-center">
            {item.badge}
          </span>
        )}
        {isActive && <ChevronRight size={12} className="opacity-50" />}
      </span>
    );

    if (item.action) {
      return (
        <button type="button" className="w-full text-left" onClick={() => { item.action(); setIsDrawerOpen(false); }}>
          {inner}
        </button>
      );
    }
    return (
      <Link href={item.href} onClick={() => setIsDrawerOpen(false)}>
        {inner}
      </Link>
    );
  };

  const SectionLabel = ({ label }: { label: string }) => (
    <p className="text-[10px] font-medium tracking-[0.08em] text-[var(--home-dark-mute)] px-4 pt-5 pb-1">{label}</p>
  );

  return (
    <>
      <nav className="fixed top-0 z-50 w-full border-b border-[var(--home-line)] bg-[var(--home-chrome)] backdrop-blur-md transition-colors duration-300">
        <div className="mx-auto flex h-16 max-w-[1600px] items-center justify-between px-6">

          {/* Left Side: Hamburger & Brand */}
          <div className="flex items-center gap-4 sm:gap-6 flex-1">
            {/* ponytail: show hamburger for all users on mobile, always for logged-in */}
            <button type="button"
              onClick={() => setIsDrawerOpen(true)}
              className={`p-2 hover:bg-[var(--home-plinth)] rounded-xl transition-colors ${isLoggedIn ? '' : 'md:hidden'}`}
              aria-label="Open menu"
            >
              <Menu className="w-6 h-6 text-[var(--home-ink-2)]" />
            </button>

            <Link href="/" className="flex items-center gap-2">
              {platformLogo ? (
                <div className="w-10 h-10 rounded-[10px] flex items-center justify-center overflow-hidden">
                  <img src={platformLogo} alt={platformName} className="w-full h-full object-contain" />
                </div>
              ) : (
                <div className="w-10 h-10 rounded-[10px] bg-[var(--home-accent)] flex items-center justify-center overflow-hidden">
                  <span className="text-sm font-semibold text-white">{platformName.substring(0, 2).toUpperCase()}</span>
                </div>
              )}
              <span className="text-[19px] font-semibold tracking-[-0.02em] text-[var(--home-ink)]">{platformName}</span>
            </Link>

            {/* Location Selector (Active: Bengaluru) */}
            <div className="h-6 w-px bg-[var(--home-line)] hidden md:block" />
            <button type="button"
              ref={locationBtnRef}
              onClick={() => setIsAddressDropdownOpen((prev) => !prev)}
              className="hidden md:flex items-center gap-2 group px-3 py-1.5 hover:bg-[var(--home-plinth)] rounded-xl transition-colors text-left border border-[var(--home-line)] bg-transparent"
              title="Current service area: Bengaluru (Active)"
            >
              <div className="flex items-start gap-2">
                <div className="relative mt-0.5">
                  <MapPin className="w-4 h-4 text-[var(--home-accent)]" />
                </div>
                <div className="flex flex-col max-w-[170px]">
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs font-medium text-[var(--home-ink)] leading-tight truncate">
                      {locationObj ? locationObj.title : "Bengaluru"}
                    </span>
                    <span className="text-[10px] font-medium text-[var(--home-accent)] bg-[var(--home-plinth)] border border-[var(--home-line)] px-1.5 py-0.5 rounded">
                      Active
                    </span>
                  </div>
                  <span className="text-[10px] font-medium text-[var(--home-ink-3)] leading-tight truncate">
                    {locationObj?.subtitle || "Serving Bengaluru"}
                  </span>
                </div>
                <ChevronDown className={`w-3.5 h-3.5 text-[var(--home-ink-3)] mt-1 transition-transform ${isAddressDropdownOpen ? 'rotate-180' : 'group-hover:translate-y-0.5'}`} />
              </div>
            </button>
          </div>

          {/* Center: Top Main Navigation Links */}
          <div className="hidden lg:flex items-center justify-center gap-1 xl:gap-1.5">
            {[
              { href: '/', label: 'Home' },
              { href: '/services', label: 'Services' },
              { href: '/#how-it-works', label: 'How it works' },
              { href: '/about', label: 'About us' },
              { href: '/contact', label: 'Contact' },
            ].map((item) => {
              const isActive = pathname === item.href;
              return (
                <Link key={item.href} href={item.href}>
                  <span
                    className={`text-[13px] font-medium px-3 py-2 rounded-lg transition-colors ${
                      isActive
                        ? 'text-[var(--home-accent)] bg-[var(--home-plinth)]'
                        : 'text-[var(--home-ink-2)] hover:text-[var(--home-accent)] hover:bg-[var(--home-plinth)]'
                    }`}
                  >
                    {item.label}
                  </span>
                </Link>
              );
            })}
          </div>

          {/* Right Side: User Actions */}
          <div className="flex items-center justify-end gap-3 sm:gap-4 flex-1">
            {!mounted ? (
              <div className="w-20 h-8 bg-[var(--home-plinth)] animate-pulse rounded-lg" />
            ) : isLoggedIn ? (
              <div className="flex items-center gap-2 sm:gap-4">
                {/* Cart Icon */}
                <Link href="/user/cart">
                  <div className="p-2.5 hover:bg-[var(--home-plinth)] rounded-xl transition-colors group relative">
                    <ShoppingCart className="w-5 h-5 text-[var(--home-ink-2)] group-hover:text-[var(--home-accent)]" />
                    {itemCount > 0 && (
                      <span className="absolute top-1 right-1 w-4 h-4 bg-[var(--home-ink)] text-[var(--home-paper)] text-[10px] font-medium rounded-full flex items-center justify-center border-2 border-[var(--home-paper)] animate-in zoom-in duration-300">
                        {itemCount}
                      </span>
                    )}
                  </div>
                </Link>

                {/* Notification Bell Icon */}
                <Link href="/user/notifications">
                  <div className="p-2.5 hover:bg-[var(--home-plinth)] rounded-xl transition-colors group relative">
                    <Bell className="w-5 h-5 text-[var(--home-ink-2)] group-hover:text-[var(--home-accent)]" />
                    {unreadNotificationCount > 0 && (
                      <span className="absolute top-1 right-1 w-4 h-4 bg-[var(--home-ink)] text-[var(--home-paper)] text-[10px] font-medium rounded-full flex items-center justify-center border-2 border-[var(--home-paper)] animate-in zoom-in duration-300">
                        {unreadNotificationCount}
                      </span>
                    )}
                  </div>
                </Link>

                <div className="relative">
                  <button type="button"
                    onClick={() => setIsProfileOpen(!isProfileOpen)}
                    className={`w-10 h-10 rounded-xl bg-[var(--home-plinth)] border border-[var(--home-line)] flex items-center justify-center hover:border-[var(--home-ink-3)] transition-colors cursor-pointer group overflow-hidden ${isProfileOpen ? 'ring-2 ring-[var(--home-line)]' : ''}`}
                  >
                    {user?.profile_image && user.profile_image !== "" ? (
                      <img src={user.profile_image} alt={user.name || "Profile"} className="w-full h-full object-cover" />
                    ) : user?.name || user?.email ? (
                      <span className="text-xs font-semibold text-[var(--home-accent)]">
                        {(user.name || user.email || "U").split(" ").map((n: any) => n[0]).join("").toUpperCase().slice(0, 2)}
                      </span>
                    ) : (
                      <User className="w-5 h-5 text-[var(--home-accent)]" />
                    )}
                  </button>

                  <AnimatePresence>
                    {isProfileOpen && (
                      <>
                        <div className="fixed inset-0 z-40" onClick={() => setIsProfileOpen(false)} />
                        <motion.div
                          initial={{ opacity: 0, y: 10, scale: 0.95 }}
                          animate={{ opacity: 1, y: 0, scale: 1 }}
                          exit={{ opacity: 0, y: 10, scale: 0.95 }}
                          onClick={() => setIsProfileOpen(false)}
                          className="absolute right-0 mt-2 w-64 bg-[var(--home-raised)] rounded-2xl shadow-lg border border-[var(--home-line)] overflow-hidden z-50 p-2"
                        >
                          <div className="p-3 mb-2 border-b border-[var(--home-line)] flex items-center gap-3">
                            <div className="w-10 h-10 rounded-lg bg-[var(--home-accent)] overflow-hidden flex items-center justify-center font-medium text-white text-xs uppercase">
                              {user?.profile_image && user.profile_image !== "" ? (
                                <img src={user.profile_image} alt="" className="w-full h-full object-cover" />
                              ) : (
                                (user?.name || user?.email || "U").split(" ").map((n: any) => n[0]).join("").toUpperCase().slice(0, 2)
                              )}
                            </div>
                            <div className="overflow-hidden">
                              <p className="text-xs font-semibold text-[var(--home-ink)] truncate">{user?.name || "User"}</p>
                              <p className="text-[10px] text-[var(--home-ink-3)] font-medium truncate">{user?.email || "Account details"}</p>
                            </div>
                          </div>

                          <div className="space-y-1">
                            {profileMenuItems.map((item, i) => (
                              <button type="button"
                                key={i}
                                onClick={() => {
                                  setIsProfileOpen(false);
                                  if (item.action) item.action();
                                  else if ((item as any).href) window.location.href = (item as any).href;
                                }}
                                className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-[var(--home-ink-2)] hover:bg-[var(--home-plinth)] hover:text-[var(--home-accent)] transition-all group"
                              >
                                <item.icon className="w-4 h-4 text-[var(--home-ink-3)] group-hover:text-[var(--home-accent)]" />
                                <span className="text-[13px] font-medium tracking-tight">{item.label}</span>
                              </button>
                            ))}
                          </div>

                          <div className="mt-2 pt-2 border-t border-[var(--home-line)]">
                            <button type="button"
                              onClick={() => { handleLogout(); setIsProfileOpen(false); }}
                              className="w-full flex items-center gap-3 px-3 py-2.5 text-[var(--home-alert)] hover:bg-[var(--home-plinth)] rounded-xl transition-colors text-[12.5px] font-medium"
                            >
                              <LogOut size={16} />
                              Sign Out
                            </button>
                          </div>
                        </motion.div>
                      </>
                    )}
                  </AnimatePresence>
                </div>
              </div>
            ) : (
              <div className="hidden md:flex items-center gap-1">
                <Link href="/join-as-provider">
                  <span className="text-[13px] font-medium text-[var(--home-ink-2)] hover:text-[var(--home-accent)] transition-colors px-3 py-2 cursor-pointer">
                    Join as a service provider
                  </span>
                </Link>
                <Link href="/login">
                  <span className="text-[13px] font-medium text-[var(--home-ink-2)] hover:text-[var(--home-accent)] transition-colors px-3 py-2 cursor-pointer">
                    Log in
                  </span>
                </Link>
                <Link
                  href="/services"
                  className="nav-cta ml-1 inline-flex h-10 items-center rounded-lg px-4 text-[13px] font-medium"
                >
                  Book a service
                </Link>
              </div>
            )}
          </div>
        </div>
      </nav>

      {/* ─── Full-Featured Hamburger Drawer ─────────────────────────────── */}
      <AnimatePresence>
        {isDrawerOpen && (
          <>
            {/* Backdrop */}
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.25 }}
              onClick={() => setIsDrawerOpen(false)}
              className="fixed inset-0 z-[60] bg-black/50 backdrop-blur-sm"
            />

            {/* Drawer Panel */}
            <motion.div
              initial={{ x: "-100%" }}
              animate={{ x: 0 }}
              exit={{ x: "-100%" }}
              transition={{ type: "tween", duration: 0.28, ease: [0.25, 0.1, 0.25, 1] }}
              className="fixed top-0 left-0 bottom-0 w-[320px] sm:w-[360px] z-[70] bg-[var(--home-dark)] shadow-2xl flex flex-col"
            >
              {/* ── Header: Logo + Close ── */}
              <div className="flex items-center justify-between px-5 h-16 border-b border-[var(--home-dark-line)] shrink-0">
                <Link href="/" onClick={() => setIsDrawerOpen(false)} className="flex items-center gap-2.5">
                  {platformLogo ? (
                    <div className="w-8 h-8 rounded-[10px] bg-[var(--home-dark-text)] flex items-center justify-center overflow-hidden">
                      <img src={platformLogo} alt={platformName} className="w-full h-full object-contain" />
                    </div>
                  ) : (
                    <div className="w-8 h-8 rounded-[10px] bg-[var(--home-dark-text)] flex items-center justify-center overflow-hidden">
                      <span className="text-[var(--home-dark)] font-semibold text-base">{platformName.charAt(0).toUpperCase()}</span>
                    </div>
                  )}
                  <span className="text-base font-semibold text-[var(--home-dark-text)]">{platformName}</span>
                </Link>
                <button type="button"
                  onClick={() => setIsDrawerOpen(false)}
                  className="w-8 h-8 flex items-center justify-center rounded-lg text-[var(--home-dark-mute)] hover:text-[var(--home-dark-text)] hover:bg-[var(--home-dark-raised)] transition-all"
                  aria-label="Close menu"
                >
                  <X size={18} />
                </button>
              </div>

              {/* ── User Profile Card (logged-in) or Guest CTA (logged-out) ── */}
              {isLoggedIn ? (
                <div className="px-4 py-4 border-b border-[var(--home-dark-line)] shrink-0">
                  <button type="button"
                    onClick={() => { setIsProfileModalOpenState(true); setIsDrawerOpen(false); }}
                    className="w-full flex items-center gap-3 p-3 rounded-2xl bg-[var(--home-dark-raised)] hover:bg-[var(--home-dark-raised-hover)] border border-[var(--home-dark-line)] transition-colors group"
                  >
                    <div className="w-12 h-12 rounded-xl bg-[var(--home-dark-text)] overflow-hidden flex items-center justify-center text-[var(--home-dark)] font-semibold text-lg flex-shrink-0">
                      {user?.profile_image && user.profile_image !== "" ? (
                        <img src={user.profile_image} alt="" className="w-full h-full object-cover" />
                      ) : (
                        (user?.name || user?.email || "U").split(" ").map((n: any) => n[0]).join("").toUpperCase().slice(0, 2)
                      )}
                    </div>
                    <div className="flex-1 text-left overflow-hidden">
                      <p className="text-sm font-semibold text-[var(--home-dark-text)] truncate">{user?.name || "Guest User"}</p>
                      <p className="text-[11px] text-[var(--home-dark-mute)] font-medium truncate">{user?.email || user?.phone || "Tap to view profile"}</p>
                      {locationObj && (
                        <div className="flex items-center gap-1 mt-0.5">
                          <MapPin size={9} className="text-[var(--home-dark-mute)] flex-shrink-0" />
                          <span className="text-[10px] text-[var(--home-dark-mute)] font-semibold truncate">
                            {locationObj.title} {locationObj.subtitle ? `· ${locationObj.subtitle}` : ""}
                          </span>
                        </div>
                      )}
                    </div>
                    <ChevronRight size={16} className="text-[var(--home-dark-mute)] group-hover:text-[var(--home-dark-text)] transition-colors flex-shrink-0" />
                  </button>
                </div>
              ) : (
                <div className="px-4 py-4 border-b border-[var(--home-dark-line)] shrink-0 space-y-2">
                  <Link href="/services" onClick={() => setIsDrawerOpen(false)} className="nav-drawer-cta block w-full rounded-xl px-4 py-3 text-center text-sm font-medium">
                    Book a service
                  </Link>
                  <Link href="/login" onClick={() => setIsDrawerOpen(false)} className="nav-drawer-ghost block w-full rounded-xl border border-[var(--home-dark-line)] px-4 py-2.5 text-center text-xs font-medium">
                    Customer login
                  </Link>
                  <Link href="/join-as-provider" onClick={() => setIsDrawerOpen(false)} className="nav-drawer-ghost block w-full rounded-xl border border-[var(--home-dark-line)] px-4 py-2.5 text-center text-xs font-medium">
                    Join as a service provider
                  </Link>
                  <Link href="/provider/login" onClick={() => setIsDrawerOpen(false)} className="nav-drawer-quiet block w-full px-4 py-2 text-center text-xs font-medium">
                    Provider login
                  </Link>
                </div>
              )}

              {/* ── Scrollable Navigation ── */}
              <div className="flex-1 overflow-y-auto py-2" style={{ scrollbarWidth: "none" }}>

                {isLoggedIn ? (
                  <>
                    {/* Main Nav */}
                    <SectionLabel label="Main menu" />
                    <nav className="px-3 space-y-0.5">
                      {mainNavItems.map((item) => <DrawerLink key={item.href} item={item} />)}
                    </nav>

                    {/* More */}
                    <SectionLabel label="More" />
                    <nav className="px-3 space-y-0.5">
                      {moreNavItems.map((item) => <DrawerLink key={item.label} item={item} />)}
                    </nav>

                    {/* Support */}
                    <SectionLabel label="Support" />
                    <nav className="px-3 space-y-0.5">
                      {supportItems.map((item) => <DrawerLink key={item.href} item={item} />)}
                    </nav>
                  </>
                ) : (
                  <>
                    <SectionLabel label="Explore" />
                    <nav className="px-3 space-y-0.5">
                      {guestNavItems.map((item) => <DrawerLink key={item.href} item={item} />)}
                    </nav>
                  </>
                )}

                <div className="h-4" />
              </div>

              {/* ── Sticky Logout (logged-in only) ── */}
              {isLoggedIn && (
                <div className="shrink-0 px-4 py-4 border-t border-[var(--home-dark-line)] bg-[var(--home-dark)]">
                  <button type="button"
                    onClick={() => { handleLogout(); setIsDrawerOpen(false); }}
                    className="w-full flex items-center gap-3 px-4 py-3 text-[var(--home-alert)] hover:bg-[var(--home-dark-raised)] rounded-xl transition-colors group border border-transparent hover:border-[var(--home-alert)]"
                  >
                    <LogOut size={17} />
                    <span className="text-[13px] font-medium">Logout</span>
                  </button>
                </div>
              )}
            </motion.div>
          </>
        )}
      </AnimatePresence>

      {/* Address dropdown — shows saved addresses */}
      <AddressDropdown
        isOpen={isAddressDropdownOpen}
        anchorRef={locationBtnRef}
        onClose={() => setIsAddressDropdownOpen(false)}
        onSelectAddress={handleLocationSelect}
        onAddNew={() => {
          setIsAddressDropdownOpen(false);
          setIsLocationModalOpen(true);
        }}
      />
      {/* Address form modal directly opened when "Add new" is clicked */}
      <AddressFormModal
        isOpen={isLocationModalOpen}
        onClose={() => setIsLocationModalOpen(false)}
        onSaved={(addr) => {
          if (addr && addr.city) {
            handleLocationSelect(addr.city, addr._id);
          }
        }}
      />
      <ProfileModal
        isOpen={isProfileModalOpenState}
        onClose={() => setIsProfileModalOpenState(false)}
        user={user}
        onUpdate={(updatedUser) => {
          setUser(updatedUser);
          localStorage.setItem("user", JSON.stringify(updatedUser));
        }}
      />
      <AddressModal
        isOpen={isAddressModalOpen}
        onClose={() => setIsAddressModalOpen(false)}
      />
      <div className="h-16" />
    </>
  );
};

export default Navbar;
