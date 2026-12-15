"use client";

import React from 'react';
import FinanceTransactions from '@/components/admin/finance/FinanceTransactions';

/**
 * The per-booking financial ledger (gross, fee, commission, GST, provider net,
 * capture and refund state composed across the booking, payment and refund
 * services).
 *
 * It used to render `TransactionExplorer`, an orphan shell whose transaction
 * array was hard-coded to `[]` — a "17-field ledger" that could never show a
 * row. The real view, `FinanceTransactions`, was already written against the
 * guarded BFF endpoint `/v1/admin/finance/transactions`
 * (`FINANCE_TRANSACTIONS_VIEW`) but was not mounted anywhere, so it was dead
 * code. This page now mounts it and the empty shell is gone.
 *
 * The page stays a DEEP LINK rather than a menu entry: the Finance group in
 * the sidebar already carries the Finance Dashboard, which is the surface the
 * admins are meant to start from.
 */
export default function TransactionsPage() {
  return <FinanceTransactions />;
}