export enum AdminPermission {
  DASHBOARD_VIEW = 'DASHBOARD_VIEW',
  CHART_VIEW = 'CHART_VIEW',
  SEARCH_VIEW = 'SEARCH_VIEW',
  CUSTOMER_VIEW = 'CUSTOMER_VIEW',
  CUSTOMER_EDIT = 'CUSTOMER_EDIT',
  CUSTOMER_DELETE = 'CUSTOMER_DELETE',
  PROVIDER_VIEW = 'PROVIDER_VIEW',
  PROVIDER_KYC_APPROVE = 'PROVIDER_KYC_APPROVE',
  FINANCE_VIEW = 'FINANCE_VIEW',
  FINANCE_SETTLEMENT = 'FINANCE_SETTLEMENT',
  FINANCE_REFUND = 'FINANCE_REFUND',
  // Granular Finance & Revenue read keys (Phase 1). Each maps to one canonical
  // `finance:<action>` cell in shared PERMISSION_MATRIX and gates its own
  // endpoint — never a broad finance-view catch-all. Read-only keys are strictly
  // separate from FINANCE_SETTLEMENT (payout execution) and SETTINGS_EDIT
  // (config writes). FINANCE_INVOICE_GENERATE is a Phase-3 write, held only by
  // the super_admin ceiling.
  FINANCE_OVERVIEW_VIEW = 'FINANCE_OVERVIEW_VIEW',
  FINANCE_REVENUE_VIEW = 'FINANCE_REVENUE_VIEW',
  FINANCE_PROVIDER_EARNINGS_VIEW = 'FINANCE_PROVIDER_EARNINGS_VIEW',
  FINANCE_TAX_VIEW = 'FINANCE_TAX_VIEW',
  FINANCE_TRANSACTIONS_VIEW = 'FINANCE_TRANSACTIONS_VIEW',
  FINANCE_INVOICES_VIEW = 'FINANCE_INVOICES_VIEW',
  FINANCE_INVOICE_GENERATE = 'FINANCE_INVOICE_GENERATE',
  FINANCE_RECONCILIATION_VIEW = 'FINANCE_RECONCILIATION_VIEW',
  CHAT_VIEW = 'CHAT_VIEW',
  CHAT_INTERVENE = 'CHAT_INTERVENE',
  CHAT_MODERATE = 'CHAT_MODERATE',
  CHAT_EXPORT = 'CHAT_EXPORT',
  NOC_VIEW = 'NOC_VIEW',
  NOC_MAINTENANCE = 'NOC_MAINTENANCE',
  REPORT_EXPORT = 'REPORT_EXPORT',
  SETTINGS_EDIT = 'SETTINGS_EDIT',
  FEATURE_FLAG_EDIT = 'FEATURE_FLAG_EDIT',
  AUDIT_VIEW = 'AUDIT_VIEW',
}

/**
 * Canonical dotted-grant map (Mandatory Correction C / gap G2).
 *
 * The `shared` PERMISSION_MATRIX is the single source of truth for admin
 * authorization and stores per-admin grants as `resource:action` (e.g.
 * `finance:revenue_view`). booking/provider/payment/refund re-derive access
 * through `hasAdminPermission` with that dotted vocabulary. admin-service's
 * own guard keys off the PascalCase `AdminPermission` enum, so a stored
 * DOTTED grant would never equal the enum value and a legitimately-granted
 * finance admin could be denied (a latent 403).
 *
 * This map gives the granular Finance & Revenue READ keys their canonical
 * dotted equivalent so `requirePermission` accepts either spelling. It is
 * intentionally scoped to the `finance` resource only — every other admin
 * capability is ceiling-derived from the role with no dotted override today.
 * A parity test asserts these entries stay aligned with `shared` so the two
 * vocabularies cannot drift.
 */
export const ADMIN_PERMISSION_CANONICAL_GRANT: Partial<Record<AdminPermission, string>> = {
  [AdminPermission.FINANCE_OVERVIEW_VIEW]: 'finance:overview_view',
  [AdminPermission.FINANCE_REVENUE_VIEW]: 'finance:revenue_view',
  [AdminPermission.FINANCE_PROVIDER_EARNINGS_VIEW]: 'finance:provider_earnings_view',
  [AdminPermission.FINANCE_TAX_VIEW]: 'finance:tax_view',
  [AdminPermission.FINANCE_TRANSACTIONS_VIEW]: 'finance:transactions_view',
  [AdminPermission.FINANCE_INVOICES_VIEW]: 'finance:invoices_view',
  [AdminPermission.FINANCE_RECONCILIATION_VIEW]: 'finance:reconciliation_view',
};
