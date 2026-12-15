// Shared helpers for the Admin Finance & Revenue section (Phase 1).
//
// Money discipline: every financial TOTAL is computed on the backend and arrives
// here as a decimal STRING (canonical NUMERIC). React only ever FORMATS a single
// already-computed value for display — it never sums rows or recomputes a total
// (plan Step 3: "totals are never recalculated independently in React"). The one
// place we add is a presentational percentage, never a currency total.

import { NUMBER_MONEY } from './format';

export type FinancePreset =
  | 'today'
  | 'yesterday'
  | 'week'
  | 'month'
  | 'prev_month'
  | 'fy'
  | 'custom';

export interface FinanceDateFilter {
  preset: FinancePreset;
  from?: string; // YYYY-MM-DD (custom only)
  to?: string; // YYYY-MM-DD (custom only)
  tz: string;
}

export const DEFAULT_DATE_FILTER: FinanceDateFilter = {
  preset: 'month',
  tz: 'Asia/Kolkata',
};

export const PRESET_LABELS: Record<FinancePreset, string> = {
  today: 'Today',
  yesterday: 'Yesterday',
  week: 'This Week',
  month: 'This Month',
  prev_month: 'Previous Month',
  fy: 'Financial Year',
  custom: 'Custom Range',
};

// Convert a filter into the query string the BFF `resolveFinanceDateRange`
// understands. `custom` requires explicit from/to; if absent the BFF falls back
// to the current month, so we only send from/to for the custom preset.
export function toQueryParams(f: FinanceDateFilter): Record<string, string> {
  const params: Record<string, string> = { preset: f.preset, tz: f.tz };
  if (f.preset === 'custom') {
    if (f.from) params.from = f.from;
    if (f.to) params.to = f.to;
  }
  return params;
}

// Format a decimal-string money amount as INR. A `null`/`undefined`/empty value
// means the metric is UNAVAILABLE (a missing source), rendered as the plan's
// "Not calculated" rather than a fabricated ₹0. A real string "0.00" still shows
// ₹0.00 because the source genuinely reported zero.
const inr = new Intl.NumberFormat('en-IN', NUMBER_MONEY);

export function formatMoney(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return 'Not calculated';
  const num = typeof value === 'string' ? Number(value) : value;
  if (Number.isNaN(num)) return 'Not calculated';
  return `₹${inr.format(num)}`;
}

// Whole-number formatting for counts (bookings, payouts, etc.).
export function formatCount(value: number | null | undefined): string {
  if (value === null || value === undefined) return 'Not calculated';
  return new Intl.NumberFormat('en-IN').format(value);
}

// A metric that is explicitly unavailable (source missing) is never coerced to a
// zero — this predicate lets cards show the "unavailable" state distinctly.
export function isUnavailable(value: string | number | null | undefined): boolean {
  return value === null || value === undefined;
}

// ── Access gating (display only; the server enforces the real permission) ──────
//
// The frontend does NOT keep a copy of the role matrix. The admin BFF gates
// every one of these sections behind its own PascalCase permission key, and
// the server resolves the permissions this admin holds (GET /api/users/me →
// effective_permissions) from the canonical matrix in @bharatclap/shared. The
// section → key map below therefore names the SAME key the API checks, so the
// gate can never drift from it. An absent list denies every section.
export type FinanceSection =
  | 'overview'
  | 'revenue'
  | 'provider_earnings'
  | 'categories'
  | 'transactions';

/** The admin-service (BFF) permission that guards each finance section. */
export const FINANCE_SECTION_PERMISSION: Record<FinanceSection, string> = {
  overview: 'FINANCE_OVERVIEW_VIEW',
  revenue: 'FINANCE_REVENUE_VIEW',
  provider_earnings: 'FINANCE_PROVIDER_EARNINGS_VIEW',
  categories: 'FINANCE_REVENUE_VIEW',
  transactions: 'FINANCE_TRANSACTIONS_VIEW',
};

export function canViewFinanceSection(
  effectivePermissions: string[] | undefined | null,
  section: FinanceSection
): boolean {
  if (!Array.isArray(effectivePermissions)) return false; // unknown admin → deny
  return effectivePermissions.includes(FINANCE_SECTION_PERMISSION[section]);
}

// ── BFF response shapes (mirror admin-service FinanceOverviewService) ──────────
export interface RevenueResponse {
  period: { from: string; to: string; tz: string; preset: string };
  dateBasis: { revenue: string; collections: string; refunds: string };
  revenue: {
    recognizedRevenue: string | null;
    platformFeeRevenue: string | null;
    commissionRevenue: string | null;
    grossServiceValue: string | null;
    customerPayable: string | null;
    bookingCount: number | null;
    monthly: Array<Record<string, any>> | null;
  };
  liabilities: { gstTotal: string; tds: string; tcs: string } | null;
  collections: {
    capturedCollections: string | null;
    capturedCount: number | null;
    netCollected: string | null;
  };
  refunds: {
    completed: { count: number; amount: string } | null;
    pending: { count: number; amount: string } | null;
  };
  profit: {
    value: string | null;
    fullyCalculated: boolean;
    gatewayFeeExpense: { amount: string | null; available: boolean } | null;
    note: string;
  };
  sources: { bookingRevenue: boolean; paymentCollections: boolean; refunds: boolean };
}

export interface ProviderEarningsResponse {
  period: { from: string; to: string; tz: string; preset: string };
  dateBasis: any;
  data: {
    settlementCount: number;
    grossServiceValue: string;
    commission: string;
    gstOnCommission: string;
    tds: string;
    tcs: string;
    refundAdjustment: string;
    netPayableOwed: string;
    paid: string;
    pendingPayout: string;
    payoutStatus: Record<string, number>;
  } | null;
  sources: { providerEarnings: boolean };
}

export interface CategoriesResponse {
  period: { from: string; to: string; tz: string; preset: string };
  dateBasis: string;
  catalogAvailable: boolean;
  unclassifiedCount: number;
  categories: Array<{
    categoryId: string | null;
    categoryName: string;
    bookingCount: number;
    recognizedRevenue: string;
    platformFeeRevenue: string;
    commissionRevenue: string;
    gstTotal: string;
    tds: string;
    tcs: string;
    grossServiceValue: string;
    customerPayable: string;
    providerNet: string;
  }> | null;
  sources: { bookingCategory: boolean; catalog: boolean };
}

export interface TransactionsResponse {
  period: { from: string; to: string; tz: string; preset: string };
  dateBasis: string;
  rows: Array<Record<string, any>> | null;
  pagination: { page: number; limit: number; total: number; pages: number };
  captureAvailable: boolean;
  refundAvailable: boolean;
  sources: { bookingTransactions: boolean; paymentCapture: boolean; refunds: boolean };
}

export interface OverviewResponse {
  period: RevenueResponse['period'];
  dateBasis: RevenueResponse['dateBasis'];
  cards: Record<string, any>;
  revenue: RevenueResponse;
  provider: ProviderEarningsResponse;
  categories: CategoriesResponse & { topCategories: Array<{ categoryName: string; recognizedRevenue: string }> };
  sources: Record<string, boolean>;
  generatedAt: string;
}

// Finance exports use the same rows rendered on screen and the shared CSV
// serializer, which escapes cells and neutralizes spreadsheet formulas.
export { downloadCsv } from './csv';
