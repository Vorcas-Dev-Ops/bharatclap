/**
 * The admin navigation, as DATA.
 *
 * This module is deliberately free of React, JSX and icon imports so it can be
 * read by the node test runner (`adminMenu.test.mjs`) without a DOM. The
 * Sidebar renders it and adds the icons; the test asserts its visibility.
 *
 * ─── Why the menu holds no permission matrix ───────────────────────────────
 * The sidebar used to carry its OWN copy of the role rules (`PERMISSIONS` plus
 * a `getPermissionKey()` lookup). That copy drifted from the canonical matrix
 * in `@bharatclap/shared`, and because `getPermissionKey()` fell back to
 * `'dashboard'` for any entry it did not know, the menu FAILED OPEN: an entry
 * the lookup missed was shown to everybody.
 *
 * There is no matrix here any more. Each entry names the ONE permission its
 * own API is guarded by, and the list of permissions the signed-in admin holds
 * is resolved by the server (`GET /api/users/me` → `effective_permissions`,
 * computed by `effectiveAdminPermissions()` in `@bharatclap/shared`). The UI
 * and the API therefore cannot disagree about what an admin may see.
 */

/**
 * The permission keys the admin menu is built from.
 *
 * These are the EXACT strings the server resolves for the signed-in admin,
 * which come from the canonical matrix in `@bharatclap/shared` — the same
 * matrix every service guards its routes with.
 *
 * Two vocabularies appear here because the platform has two: the dotted
 * `resource:action` cells (catalog-service, provider-service, notification-
 * service, payment-service, …) and the admin BFF's PascalCase keys
 * (admin-service). A menu entry names the one its own API is guarded by.
 */
export type AdminPermissionKey =
  // admin-service (BFF) keys
  | 'DASHBOARD_VIEW'
  | 'CHAT_VIEW'
  | 'NOC_VIEW'
  | 'REPORT_EXPORT'
  | 'SETTINGS_EDIT'
  // canonical dotted cells
  | 'admin_management:view'
  | 'bookings:view'
  | 'catalog:view'
  | 'fee_rules:view'
  | 'finance:revenue_view'
  | 'notifications:view'
  | 'payments:view'
  | 'payouts:view'
  | 'providers:view'
  | 'refunds:view'
  | 'subscription:view'
  | 'users:view'
  | 'wallet:view';

/**
 * The icon of a menu entry, named rather than imported.
 *
 * The concrete lucide component lives in the Sidebar, which maps these keys
 * to components. Keeping the mapping out of this module is what lets the test
 * runner import the menu without React.
 */
export type MenuIconKey =
  | 'dashboard'
  | 'orders'
  | 'people'
  | 'catalog'
  | 'finance'
  | 'wallet'
  | 'growth'
  | 'insights'
  | 'system';

/**
 * A leaf entry — a page the admin can open.
 *
 * `permission` is REQUIRED, so a menu entry without one does not compile:
 * the old design carried a separate `PERMISSIONS` matrix plus a
 * `getPermissionKey()` lookup, and every entry the lookup did not know about
 * silently fell back to `dashboard` — which is how the menu ended up failing
 * OPEN.
 */
export type MenuLeaf = {
  label: string;
  href: string;
  permission: AdminPermissionKey;
  icon?: MenuIconKey;
};

/**
 * A group entry. It carries NO permission of its own: a group is shown when at
 * least one of its children is visible.
 *
 * Gating a group on a single permission would also gate its children, and no
 * single cell is held by every role that must see *something* in that group
 * (Insights is the counter-example: finance_admin must see Reports and Revenue
 * Analytics but holds none of operations' / support's cells). A gate would
 * silently hide those pages, which is exactly what this change is meant to
 * stop.
 */
export type MenuGroup = {
  label: string;
  icon: MenuIconKey;
  children: MenuLeaf[];
};

export type MenuItem = MenuLeaf | MenuGroup;

export const isMenuGroup = (item: MenuItem): item is MenuGroup =>
  Object.prototype.hasOwnProperty.call(item, 'children');

/**
 * The admin navigation.
 *
 * Every leaf names the permission its own API is guarded by, so the menu and
 * the API can no longer disagree:
 *
 *   - Live Support & Chat → CHAT_VIEW (admin-service chat routes)
 *   - Booking Payments    → payments:view (booking-service payment overview)
 *   - Accessories / Timeslot Rules / Services / Offers / Banners
 *                         → catalog:view (catalog-service)
 *   - Fee & Commission Engine → fee_rules:view (catalog-service fee rules)
 *   - Notifications       → notifications:view (notification-service)
 *   - Payouts / Settlements → payouts:view (provider-service)
 *   - Wallet & Subscription Center → wallet:view (provider-service)
 *   - Provider Subscriptions / Subscription Policies → subscription:view
 *   - Reports → REPORT_EXPORT, Revenue Analytics → finance:revenue_view
 *   - Administrators → admin_management:view, the log pages → NOC_VIEW
 */
export const ADMIN_MENU: MenuItem[] = [
  { label: 'Dashboard', href: '/admin/dashboard', permission: 'DASHBOARD_VIEW', icon: 'dashboard' },
  {
    label: 'Orders',
    icon: 'orders',
    children: [
      { label: 'Bookings', href: '/admin/bookings', permission: 'bookings:view' },
      { label: 'Recurring & Amendments', href: '/admin/recurring', permission: 'bookings:view' },
      { label: 'Slot Holds', href: '/admin/slot-holds', permission: 'bookings:view' },
      { label: 'Live Tracking', href: '/admin/live-tracking', permission: 'providers:view' },
      { label: 'Live Support & Chat', href: '/admin/chat', permission: 'CHAT_VIEW' },
    ],
  },
  {
    label: 'People',
    icon: 'people',
    children: [
      { label: 'Providers', href: '/admin/providers', permission: 'providers:view' },
      { label: 'Users', href: '/admin/users', permission: 'users:view' },
    ],
  },
  {
    label: 'Catalog',
    icon: 'catalog',
    children: [
      { label: 'Services', href: '/admin/services', permission: 'catalog:view' },
      // ponytail: 'Locations' was removed — the entry bundled the catalog city
      // registry with provider service-area governance, two unrelated domains
      // behind one nav item. The page and its components are gone too.
      { label: 'Accessories', href: '/admin/accessories', permission: 'catalog:view' },
      { label: 'Timeslot Rules', href: '/admin/timeslot', permission: 'catalog:view' },
    ],
  },
  {
    label: 'Finance',
    icon: 'finance',
    children: [
      { label: 'Finance Dashboard', href: '/admin/finance', permission: 'payments:view' },
      { label: 'Payments', href: '/admin/payments', permission: 'payments:view' },
      { label: 'Booking Payments', href: '/admin/booking-payments', permission: 'payments:view' },
      { label: 'Refunds', href: '/admin/refunds', permission: 'refunds:view' },
      { label: 'Payouts', href: '/admin/payouts', permission: 'payouts:view' },
      { label: 'Settlements', href: '/admin/settlements', permission: 'payouts:view' },
      { label: 'COD Collections', href: '/admin/cod-collections', permission: 'payments:view' },
      { label: 'Fee & Commission Engine', href: '/admin/fee-rules', permission: 'fee_rules:view' },
    ],
  },
  {
    label: 'Plans & Wallet',
    icon: 'wallet',
    children: [
      { label: 'Wallet & Subscription Center', href: '/admin/wallet-center', permission: 'wallet:view' },
      { label: 'Lead Packages', href: '/admin/packages', permission: 'providers:view' },
      { label: 'Provider Subscriptions', href: '/admin/providers/subscriptions', permission: 'subscription:view' },
      { label: 'Subscription Policies', href: '/admin/settings/policies', permission: 'subscription:view' },
      { label: 'Provider Starter Kit', href: '/admin/starter-kit', permission: 'providers:view' },
    ],
  },
  {
    label: 'Growth',
    icon: 'growth',
    children: [
      { label: 'Offers & Coupons', href: '/admin/offers', permission: 'catalog:view' },
      { label: 'Banners', href: '/admin/banners', permission: 'catalog:view' },
      { label: 'Notifications', href: '/admin/notifications', permission: 'notifications:view' },
      { label: 'Referral Campaigns', href: '/admin/referrals/campaigns', permission: 'providers:view' },
      { label: 'Provider Referrals Audit', href: '/admin/referrals', permission: 'providers:view' },
    ],
  },
  {
    label: 'Insights',
    icon: 'insights',
    children: [
      { label: 'Reports', href: '/admin/reports', permission: 'REPORT_EXPORT' },
      { label: 'Revenue Analytics', href: '/admin/analytics/revenue', permission: 'finance:revenue_view' },
      { label: 'Provider Analytics', href: '/admin/analytics/provider', permission: 'providers:view' },
      { label: 'Dispatch & Load Balancing', href: '/admin/settings/dispatch', permission: 'providers:view' },
      { label: 'Category Capacity Rules', href: '/admin/settings/categories', permission: 'catalog:view' },
    ],
  },
  {
    label: 'System',
    icon: 'system',
    children: [
      // Only super_admin carries `admin_management:view`, so this entry
      // disappears for finance, operations and support accounts.
      { label: 'Administrators', href: '/admin/admins', permission: 'admin_management:view' },
      { label: 'OTP Audit Log', href: '/admin/otp-log', permission: 'users:view' },
      { label: 'System Logs', href: '/admin/logs/system', permission: 'NOC_VIEW' },
      { label: 'User Error Logs', href: '/admin/logs/user-errors', permission: 'NOC_VIEW' },
      { label: 'Provider Error Logs', href: '/admin/logs/provider-errors', permission: 'NOC_VIEW' },
    ],
  },
];

/**
 * The menu this admin may see.
 *
 * `permissions` is the server-resolved list (`effective_permissions`). A
 * missing, empty or malformed list yields an EMPTY menu: the sidebar fails
 * CLOSED, because a page shown to an admin who may not open it is a 403 in
 * disguise, and a page hidden from an admin who may open it is a page nobody
 * can find.
 */
export const visibleMenuFor = (
  permissions: readonly string[] | null | undefined
): MenuItem[] => {
  const granted = new Set<string>(
    Array.isArray(permissions) ? permissions.filter((p): p is string => typeof p === 'string') : []
  );

  const visible: MenuItem[] = [];
  for (const item of ADMIN_MENU) {
    if (isMenuGroup(item)) {
      const children = item.children.filter((child) => granted.has(child.permission));
      if (children.length > 0) visible.push({ ...item, children });
    } else if (granted.has(item.permission)) {
      visible.push(item);
    }
  }
  return visible;
};

/** The hrefs of every page in the visible menu, in navigation order. */
export const visibleHrefsFor = (
  permissions: readonly string[] | null | undefined
): string[] =>
  visibleMenuFor(permissions).flatMap((item) =>
    isMenuGroup(item) ? item.children.map((child) => child.href) : [item.href]
  );

/** Every page in the menu, visible or not — the full catalogue. */
export const allMenuLeaves = (): MenuLeaf[] =>
  ADMIN_MENU.flatMap((item) => (isMenuGroup(item) ? item.children : [item]));