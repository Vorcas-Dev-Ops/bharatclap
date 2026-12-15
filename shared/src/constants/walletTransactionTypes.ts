import { sqlStringList } from '../utils/sqlList';

/**
 * Canonical `provider.wallet_transactions.type` vocabulary.
 *
 * The type decides the sign of a ledger entry, so the credit list is stated
 * once: the wallet repository, the ledger service, the reconciliation query
 * and the audit report each used to spell it out.
 */

/** Transaction types that add to the provider's wallet balance. */
export const WALLET_CREDIT_TYPES = [
  'recharge',
  'refund',
  'credit',
  'initial_credit',
  'release',
] as const;

/** Transaction types that take money out of the provider's wallet. */
export const WALLET_DEBIT_TYPES = [
  'deduction',
  'debit',
  'hold',
  'penalty',
  'adjustment',
] as const;

/**
 * The debit types the audit report reconciles against. 'hold' and 'penalty'
 * are absent on purpose: they are earmarks, not settled debits.
 */
export const WALLET_AUDIT_DEBIT_TYPES = ['deduction', 'debit', 'adjustment'] as const;

/**
 * True when the transaction type adds to the wallet balance.
 *
 * The comparison is exact — the stored type is already lower case — so a
 * caller cannot widen the set by passing a differently-cased value.
 */
export const isWalletCreditType = (type?: string | null): boolean =>
  !!type && (WALLET_CREDIT_TYPES as readonly string[]).includes(type);

/** True when the transaction type takes money out of the wallet balance. */
export const isWalletDebitType = (type?: string | null): boolean =>
  !!type && (WALLET_DEBIT_TYPES as readonly string[]).includes(type);

/** Render the credit types as a SQL `IN (...)` literal. */
export const sqlWalletCreditTypeList = (): string => sqlStringList(WALLET_CREDIT_TYPES);