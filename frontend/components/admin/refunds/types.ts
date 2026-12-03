// Shared tab keys for the consolidated Refunds page (/admin/refunds?tab=...).
// The removed sub-routes (/admin/refunds/pending etc.) redirect into these.
export type RefundsTabKey = 'overview' | 'pending' | 'disputes' | 'policies' | 'audit';

export const REFUNDS_TABS: { key: RefundsTabKey; label: string }[] = [
  { key: 'overview', label: 'Overview' },
  { key: 'pending', label: 'Pending Approval' },
  { key: 'disputes', label: 'Disputes' },
  { key: 'policies', label: 'Policies' },
  { key: 'audit', label: 'Audit Logs' },
];

export function isRefundsTabKey(value: string): value is RefundsTabKey {
  return REFUNDS_TABS.some(t => t.key === value);
}
