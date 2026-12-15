"use client";

import React, { useState, useEffect, useMemo } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  LayoutDashboard,
  Users,
  CalendarCheck,
  Layers,
  BarChart2,
  X,
  ChevronRight,
  ChevronDown,
  LogOut,
  Settings,
  Ticket,
  CreditCard,
  Gift,
  ShieldCheck
} from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import Cookies from 'js-cookie';
import { useSettings } from '@/context/SettingsContext';

import { API_URL, apiClient } from '@/config/api';

import {
  ADMIN_MENU,
  isMenuGroup,
  visibleMenuFor,
  type AdminPermissionKey,
  type MenuIconKey,
  type MenuItem,
  type MenuLeaf,
} from './adminMenu';

/**
 * The icons of the menu.
 *
 * The menu itself lives in `./adminMenu` as plain data (no React, no icon
 * imports) so the node test runner can assert its visibility; the components
 * are mapped here, where they belong.
 */
const MENU_ICONS: Record<MenuIconKey, React.ComponentType<{ size?: number; strokeWidth?: number }>> = {
  dashboard: LayoutDashboard,
  orders: CalendarCheck,
  people: Users,
  catalog: Layers,
  finance: CreditCard,
  wallet: Gift,
  growth: Ticket,
  insights: BarChart2,
  system: ShieldCheck,
};

export type { AdminPermissionKey };

const menu: MenuItem[] = ADMIN_MENU;

import { useAuth } from '@/context/AuthContext';

interface SidebarProps {
  isOpen: boolean;
  onClose: () => void;
}

const Sidebar: React.FC<SidebarProps> = ({ isOpen, onClose }) => {
  const pathname = usePathname();
  const [openMenu, setOpenMenu] = useState<string | null>(null);
  const [isSettingsMenuOpen, setIsSettingsMenuOpen] = useState(false);
  const { platformName, platformLogo } = useSettings();
  const { user: adminUser, logout } = useAuth();

  /**
   * The permissions this admin actually holds, as resolved by the server.
   *
   * There is NO local permission matrix here any more. The list comes from
   * `GET /api/users/me`, which resolves it from the canonical matrix
   * (`@bharatclap/shared`) — the same one the APIs enforce. If the list is
   * missing (not an admin, an unknown role, a response from an older
   * backend) the menu is EMPTY: the sidebar fails closed.
   */
  const granted = useMemo<Set<string>>(
    () => new Set(adminUser?.effective_permissions ?? []),
    [adminUser?.effective_permissions]
  );

  const visibleMenu = useMemo<MenuItem[]>(
    () => visibleMenuFor(adminUser?.effective_permissions),
    [adminUser?.effective_permissions]
  );

  const isPathActive = (targetHref: string) => {
    if (pathname === targetHref) return true;
    if (targetHref === '/admin/dashboard') return false;

    if (pathname.startsWith(`${targetHref}/`)) {
      let hasMoreSpecificMatch = false;
      menu.forEach(link => {
        const checkHref = (h: string) => {
          if (h !== targetHref && h.length > targetHref.length && (pathname === h || pathname.startsWith(`${h}/`))) {
            hasMoreSpecificMatch = true;
          }
        };
        if (isMenuGroup(link)) {
          link.children.forEach(s => checkHref(s.href));
        } else {
          checkHref(link.href);
        }
      });
      return !hasMoreSpecificMatch;
    }
    return false;
  };

  useEffect(() => {
    menu.forEach(link => {
      if (isMenuGroup(link)) {
        const isActive = link.children.some(sub => isPathActive(sub.href));
        if (isActive) {
          setOpenMenu(link.label);
        }
      }
    });
  }, [pathname]);

  const toggleMenu = (label: string) => {
    setOpenMenu(prev => prev === label ? null : label);
  };

  const handleSignOut = async () => {
    await logout();
  };

  // The Platform Settings screen is the admin BFF's own settings surface
  // (`GET/PUT /v1/admin/settings` → SETTINGS_EDIT), which only super_admin
  // holds.
  const hasSettingsAccess = granted.has('SETTINGS_EDIT');

  return (
    <aside
      className={`fixed inset-y-0 left-0 z-50 w-64 bg-[#0F172A] border-r border-white/5 transition-transform duration-500 ease-in-out lg:translate-x-0 lg:static lg:inset-auto flex-shrink-0 flex flex-col h-screen overflow-hidden ${isOpen ? 'translate-x-0' : '-translate-x-full'}`}
    >
      {/* Branding Header */}
      <div className="flex items-center justify-between h-20 px-6 relative overflow-hidden group">
        <div className="absolute top-0 left-0 w-full h-full bg-gradient-to-br from-blue-600/10 to-transparent pointer-events-none" />
        <Link href="/admin/dashboard" className="flex items-center gap-3 relative z-10">
          <div className="w-8 h-8 rounded-xl bg-gradient-to-br from-blue-500 to-blue-700 flex items-center justify-center shadow-lg shadow-blue-500/20 group-hover:rotate-6 transition-transform overflow-hidden">
            {platformLogo ? (
              <img src={platformLogo} alt={platformName} className="w-full h-full object-contain" />
            ) : (
              <span className="text-white font-black text-lg">{platformName.charAt(0).toUpperCase()}</span>
            )}
          </div>
          <div className="flex flex-col">
            <span className="text-base font-bold text-white tracking-tight leading-none">{platformName}</span>
          </div>
        </Link>
        <button type="button"
          className="lg:hidden text-gray-400 hover:text-white transition-colors"
          onClick={onClose}
        >
          <X size={18} />
        </button>
      </div>

      {/* Main Navigation */}
      <div className="flex-1 px-3 py-4 flex flex-col overflow-y-auto dark-scrollbar">
        <nav className="space-y-2">
          {visibleMenu.map((link) => {
            const group = isMenuGroup(link) ? link : null;
            const leaf = group ? null : (link as MenuLeaf);
            const hasSubItems = !!group;
            const isActive = !hasSubItems
              ? isPathActive(leaf!.href)
              : group!.children.some(sub => isPathActive(sub.href));

            const isOpenMenu = openMenu === link.label;
            const Icon = group
              ? MENU_ICONS[group.icon]
              : (leaf && leaf.icon ? MENU_ICONS[leaf.icon] : null);

            const content = (
              <>
                {isActive && !hasSubItems && (
                  <motion.div
                    layoutId="active-indicator"
                    className="absolute left-0 top-1/4 bottom-1/4 w-1 bg-blue-400 rounded-r-full"
                  />
                )}
                <div className="flex items-center gap-4 relative z-10">
                  <div className={`transition-all duration-300 ${isActive ? 'text-white' : 'group-hover:text-blue-400 group-hover:scale-110'}`}>
                    {Icon ? <Icon size={22} strokeWidth={isActive ? 2.5 : 2} /> : null}
                  </div>
                  <span className={`text-[13px] font-bold tracking-tight transition-transform duration-300 ${isActive && !hasSubItems ? 'translate-x-1' : 'group-hover:translate-x-1'}`}>
                    {link.label}
                  </span>
                </div>
                {hasSubItems ? (
                  isOpenMenu ? <ChevronDown size={12} className="opacity-60 relative z-10" /> : <ChevronRight size={12} className="opacity-60 relative z-10" />
                ) : (
                  isActive && <ChevronRight size={12} className="opacity-60 relative z-10" />
                )}
              </>
            );

            return (
              <div key={link.label} className="flex flex-col">
                {hasSubItems ? (
                  <button type="button"
                    onClick={() => toggleMenu(link.label)}
                    className={`flex items-center justify-between gap-3 px-3 py-3 rounded-xl transition-all duration-300 group relative overflow-hidden ${
                      isActive && !isOpenMenu
                        ? 'bg-blue-600/10 text-blue-400'
                        : 'text-gray-400 hover:bg-white/5 hover:text-white'
                    }`}
                  >
                    {content}
                  </button>
                ) : (
                  <Link
                    href={leaf!.href}
                    className={`flex items-center justify-between gap-3 px-3 py-3 rounded-xl transition-all duration-300 group relative overflow-hidden ${
                      isActive
                        ? 'bg-blue-600 text-white shadow-lg shadow-blue-600/30'
                        : 'text-gray-400 hover:bg-white/5 hover:text-white'
                    }`}
                  >
                    {content}
                  </Link>
                )}

                <AnimatePresence>
                  {hasSubItems && isOpenMenu && (
                    <motion.div
                      initial={{ height: 0, opacity: 0 }}
                      animate={{ height: 'auto', opacity: 1 }}
                      exit={{ height: 0, opacity: 0 }}
                      transition={{ duration: 0.2 }}
                      className="overflow-hidden"
                    >
                      <div className="mt-2 mb-2 ml-4 pl-3 border-l border-white/10 space-y-2 flex flex-col">
                        {group!.children.map((sub) => {
                          const isSubActive = isPathActive(sub.href);
                          return (
                            <Link
                              key={sub.label}
                              href={sub.href}
                              className={`flex items-center gap-3 px-3 py-2.5 rounded-lg transition-all duration-300 group relative overflow-hidden ${
                                isSubActive
                                  ? 'bg-blue-600 text-white shadow-md shadow-blue-600/20'
                                  : 'text-gray-400 hover:bg-white/5 hover:text-white'
                              }`}
                            >
                              <span className={`text-[12px] font-bold tracking-tight transition-transform duration-300 ${isSubActive ? 'translate-x-1' : 'group-hover:translate-x-1'}`}>
                                {sub.label}
                              </span>
                            </Link>
                          );
                        })}
                      </div>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            );
          })}
        </nav>
      </div>

      {/* Bottom Profile Section */}
      <div className="p-4 border-t border-white/5 bg-white/[0.01] relative">
        <AnimatePresence>
          {isSettingsMenuOpen && hasSettingsAccess && (
            <motion.div
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 10 }}
              className="absolute bottom-full left-4 right-4 mb-2 bg-[#1E293B] border border-white/10 rounded-xl shadow-2xl overflow-hidden z-50"
            >
              <div className="flex flex-col py-2">
                <Link
                  href="/admin/settings"
                  onClick={() => setIsSettingsMenuOpen(false)}
                  className="px-4 py-2.5 text-xs font-bold text-gray-300 hover:text-white hover:bg-white/5 transition-colors"
                >
                  Platform Settings
                </Link>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {hasSettingsAccess ? (
          <button type="button"
            onClick={() => setIsSettingsMenuOpen(!isSettingsMenuOpen)}
            className={`w-full flex items-center justify-between gap-3 p-2.5 rounded-xl border transition-all cursor-pointer group mb-3 ${isSettingsMenuOpen ? 'bg-white/10 border-white/20' : 'bg-white/5 border-white/5 hover:border-white/10'}`}
          >
            <div className="flex items-center gap-3 overflow-hidden">
              <div className="w-8 h-8 rounded-lg overflow-hidden bg-blue-600 flex-shrink-0 flex items-center justify-center font-bold text-white shadow-inner text-xs">
                {adminUser?.name ? adminUser.name.slice(0,2).toUpperCase() : 'AD'}
              </div>
              <div className="flex flex-col text-left overflow-hidden">
                <p className="text-xs font-bold text-white truncate">{adminUser?.name || 'Administrator'}</p>
                <p className="text-[9px] text-gray-500 font-bold truncate">
                  {adminUser?.admin_role ? adminUser.admin_role.replace('_', ' ').toUpperCase() : 'SUPER ADMIN'}
                </p>
              </div>
            </div>
            <div className="flex-shrink-0 pr-1">
              <Settings size={18} className={`transition-all duration-300 ${isSettingsMenuOpen ? 'text-blue-400 rotate-90' : 'text-gray-500 group-hover:text-blue-400 group-hover:rotate-45'}`} />
            </div>
          </button>
        ) : (
          <div
            className="w-full flex items-center gap-3 p-2.5 rounded-xl border border-white/5 bg-white/5 mb-3"
          >
            <div className="w-8 h-8 rounded-lg overflow-hidden bg-blue-600 flex-shrink-0 flex items-center justify-center font-bold text-white shadow-inner text-xs">
              {adminUser?.name ? adminUser.name.slice(0,2).toUpperCase() : 'AD'}
            </div>
            <div className="flex flex-col text-left overflow-hidden">
              <p className="text-xs font-bold text-white truncate">{adminUser?.name || 'Administrator'}</p>
              <p className="text-[9px] text-gray-500 font-bold truncate">
                {adminUser?.admin_role ? adminUser.admin_role.replace('_', ' ').toUpperCase() : 'SUPER ADMIN'}
              </p>
            </div>
          </div>
        )}

        <button type="button"
          onClick={handleSignOut}
          className="w-full flex items-center gap-3 px-3 py-2 text-red-400 hover:text-red-300 hover:bg-red-400/10 rounded-lg transition-all text-[10px] font-bold uppercase tracking-widest"
        >
          <LogOut size={16} />
          Sign Out
        </button>
      </div>
    </aside>
  );
};

export default Sidebar;