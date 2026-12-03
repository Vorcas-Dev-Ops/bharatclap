import { AdminPermission } from '../types/permissions';

export const RolePermissionsMap: Record<string, AdminPermission[]> = {
  super_admin: Object.values(AdminPermission),
  operations_admin: [
    AdminPermission.DASHBOARD_VIEW,
    AdminPermission.CHART_VIEW,
    AdminPermission.SEARCH_VIEW,
    AdminPermission.CUSTOMER_VIEW,
    AdminPermission.PROVIDER_VIEW,
    AdminPermission.PROVIDER_KYC_APPROVE,
    AdminPermission.NOC_VIEW,
    AdminPermission.CHAT_VIEW,
    AdminPermission.CHAT_INTERVENE,
    AdminPermission.AUDIT_VIEW,
  ],
  finance_admin: [
    AdminPermission.DASHBOARD_VIEW,
    AdminPermission.CHART_VIEW,
    AdminPermission.SEARCH_VIEW,
    AdminPermission.FINANCE_VIEW,
    AdminPermission.FINANCE_SETTLEMENT,
    AdminPermission.FINANCE_REFUND,
    AdminPermission.REPORT_EXPORT,
    AdminPermission.AUDIT_VIEW,
    // Finance & Revenue READ keys. Mirrors the canonical `finance` resource
    // (minus invoice_generate, a write). super_admin gets all via Object.values.
    AdminPermission.FINANCE_OVERVIEW_VIEW,
    AdminPermission.FINANCE_REVENUE_VIEW,
    AdminPermission.FINANCE_PROVIDER_EARNINGS_VIEW,
    AdminPermission.FINANCE_TAX_VIEW,
    AdminPermission.FINANCE_TRANSACTIONS_VIEW,
    AdminPermission.FINANCE_INVOICES_VIEW,
    AdminPermission.FINANCE_RECONCILIATION_VIEW,
  ],
  support_admin: [
    AdminPermission.DASHBOARD_VIEW,
    AdminPermission.SEARCH_VIEW,
    AdminPermission.CUSTOMER_VIEW,
    AdminPermission.PROVIDER_VIEW,
    AdminPermission.NOC_VIEW,
    AdminPermission.CHAT_VIEW,
    AdminPermission.AUDIT_VIEW,
  ],
};

