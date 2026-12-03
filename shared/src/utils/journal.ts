/**
 * Runtime double-entry journal posting.
 *
 * The accounting schema (migration 005b) has always enforced balance with a
 * deferred constraint trigger, but nothing ever wrote to it — reconciliation
 * read an empty book. This module is the single writer used by payment- and
 * provider-service.
 *
 * Rules enforced here:
 *   - one business event = one deterministic `transactionId` (idempotent)
 *   - every entry balances exactly, in paise
 *   - unknown account codes fail loudly (no silent default account)
 *   - corrections are reversal entries (`reversesEntryId`), never edits —
 *     migration 052 installs immutability triggers on both tables
 *
 * Callers must post inside the same transaction as the business write when the
 * write is local, and from an outbox row when it is not (RazorpayX payout).
 */
import type { PoolClient } from 'pg';

export type AccountCode =
  | 'GATEWAY_CLEARING'
  | 'PLATFORM_BANK'
  | 'PARTNER_PAYABLE'
  | 'PARTNER_RECEIVABLE'
  | 'CUSTOMER_PAYMENT_LIAB'
  | 'COMMISSION_REVENUE'
  | 'PLATFORM_FEE_REVENUE'
  | 'PLATFORM_INCOME_CLEARING'
  | 'GST_ON_COMMISSION'
  | 'TDS_PAYABLE'
  | 'TCS_PAYABLE'
  | 'SERVICE_GST_PAYABLE'
  | 'GATEWAY_FEE_EXPENSE';

export interface JournalLeg {
  account: AccountCode | string;
  debit?: number;
  credit?: number;
}

export interface PostJournalArgs {
  client: PoolClient;
  /** Deterministic, unique per business event. Re-posting is a no-op. */
  transactionId: string;
  referenceType: string;
  referenceId: string;
  description: string;
  legs: JournalLeg[];
  providerId?: string | null;
  bookingId?: string | null;
  settlementId?: string | null;
  postedBy?: string;
  sourceService?: string;
  reversesEntryId?: string | null;
}

export interface PostJournalResult {
  posted: boolean;
  entryId: string | null;
  reason?: string;
}

const toPaise = (rupees: number): number => Math.round((Number(rupees) || 0) * 100);
const fromPaise = (paise: number): number => Math.round(paise) / 100;

/** Only positive legs are persisted — the schema requires exactly one side > 0. */
const normaliseLegs = (legs: JournalLeg[]): Array<{ account: string; debit: number; credit: number }> => {
  const out: Array<{ account: string; debit: number; credit: number }> = [];
  for (const leg of legs) {
    const debitPaise = toPaise(leg.debit || 0);
    const creditPaise = toPaise(leg.credit || 0);
    if (debitPaise < 0 || creditPaise < 0) {
      throw new Error(`JOURNAL_INVALID_LEG: negative amount on ${leg.account}`);
    }
    if (debitPaise > 0 && creditPaise > 0) {
      throw new Error(`JOURNAL_INVALID_LEG: both sides set on ${leg.account}`);
    }
    if (debitPaise === 0 && creditPaise === 0) continue; // drop zero legs
    out.push({ account: leg.account, debit: fromPaise(debitPaise), credit: fromPaise(creditPaise) });
  }
  return out;
};

/**
 * Post a balanced journal entry. Safe to call twice with the same
 * `transactionId`: the second call returns `{ posted: false }`.
 */
export const postJournalEntry = async (args: PostJournalArgs): Promise<PostJournalResult> => {
  const legs = normaliseLegs(args.legs);
  if (legs.length < 2) {
    throw new Error(`JOURNAL_UNBALANCED: entry ${args.transactionId} needs at least two legs`);
  }

  const debitPaise = legs.reduce((sum, l) => sum + toPaise(l.debit), 0);
  const creditPaise = legs.reduce((sum, l) => sum + toPaise(l.credit), 0);
  if (debitPaise !== creditPaise) {
    throw new Error(
      `JOURNAL_UNBALANCED: entry ${args.transactionId} debit=${fromPaise(debitPaise)} credit=${fromPaise(creditPaise)}`
    );
  }

  const codes = [...new Set(legs.map((l) => l.account))];
  const accountsRes = await args.client.query(
    `SELECT code, id FROM accounting.chart_of_accounts WHERE code = ANY($1::text[]) AND is_active = TRUE`,
    [codes]
  );
  const accountIds = new Map<string, string>(accountsRes.rows.map((r: any) => [String(r.code), String(r.id)]));
  const missing = codes.filter((c) => !accountIds.has(c));
  if (missing.length > 0) {
    throw new Error(`JOURNAL_UNKNOWN_ACCOUNT: ${missing.join(', ')}`);
  }

  const entryRes = await args.client.query(
    `INSERT INTO accounting.journal_entries (
        transaction_id, idempotency_key, reference_type, reference_id, description,
        posted_by, provider_id, booking_id, settlement_id, source_service, reverses_entry_id
     ) VALUES ($1, $1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (transaction_id) DO NOTHING
     RETURNING id`,
    [
      args.transactionId,
      args.referenceType,
      args.referenceId,
      args.description,
      args.postedBy || 'system',
      args.providerId || null,
      args.bookingId || null,
      args.settlementId || null,
      args.sourceService || 'unknown',
      args.reversesEntryId || null,
    ]
  );

  if (entryRes.rowCount === 0) {
    const existing = await args.client.query(
      `SELECT id FROM accounting.journal_entries WHERE transaction_id = $1`,
      [args.transactionId]
    );
    return { posted: false, entryId: existing.rows[0] ? String(existing.rows[0].id) : null, reason: 'ALREADY_POSTED' };
  }

  const entryId = String(entryRes.rows[0].id);
  for (const leg of legs) {
    await args.client.query(
      `INSERT INTO accounting.journal_lines (journal_entry_id, account_id, debit, credit)
       VALUES ($1, $2, $3, $4)`,
      [entryId, accountIds.get(leg.account), leg.debit, leg.credit]
    );
  }

  return { posted: true, entryId };
};

/**
 * Reverse a previously posted entry. Builds the mirror legs and points back at
 * the original — the original row is never touched.
 */
export const postReversal = async (
  args: Omit<PostJournalArgs, 'legs'> & { originalTransactionId: string }
): Promise<PostJournalResult> => {
  const originalRes = await args.client.query(
    `SELECT je.id, jl.debit, jl.credit, coa.code
     FROM accounting.journal_entries je
     JOIN accounting.journal_lines jl ON jl.journal_entry_id = je.id
     JOIN accounting.chart_of_accounts coa ON coa.id = jl.account_id
     WHERE je.transaction_id = $1`,
    [args.originalTransactionId]
  );

  if (originalRes.rowCount === 0) {
    return { posted: false, entryId: null, reason: 'ORIGINAL_NOT_FOUND' };
  }

  const legs: JournalLeg[] = originalRes.rows.map((row: any) => ({
    account: String(row.code),
    debit: Number(row.credit),
    credit: Number(row.debit),
  }));

  return postJournalEntry({ ...args, legs, reversesEntryId: String(originalRes.rows[0].id) });
};

// ── Canonical event postings ────────────────────────────────────────────────
// Each helper maps one business event to its legs. They are the only places
// that decide account mapping, so payment-service and provider-service cannot
// drift apart.

/** Customer money reached the gateway (prepaid). */
export const postPaymentCaptured = (params: {
  client: PoolClient;
  paymentId: string;
  bookingId?: string | null;
  amount: number;
  sourceService?: string;
}) =>
  postJournalEntry({
    client: params.client,
    transactionId: `payment.captured:${params.paymentId}`,
    referenceType: 'PAYMENT_CAPTURED',
    referenceId: params.paymentId,
    description: 'Customer online payment captured',
    bookingId: params.bookingId || null,
    sourceService: params.sourceService || 'payment-service',
    legs: [
      { account: 'GATEWAY_CLEARING', debit: params.amount },
      { account: 'CUSTOMER_PAYMENT_LIAB', credit: params.amount },
    ],
  });

/**
 * Settlement accrual for platform-received money: the partner becomes payable
 * for their net, the platform's retained share parks in income clearing until
 * monthly classification splits commission / GST / fees.
 */
export const postSettlementOnline = (params: {
  client: PoolClient;
  settlementId: string;
  bookingId?: string | null;
  providerId?: string | null;
  /** What the customer actually paid the platform (service + GST + fee). */
  customerPaidAmount: number;
  netPayable: number;
  sourceService?: string;
}) => {
  const platformShare = Math.max(0, toPaise(params.customerPaidAmount) - toPaise(params.netPayable)) / 100;
  return postJournalEntry({
    client: params.client,
    transactionId: `settlement.accrued:${params.settlementId}`,
    referenceType: 'SETTLEMENT_ACCRUED',
    referenceId: params.settlementId,
    description: 'Partner payable created for platform-received payment',
    settlementId: params.settlementId,
    bookingId: params.bookingId || null,
    providerId: params.providerId || null,
    sourceService: params.sourceService || 'provider-service',
    legs: [
      { account: 'CUSTOMER_PAYMENT_LIAB', debit: params.netPayable },
      { account: 'PARTNER_PAYABLE', credit: params.netPayable },
      ...(platformShare > 0
        ? [
            { account: 'CUSTOMER_PAYMENT_LIAB' as const, debit: platformShare },
            { account: 'PLATFORM_INCOME_CLEARING' as const, credit: platformShare },
          ]
        : []),
    ],
  });
};

/**
 * Settlement accrual for partner-collected money (cash or UPI paid straight to
 * the partner): the platform holds a receivable, never a payable.
 */
export const postSettlementReceivable = (params: {
  client: PoolClient;
  settlementId: string;
  bookingId?: string | null;
  providerId?: string | null;
  receivableAmount: number;
  sourceService?: string;
}) =>
  postJournalEntry({
    client: params.client,
    transactionId: `settlement.receivable:${params.settlementId}`,
    referenceType: 'SETTLEMENT_RECEIVABLE',
    referenceId: params.settlementId,
    description: 'Commission receivable created for partner-collected payment',
    settlementId: params.settlementId,
    bookingId: params.bookingId || null,
    providerId: params.providerId || null,
    sourceService: params.sourceService || 'provider-service',
    legs: [
      { account: 'PARTNER_RECEIVABLE', debit: params.receivableAmount },
      { account: 'PLATFORM_INCOME_CLEARING', credit: params.receivableAmount },
    ],
  });

/** Bank transfer left the platform account. */
export const postPayoutPaid = (params: {
  client: PoolClient;
  settlementId: string;
  providerId?: string | null;
  paidAmount: number;
  codOffset?: number;
  sourceService?: string;
  /**
   * Overrides the idempotency key of the entry.
   *
   * The default key is one entry per settlement, because the payout idempotency
   * key guarantees a single transfer. A settlement that was paid, reversed and
   * paid again needs a SECOND entry: the original entry is immutable and the
   * reversal is a separate mirror entry, so the re-payment must not collide
   * with the original key (that would silently book nothing).
   */
  transactionId?: string;
}) => {
  const offset = Math.max(0, params.codOffset || 0);
  return postJournalEntry({
    client: params.client,
    // One entry per settlement: the payout idempotency key already guarantees a
    // single transfer, so a replayed state transition must not add a second one.
    transactionId: params.transactionId || `payout.paid:${params.settlementId}`,
    referenceType: 'PAYOUT_PAID',
    referenceId: params.settlementId,
    description: 'Partner payout settled',
    settlementId: params.settlementId,
    providerId: params.providerId || null,
    sourceService: params.sourceService || 'provider-service',
    legs: [
      { account: 'PARTNER_PAYABLE', debit: params.paidAmount },
      { account: 'PLATFORM_BANK', credit: params.paidAmount },
      // COD/UPI dues netted against this payout clear both sides without cash.
      ...(offset > 0
        ? [
            { account: 'PARTNER_PAYABLE' as const, debit: offset },
            { account: 'PARTNER_RECEIVABLE' as const, credit: offset },
          ]
        : []),
    ],
  });
};

/** Partner deposited / remitted collected cash into the platform account. */
export const postRemittanceVerified = (params: {
  client: PoolClient;
  remittanceId: string;
  providerId?: string | null;
  amount: number;
  sourceService?: string;
}) =>
  postJournalEntry({
    client: params.client,
    transactionId: `remittance.verified:${params.remittanceId}`,
    referenceType: 'REMITTANCE_VERIFIED',
    referenceId: params.remittanceId,
    description: 'Partner cash/UPI remittance verified against bank/wallet credit',
    providerId: params.providerId || null,
    sourceService: params.sourceService || 'payment-service',
    legs: [
      { account: 'PLATFORM_BANK', debit: params.amount },
      { account: 'PARTNER_RECEIVABLE', credit: params.amount },
    ],
  });

/** Customer refund after the money was captured. */
export const postRefundIssued = (params: {
  client: PoolClient;
  refundId: string;
  bookingId?: string | null;
  amount: number;
  sourceService?: string;
}) =>
  postJournalEntry({
    client: params.client,
    transactionId: `refund.issued:${params.refundId}`,
    referenceType: 'REFUND_ISSUED',
    referenceId: params.refundId,
    description: 'Customer refund issued',
    bookingId: params.bookingId || null,
    sourceService: params.sourceService || 'payment-service',
    legs: [
      { account: 'CUSTOMER_PAYMENT_LIAB', debit: params.amount },
      { account: 'GATEWAY_CLEARING', credit: params.amount },
    ],
  });
