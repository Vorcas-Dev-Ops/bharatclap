import { Request, Response } from 'express';
import { Money, encrypt, calculateSettlement, TaxRegime, postSettlementOnline, postSettlementReceivable } from '@bharatclap/shared';
import { AuthRequest } from '../../middleware/authMiddleware';
import { getDb } from '../../config/db';
import { ProviderRepository } from '../../repositories/providerRepository';
import { SettlementRepository } from '../../repositories/settlementRepository';
import { recordWalletChangeAndAudit } from '../../services/walletLedgerService';
import { getUsersBatch, sendProviderNotification } from '../../utils/internalApi';
import { razorpayXService } from '../../services/razorpayXService';
import { batchProcessSettlements, processSingleSettlementPayout } from '../../services/batchSettlementProcessor';
import {
  countSettlementReversals,
  restoreReversedSettlementClawback,
} from '../../services/payoutReversalRecovery';
import { evaluateProviderCodState, readCodEnforcementConfig } from '../../utils/codEnforcement';
import { resolveSettlementType, settlementStatusFor, isPartnerCollected } from '../../utils/settlementType';
import {
  createRazorpayClient,
  getRazorpayCredentials,
  ProviderPaymentVerificationError,
  verifyCheckoutPayment,
} from '../../services/providerPaymentVerification';

const respondPaymentError = (res: Response, error: any): void => {
  if (error instanceof ProviderPaymentVerificationError) {
    res.status(error.statusCode).json({ success: false, code: error.code, message: error.message });
    return;
  }

  console.error('[COD-REMIT] Payment error:', error);
  res.status(500).json({ success: false, message: 'COD payment processing failed' });
};

// @desc    Internal API to create provider settlement upon job completion
// @route   POST /api/providers/internal/settlements/create
// @access  Internal
export const createInternalSettlement = async (req: Request, res: Response): Promise<void> => {
  let idempotencyConflict = false;
  try {
    const db = getDb();
    const { provider_id, booking_id, booking_display_id, payment_type, payable_amount, commission_percentage, service_name, variant_name, collection_id } = req.body;

    // Settlements are only ever online (platform holds funds) or partner-collected
    // (cod | provider_upi -> receivable). An unknown value must never fall back to online.
    let settlementType;
    try {
      settlementType = resolveSettlementType(payment_type);
    } catch (typeErr: any) {
      res.status(400).json({ message: typeErr.message });
      return;
    }

    // 1. Check if duplicate settlement exists
    const duplicateRes = await db.query(
      `SELECT * FROM provider.provider_settlements WHERE booking_id::text = $1 LIMIT 1`,
      [String(booking_id)]
    );
    if (duplicateRes.rows.length > 0) {
      let existing = duplicateRes.rows[0];
      // The settlement may have been created before the canonical collection was
      // known (booking-service's completion outbox). Link it now so remittance
      // verification can find it, then hand it back for the caller to continue.
      if (collection_id && !existing.collection_id) {
        try {
          const linked = await db.query(
            `UPDATE provider.provider_settlements
                SET collection_id = $1, updated_at = NOW()
              WHERE id = $2 AND collection_id IS NULL
              RETURNING *`,
            [collection_id, existing.id]
          );
          if (linked.rows[0]) existing = linked.rows[0];
        } catch (_) {}
      }
      res.status(409).json({
        message: 'Settlement already exists for this booking',
        settlement: existing,
      });
      return;
    }

    // 2. Multi-stage provider lookup: matches id, user_id, or provider_code
    const providerIdStr = String(provider_id || '').trim();
    let provider = await ProviderRepository.findById(providerIdStr);
    if (!provider) {
      provider = await ProviderRepository.findByUserId(providerIdStr);
    }
    if (!provider) {
      provider = await ProviderRepository.findByProviderCode(providerIdStr);
    }

    if (!provider) {
      res.status(404).json({ message: `Provider not found for ID/Code: ${provider_id}` });
      return;
    }

    // Load configurable finance rates and hold days
    let cfg: any = {};
    try {
      const cfgRes = await db.query('SELECT settings FROM provider.dispatch_settings LIMIT 1');
      cfg = cfgRes.rows[0]?.settings || {};
    } catch (_) {}

    const holdDays = cfg.settlementHoldDays ?? 3;
    const defaultCommPct = cfg.defaultCommissionPercentage ?? 15;

    // Resolve Provider Tax Profile
    const isPanVerified = Boolean(provider.pan_verified || provider.pan_number);
    const isGstRegistered = Boolean(provider.is_gst_registered || provider.gstin);

    // Resolve Subservice Tax Regime (if provided or looked up from catalog)
    let taxRegime: TaxRegime = (req.body.tax_regime as TaxRegime) || 'SECTION_9_5_ECO';
    if (!req.body.tax_regime && booking_id) {
      try {
        const bRes = await db.query(
          `SELECT ss.tax_regime 
           FROM booking.bookings b
           JOIN catalog.subservices ss ON ss.id = b.subservice_id
           WHERE b.id = $1 LIMIT 1`,
          [booking_id]
        );
        if (bRes.rows[0]?.tax_regime) {
          taxRegime = bRes.rows[0].tax_regime;
        }
      } catch (_) {}
    }

    // Resolve statutory gig worker welfare levy from configured accounting rules (never hardcoded)
    let gigWelfareRule: { state: string; ratePct: number; capAmountPerPayout?: number } | undefined;
    try {
      const levyRes = await db.query(
        `SELECT state, rate_percentage, cap_amount_per_payout
         FROM accounting.gig_welfare_levy_rules
         WHERE lower(effective_range) <= NOW() AND (upper(effective_range) IS NULL OR NOW() < upper(effective_range))
         ORDER BY state
         LIMIT 1`
      );
      const levy = levyRes.rows[0];
      if (levy) {
        gigWelfareRule = {
          state: levy.state,
          ratePct: Number(levy.rate_percentage),
          capAmountPerPayout: levy.cap_amount_per_payout != null ? Number(levy.cap_amount_per_payout) : undefined,
        };
      }
      // No rule configured -> levy skipped. It is a platform expense and never reduces provider net.
    } catch (_) {}

    // Call Authoritative Settlement & Tax Engine
    const commPct = Number(commission_percentage || defaultCommPct);
    const platformFeeIncl = Number(req.body.platform_fee_inclusive ?? 49);
    const calcResult = calculateSettlement({
      grossAmount: Number(payable_amount || 0),
      commissionPercentage: commPct,
      paymentType: settlementType,
      taxRegime,
      platformFeeInclusive: platformFeeIncl,
      provider: {
        isPanVerified,
        isGstRegistered,
        panNumber: provider.pan_number,
      },
      gigWelfareRule,
    });

    const status = settlementStatusFor(settlementType);

    // Insert into provider.provider_settlements (+ receivable, + journal) atomically.
    const client = await db.connect();
    let settlement: any;
    try {
      await client.query('BEGIN');

      const settlementRes = await client.query(
        `INSERT INTO provider.provider_settlements (
           provider_id, booking_id, booking_display_id, service_name, variant_name,
           payment_type, gross_amount, commission_percentage, commission_amount,
           gst_on_commission, tds_amount, tcs_amount, net_payable_amount, cod_due_amount,
           service_gst_amount, platform_fee_base, platform_fee_gst, customer_total_amount,
           status, statutory_rate_snapshot, levy_snapshot, audit_trail, collection_id
         ) VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9,
           $10, $11, $12, $13, $14,
           $15, $16, $17, $18,
           $19, $20::jsonb, $21::jsonb, $22::jsonb, $23
         ) RETURNING *`,
        [
          provider.id,
          booking_id,
          booking_display_id || String(booking_id),
          service_name || '',
          variant_name || '',
          settlementType,
          calcResult.grossAmount,
          commPct,
          calcResult.commissionAmount,
          calcResult.gstOnCommission,
          calcResult.tdsAmount,
          calcResult.tcsAmount,
          calcResult.netPayableToProvider,
          calcResult.codDueAmount,
          calcResult.serviceGstAmount,
          calcResult.platformFeeBase,
          calcResult.platformFeeGst,
          calcResult.customerTotalAmount,
          status,
          JSON.stringify(calcResult.explainability),
          JSON.stringify(calcResult.platformGigLevy || {}),
          JSON.stringify([{
            action: 'SETTLEMENT_CREATED',
            performed_by: 'system',
            timestamp: new Date().toISOString(),
            notes: `Settlement initialized for ${settlementType} (${calcResult.explainability.note}). Net: ₹${calcResult.netPayableToProvider}, COD Due: ₹${calcResult.codDueAmount}`
          }]),
          collection_id || null,
        ]
      );

      settlement = settlementRes.rows[0];
      const cod_due_amount = calcResult.codDueAmount;

      // Partner-collected money (cash or their own UPI) becomes a receivable
      // against the partner, never a payout.
      if (isPartnerCollected(settlementType) && cod_due_amount > 0) {
        await client.query(
          `UPDATE provider.providers
           SET cod_due_balance = cod_due_balance + $1,
               updated_at = NOW()
           WHERE id = $2`,
          [cod_due_amount, provider.id]
        );
      }

      // Double-entry accrual (idempotent on the settlement id).
      if (settlementType === 'online') {
        await postSettlementOnline({
          client,
          settlementId: String(settlement.id),
          bookingId: booking_id ? String(booking_id) : null,
          providerId: String(provider.id),
          customerPaidAmount: Number(calcResult.customerTotalAmount || calcResult.grossAmount),
          netPayable: Number(calcResult.netPayableToProvider),
        });
      } else if (cod_due_amount > 0) {
        await postSettlementReceivable({
          client,
          settlementId: String(settlement.id),
          bookingId: booking_id ? String(booking_id) : null,
          providerId: String(provider.id),
          receivableAmount: Number(cod_due_amount),
        });
      }

      await client.query('COMMIT');
    } catch (txErr: any) {
      await client.query('ROLLBACK').catch(() => {});
      idempotencyConflict = String(txErr?.message || '').includes('ux_settlement_booking');
      throw txErr;
    } finally {
      client.release();
    }

    res.json({ message: 'Settlement created successfully', settlement });
  } catch (error: any) {
    if (String(error?.message || '').includes('UNSUPPORTED_PAYMENT_TYPE')) {
      res.status(400).json({ message: error.message });
      return;
    }
    if (idempotencyConflict) {
      // Same contract as the pre-check above: a replay must be able to read the
      // settlement it collided with.
      let existing: any = null;
      try {
        const existingRes = await getDb().query(
          `SELECT * FROM provider.provider_settlements WHERE booking_id::text = $1 LIMIT 1`,
          [String(req.body?.booking_id)]
        );
        existing = existingRes.rows[0] || null;
      } catch (_) {}
      res.status(409).json({
        message: 'Settlement already exists for this booking',
        settlement: existing,
      });
      return;
    }
    res.status(500).json({ message: error.message });
  }
};

// @desc    Update provider bank account details
// @route   POST /api/providers/bank-details
// @access  Private/Provider
export const updateBankDetails = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const { accountHolderName, accountNumber, ifscCode, bankName } = req.body;
    
    if (!accountHolderName || !accountNumber || !ifscCode || !bankName) {
      res.status(400).json({ message: 'All bank details fields (accountHolderName, accountNumber, ifscCode, bankName) are required' });
      return;
    }

    const cleanAccount = String(accountNumber).trim();
    const cleanIfsc = String(ifscCode).trim().toUpperCase();
    const cleanHolder = String(accountHolderName).trim();
    const cleanBank = String(bankName).trim();

    if (!/^\d{8,18}$/.test(cleanAccount)) {
      res.status(400).json({ message: 'Invalid account number format. Must be between 8 and 18 digits.' });
      return;
    }

    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(cleanIfsc)) {
      res.status(400).json({ message: 'Invalid IFSC code format (e.g. SBIN0001234).' });
      return;
    }

    if (cleanHolder.length < 2 || cleanHolder.length > 100) {
      res.status(400).json({ message: 'Account holder name must be between 2 and 100 characters.' });
      return;
    }

    if (cleanBank.length < 2 || cleanBank.length > 100) {
      res.status(400).json({ message: 'Bank name must be between 2 and 100 characters.' });
      return;
    }

    const provider = await ProviderRepository.findByUserId(String(req.user?.id || req.user?._id));
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }

    // Anti-takeover cooldown: a redirected payout account must not take effect
    // instantly. Identical re-submissions (retrying a failed verification) are
    // always allowed; changing to a DIFFERENT account within the window is not.
    const prevRes = await db.query(
      `SELECT account_holder_name, account_number_last4, ifsc_code, details_changed_at
       FROM provider.provider_bank_details WHERE provider_id = $1`,
      [provider.id]
    );
    const prev = prevRes.rows[0];
    if (prev?.details_changed_at) {
      const accountChanged =
        prev.ifsc_code !== cleanIfsc ||
        prev.account_number_last4 !== cleanAccount.slice(-4) ||
        String(prev.account_holder_name || '').trim().toLowerCase() !== cleanHolder.toLowerCase();
      const cooldownHours = Number(process.env.BANK_CHANGE_COOLDOWN_HOURS || 24);
      const elapsedMs = Date.now() - new Date(prev.details_changed_at).getTime();
      if (accountChanged && elapsedMs < cooldownHours * 3600 * 1000) {
        const waitHrs = Math.ceil((cooldownHours * 3600 * 1000 - elapsedMs) / 3600000);
        res.status(429).json({
          message: `Bank details were changed recently. For payout security you can change them again in ${waitHrs} hour(s), or contact support if this is urgent.`,
        });
        return;
      }
    }

    const bankObj = {
      accountHolderName: cleanHolder,
      accountNumber: cleanAccount,
      ifscCode: cleanIfsc,
      bankName: cleanBank,
      status: 'pending' as const,
    };

    // RazorpayX Onboarding Integration
    let contactId = provider.razorpay_contact_id;
    if (!contactId) {
      const contactRes = await razorpayXService.createContact({ ...provider, bankDetails: bankObj });
      contactId = contactRes.id;
    }

    const fundAccountRes = await razorpayXService.createFundAccount(contactId, bankObj);

    // Persist state even when the penny-drop trigger fails: the recheck job
    // re-triggers validation for UNDER_REVIEW rows without a validation id.
    let validationId: string | null = null;
    let validationQueued = true;
    try {
      const validationRes = await razorpayXService.validateFundAccount(fundAccountRes.id);
      validationId = validationRes?.id || null;
    } catch (valErr: any) {
      validationQueued = false;
      console.error('[BANK_DETAILS] validateFundAccount trigger failed:', valErr?.response?.data || valErr.message);
    }

    // Upsert into provider.provider_bank_details
    const encryptedAccount = cleanAccount ? encrypt(cleanAccount) : null;
    await db.query(
      `INSERT INTO provider.provider_bank_details (
         provider_id, account_holder_name, account_number_last4, account_number_encrypted, ifsc_code, bank_name,
         status, razorpay_validation_id, failure_reason, details_changed_at,
         validation_attempt_count, last_validation_attempt_at, manual_attention_required, manual_attention_reason
       ) VALUES ($1, $2, $3, $4, $5, $6, 'pending', $7, NULL, NOW(), 1, NOW(), FALSE, NULL)
       ON CONFLICT (provider_id) DO UPDATE SET
         account_holder_name = EXCLUDED.account_holder_name,
         account_number_last4 = EXCLUDED.account_number_last4,
         account_number_encrypted = COALESCE(EXCLUDED.account_number_encrypted, provider.provider_bank_details.account_number_encrypted),
         ifsc_code = EXCLUDED.ifsc_code,
         bank_name = EXCLUDED.bank_name,
         status = 'pending',
         razorpay_validation_id = EXCLUDED.razorpay_validation_id,
         failure_reason = NULL,
         details_changed_at = NOW(),
         -- A fresh re-entry restarts the retry ladder: the attempt above is the
         -- first of the new budget, and any earlier escalation is cleared.
         validation_attempt_count = provider.provider_bank_details.validation_attempt_count + 1,
         last_validation_attempt_at = NOW(),
         manual_attention_required = FALSE,
         manual_attention_reason = NULL,
         updated_at = NOW()`,
      [provider.id, cleanHolder, cleanAccount.slice(-4), encryptedAccount, cleanIfsc, cleanBank, validationId]
    );

    await db.query(
      `UPDATE provider.providers
       SET razorpay_contact_id = $1,
           razorpay_fund_account_id = $2,
           razorpay_account_status = 'UNDER_REVIEW',
           updated_at = NOW()
       WHERE id = $3`,
      [contactId, fundAccountRes.id, provider.id]
    );

    // Security notification: the provider must learn about a bank change even
    // if it was made by an attacker who reached their session.
    const bUserId = String((provider as any).user_id || req.user?.id || req.user?._id);
    sendProviderNotification(
      bUserId,
      'Bank details updated',
      validationQueued
        ? 'Your payout bank account was changed and verification has started. We will notify you when it completes. If you did not make this change, contact support immediately.'
        : 'Your payout bank details were saved but verification could not start yet; we will retry automatically. If you did not make this change, contact support immediately.',
      'system_alert',
      { bank_details_changed: true }
    ).catch(err => console.error('[NOTIFICATION] Failed to send bank-change notification:', err));

    res.json({
      message: validationQueued
        ? 'Bank details submitted, verification pending'
        : 'Bank details submitted; verification will be retried automatically',
      status: 'pending',
      razorpay_contact_id: contactId,
      razorpay_fund_account_id: fundAccountRes.id,
      razorpay_validation_id: validationId,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get the provider's own bank verification state (status, failure
//          reason, re-entry cooldown) for the partner app bank screen
// @route   GET /api/providers/bank-details
// @access  Private/Provider
export const getBankDetails = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const provider = await ProviderRepository.findByUserId(String(req.user?.id || req.user?._id));
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }

    const bankRes = await db.query(
      `SELECT account_holder_name, account_number_last4, ifsc_code, bank_name,
              status, failure_reason, verified_at, details_changed_at, updated_at,
              manual_attention_required, manual_attention_reason
       FROM provider.provider_bank_details WHERE provider_id = $1`,
      [provider.id]
    );
    const bank = bankRes.rows[0];

    if (!bank) {
      res.json({ configured: false, status: 'not_configured' });
      return;
    }

    // Mirror the anti-takeover window enforced by updateBankDetails so the app
    // can warn before a re-entry attempt hits a 429.
    const cooldownHours = Number(process.env.BANK_CHANGE_COOLDOWN_HOURS || 24);
    const nextChangeAt = bank.details_changed_at
      ? new Date(new Date(bank.details_changed_at).getTime() + cooldownHours * 3600 * 1000).toISOString()
      : null;

    // What the hold currently costs the provider, so the bank screen can show
    // "re-enter your details" next to real money instead of an abstract status.
    const heldRes = await db.query(
      `SELECT COUNT(*)::int AS cnt,
              COALESCE(SUM(net_payable_amount), 0)::float8 AS amount
       FROM provider.provider_settlements
       WHERE provider_id = $1 AND status = 'ready_for_payout'`,
      [provider.id]
    );

    res.json({
      configured: true,
      status: bank.status || 'pending',
      failureReason: bank.failure_reason || null,
      verifiedAt: bank.verified_at || null,
      nextChangeAt,
      manualAttentionRequired: !!bank.manual_attention_required,
      manualAttentionReason: bank.manual_attention_reason || null,
      heldPayouts: {
        count: Number(heldRes.rows[0]?.cnt) || 0,
        amount: Number(heldRes.rows[0]?.amount) || 0
      },
      account: {
        accountHolderName: bank.account_holder_name,
        accountNumberLast4: bank.account_number_last4,
        ifscCode: bank.ifsc_code,
        bankName: bank.bank_name,
      },
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get provider earnings summary and payout list
// @route   GET /api/providers/earnings-payouts
// @access  Private/Provider
export const getEarningsPayouts = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const provider = await ProviderRepository.findByUserId(String(req.user?.id || req.user?._id));
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }

    const setRes = await db.query(
      `SELECT * FROM provider.provider_settlements
       WHERE provider_id = $1
       ORDER BY created_at DESC`,
      [provider.id]
    );
    const settlements = setRes.rows.map(s => ({
      ...s,
      gross_amount: Number(s.gross_amount),
      commission_amount: Number(s.commission_amount),
      net_payable_amount: Number(s.net_payable_amount),
      cod_due_amount: Number(s.cod_due_amount),
      createdAt: s.created_at,
      updatedAt: s.updated_at
    }));

    const availableEarnings = settlements
      .filter(s => s.status === 'ready_for_payout' && s.payment_type === 'online')
      .reduce((sum, s) => sum + s.net_payable_amount, 0);

    const pendingSettlement = settlements
      .filter(s => s.status === 'pending_hold' && s.payment_type === 'online')
      .reduce((sum, s) => sum + s.net_payable_amount, 0);

    const totalPaid = settlements
      .filter(s => s.status === 'paid' && s.payment_type === 'online')
      .reduce((sum, s) => sum + s.net_payable_amount, 0);

    res.json({
      availableEarnings,
      pendingSettlement,
      totalPaid,
      codDues: provider.cod_due_balance || 0,
      bankStatus: provider.bank_details?.status || 'not_configured',
      settlementHistory: settlements
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Provider monthly earnings aggregates (gross / deductions / net) for the earnings screen chart
// @route   GET /api/providers/earnings/monthly?months=12
// @access  Private/Provider
export const getMonthlyEarnings = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const provider = await ProviderRepository.findByUserId(String(req.user?.id || req.user?._id));
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }

    // Rolling window of whole months (default 12, capped 24) ending at the current month.
    const months = Math.min(Math.max(parseInt(String(req.query.months), 10) || 12, 1), 24);

    const result = await db.query(
      `WITH bounds AS (
         SELECT (date_trunc('month', now()) - make_interval(months => $2)) AS start_m,
                date_trunc('month', now()) AS end_m
       ),
       m AS (
         SELECT generate_series(start_m, end_m, interval '1 month') AS month_start FROM bounds
       ),
       agg AS (
         SELECT date_trunc('month', created_at) AS month_start,
                SUM(gross_amount)::numeric                     AS gross,
                SUM(gross_amount - GREATEST(gross_amount - commission_amount - gst_on_commission - tds_amount - tcs_amount, 0))::numeric AS deductions,
                SUM(GREATEST(gross_amount - commission_amount - gst_on_commission - tds_amount - tcs_amount, 0))::numeric AS net,
                COUNT(*)::int                                  AS orders
         FROM provider.provider_settlements
         WHERE provider_id = $1
         GROUP BY 1
       )
       SELECT to_char(m.month_start, 'YYYY-MM')       AS key,
              to_char(m.month_start, 'Mon YYYY')      AS label,
              COALESCE(agg.gross, 0)::float           AS gross,
              COALESCE(agg.deductions, 0)::float      AS deductions,
              COALESCE(agg.net, 0)::float             AS net,
              COALESCE(agg.orders, 0)::int            AS orders
       FROM m
       LEFT JOIN agg ON agg.month_start = m.month_start
       ORDER BY m.month_start`,
      [provider.id, months - 1]
    );

    const buckets = result.rows.map((r: any) => ({
      key: r.key,
      label: r.label,
      gross: Number(r.gross) || 0,
      deductions: Number(r.deductions) || 0,
      net: Number(r.net) || 0,
      orders: Number(r.orders) || 0,
    }));

    const totals = buckets.reduce(
      (acc: { gross: number; deductions: number; net: number }, b: any) => ({
        gross: acc.gross + b.gross,
        deductions: acc.deductions + b.deductions,
        net: acc.net + b.net,
      }),
      { gross: 0, deductions: 0, net: 0 },
    );

    res.json({ months: buckets, totals });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Remit outstanding COD dues using available wallet balance
// @route   POST /api/providers/wallet/remit-cod
// @access  Private/Provider

/**
 * Consume partner-collected dues (cod / provider_upi) oldest-first against a
 * remittance. Rows are locked so a concurrent payout offset or a second
 * remittance can never consume the same due twice.
 * Returns the unapplied remainder.
 */
const consumePartnerCollectedDues = async (
  client: import('pg').PoolClient,
  providerId: string,
  amount: Money
): Promise<Money> => {
  let remaining = amount;
  if (!remaining.isPositive()) return Money.zero();

  const dueRes = await client.query(
    `SELECT id, cod_due_amount FROM provider.provider_settlements
     WHERE provider_id = $1
       AND payment_type IN ('cod', 'provider_upi')
       AND status = 'cod_pending'
       AND cod_due_amount > 0
     ORDER BY created_at ASC
     FOR UPDATE`,
    [providerId]
  );

  for (const row of dueRes.rows) {
    if (!remaining.isPositive()) break;
    const due = Money.from(row.cod_due_amount).round();
    if (!due.isPositive()) continue;
    if (due.lte(remaining)) {
      remaining = remaining.sub(due);
      await client.query(
        `UPDATE provider.provider_settlements
         SET status = 'cod_settled', cod_due_amount = 0, updated_at = NOW()
         WHERE id = $1`,
        [row.id]
      );
    } else {
      await client.query(
        `UPDATE provider.provider_settlements
         SET cod_due_amount = cod_due_amount - $1, updated_at = NOW()
         WHERE id = $2`,
        [remaining.toPg(), row.id]
      );
      remaining = Money.zero();
    }
  }

  return remaining;
};

const respondCodWalletReplay = (
  res: Response,
  transaction: any,
  providerId: string,
  expectedAmount: Money,
  codDue: Money
): boolean => {
  if (String(transaction.provider_id) !== String(providerId)) {
    res.status(409).json({ message: 'Idempotency key is already bound to another provider' });
    return true;
  }
  if (Money.from(transaction.amount).round().toPg() !== expectedAmount.toPg()) {
    res.status(409).json({ message: 'Idempotency key was already used for a different COD remittance' });
    return true;
  }
  res.json({
    success: true,
    method: 'wallet',
    message: 'COD remittance was already processed',
    walletBalance: Number(transaction.balance_after),
    codDueBalance: codDue.toNumber(),
  });
  return true;
};

const respondCodOrderReplay = (
  res: Response,
  order: any,
  expectedAmount: Money,
  codDue: Money
): boolean => {
  if (Money.from(order.total_amount).round().toPg() !== expectedAmount.toPg()) {
    res.status(409).json({ message: 'Idempotency key was already used for a different COD remittance' });
    return true;
  }
  if (order.status === 'paid') {
    res.json({
      success: true,
      method: 'online',
      message: 'COD remittance payment was already processed',
      codDueBalance: codDue.toNumber(),
    });
    return true;
  }
  if (order.status !== 'pending' || !order.razorpay_order_id) {
    res.status(409).json({ message: 'COD remittance order is not payable' });
    return true;
  }
  if (expectedAmount.gt(codDue)) {
    res.status(409).json({ message: 'COD_REMITTANCE_RACE: dues changed while remitting, please retry' });
    return true;
  }
  const orderAmount = Money.from(order.total_amount).round();
  res.json({
    success: true,
    method: 'online',
    message: 'Razorpay order created for COD remittance online payment',
    razorpayOrder: { id: order.razorpay_order_id, amount: Money.toPaise(orderAmount), currency: 'INR' },
    dbOrderId: order.id,
    key_id: getRazorpayCredentials().keyId,
    amount: orderAmount.toNumber(),
    codDueBalance: codDue.toNumber(),
  });
  return true;
};

export const remitCodDues = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const { amount, paymentMethod } = req.body;

    if (typeof amount !== 'number' || !Number.isFinite(amount)) {
      res.status(400).json({ message: 'Invalid payment amount' });
      return;
    }
    const remitAmount = Money.from(amount).round();
    if (!remitAmount.isPositive() || Money.toPaise(remitAmount) !== amount * 100) {
      res.status(400).json({ message: 'Invalid payment amount' });
      return;
    }

    const method = paymentMethod === undefined ? 'wallet' : String(paymentMethod);
    if (method !== 'wallet' && method !== 'online') {
      res.status(400).json({ message: 'Payment method must be wallet or online' });
      return;
    }

    const rawIdempotencyKey = String(
      req.headers['idempotency-key'] || req.headers['x-idempotency-key'] || req.body?.idempotency_key || ''
    ).trim();
    if (!rawIdempotencyKey || rawIdempotencyKey.length > 200) {
      res.status(400).json({ message: 'A valid Idempotency-Key header is required' });
      return;
    }
    const idempotencyKey = `cod_remittance:${rawIdempotencyKey}`;

    const provider = await ProviderRepository.findByUserId(String(req.user?.id || req.user?._id));
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }

    const stateRes = await db.query(
      `SELECT cod_due_balance FROM provider.providers WHERE id = $1`,
      [provider.id]
    );
    if (!stateRes.rows[0]) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }
    const codDue = Money.from(stateRes.rows[0].cod_due_balance || 0).round();

    // Replay both ledgers before checking current dues. A successful full
    // remittance normally leaves zero due, so due validation must not reject a
    // legitimate retry. The wallet reference is globally unique, so also reject
    // a key that belongs to a different provider.
    const walletReplay = await db.query(
      `SELECT provider_id, amount, balance_after FROM provider.wallet_transactions
       WHERE reference_type = 'cod_remittance' AND reference_id = $1 AND status = 'success'
       LIMIT 1`,
      [idempotencyKey]
    );
    if (walletReplay.rows[0]) {
      respondCodWalletReplay(res, walletReplay.rows[0], provider.id, remitAmount, codDue);
      return;
    }

    const orderReplay = await db.query(
      `SELECT * FROM provider.provider_orders
       WHERE provider_id = $1 AND order_type = 'cod_remittance' AND idempotency_key = $2
       LIMIT 1`,
      [provider.id, idempotencyKey]
    );
    if (orderReplay.rows[0]) {
      respondCodOrderReplay(res, orderReplay.rows[0], remitAmount, codDue);
      return;
    }

    if (!codDue.isPositive()) {
      res.status(400).json({ message: 'NO_COD_DUES', codDueBalance: 0 });
      return;
    }
    if (remitAmount.gt(codDue)) {
      res.status(400).json({
        message: `COD_REMITTANCE_EXCEEDS_DUE: outstanding ${codDue.toDisplay()}, requested ${remitAmount.toDisplay()}`,
        codDueBalance: codDue.toNumber(),
      });
      return;
    }

    if (method === 'wallet') {
      const client = await db.connect();
      try {
        await client.query('BEGIN');
        const currentProviderRes = await client.query(
          `SELECT wallet_balance, reserved_balance, cod_due_balance
           FROM provider.providers WHERE id = $1 FOR UPDATE`,
          [provider.id]
        );
        const currentProvider = currentProviderRes.rows[0];
        if (!currentProvider) {
          await client.query('ROLLBACK');
          res.status(404).json({ message: 'Provider profile not found' });
          return;
        }

        // Recheck under the provider lock to close the race between the fast
        // replay read above and another wallet/online remittance.
        const lockedWalletReplay = await client.query(
          `SELECT provider_id, amount, balance_after FROM provider.wallet_transactions
           WHERE reference_type = 'cod_remittance' AND reference_id = $1 AND status = 'success'
           LIMIT 1`,
          [idempotencyKey]
        );
        const lockedDue = Money.from(currentProvider.cod_due_balance || 0).round();
        if (lockedWalletReplay.rows[0]) {
          await client.query('COMMIT');
          respondCodWalletReplay(res, lockedWalletReplay.rows[0], provider.id, remitAmount, lockedDue);
          return;
        }
        const lockedOrderReplay = await client.query(
          `SELECT * FROM provider.provider_orders
           WHERE provider_id = $1 AND order_type = 'cod_remittance' AND idempotency_key = $2
           LIMIT 1`,
          [provider.id, idempotencyKey]
        );
        if (lockedOrderReplay.rows[0]) {
          await client.query('COMMIT');
          respondCodOrderReplay(res, lockedOrderReplay.rows[0], remitAmount, lockedDue);
          return;
        }

        if (!lockedDue.isPositive()) {
          await client.query('ROLLBACK');
          res.status(400).json({ message: 'NO_COD_DUES', codDueBalance: 0 });
          return;
        }
        if (remitAmount.gt(lockedDue)) {
          await client.query('ROLLBACK');
          res.status(409).json({ message: 'COD_REMITTANCE_RACE: dues changed while remitting, please retry' });
          return;
        }
        const availableBalance = Money.from(currentProvider.wallet_balance || 0)
          .sub(Money.from(currentProvider.reserved_balance || 0))
          .round();
        if (availableBalance.lt(remitAmount)) {
          await client.query('ROLLBACK');
          res.status(409).json({ message: 'INSUFFICIENT_WALLET_BALANCE', codDueBalance: lockedDue.toNumber() });
          return;
        }

        const decremented = await client.query(
          `UPDATE provider.providers
           SET cod_due_balance = cod_due_balance - $2, updated_at = NOW()
           WHERE id = $1 AND cod_due_balance >= $2
           RETURNING cod_due_balance`,
          [provider.id, remitAmount.toPg()]
        );
        if (decremented.rowCount === 0) {
          await client.query('ROLLBACK');
          res.status(409).json({ message: 'COD_REMITTANCE_RACE: dues changed while remitting, please retry' });
          return;
        }

        const walletResult = await recordWalletChangeAndAudit({
          providerId: provider.id,
          amount: remitAmount.toNumber(),
          type: 'deduction',
          action: 'COD Remittance',
          source: 'System',
          reason: 'COD due remittance payout to platform',
          referenceType: 'cod_remittance',
          referenceId: idempotencyKey,
          skipSocket: true,
          client,
        });
        const unapplied = await consumePartnerCollectedDues(client, provider.id, remitAmount);
        if (unapplied.isPositive()) {
          throw new Error('COD_DUES_NOT_ALLOCATED: remittance does not match outstanding partner-collected settlements');
        }
        await client.query('COMMIT');

        try {
          await evaluateProviderCodState(db, provider.id, await readCodEnforcementConfig(db));
        } catch (_) {}

        res.json({
          success: true,
          method: 'wallet',
          message: 'COD dues remitted successfully using wallet credit',
          walletBalance: walletResult.newBalance,
          codDueBalance: Money.from(decremented.rows[0].cod_due_balance).toNumber(),
        });
        return;
      } catch (walletErr: any) {
        await client.query('ROLLBACK').catch(() => {});
        const conflict = walletErr?.code === '23505' || /bound to another provider|different COD remittance|RACE|NOT_ALLOCATED/i.test(String(walletErr?.message || ''));
        res.status(conflict ? 409 : 400).json({ message: walletErr.message || 'Wallet debit failed' });
        return;
      } finally {
        client.release();
      }
    }

    // Online order creation is serialized with wallet remittance on the same
    // provider row. Gateway creation happens inside this short transaction so a
    // concurrent request cannot bind the same key to a second payment method.
    const client = await db.connect();
    try {
      await client.query('BEGIN');
      const currentProviderRes = await client.query(
        `SELECT cod_due_balance FROM provider.providers WHERE id = $1 FOR UPDATE`,
        [provider.id]
      );
      const currentProvider = currentProviderRes.rows[0];
      if (!currentProvider) {
        await client.query('ROLLBACK');
        res.status(404).json({ message: 'Provider profile not found' });
        return;
      }
      const lockedDue = Money.from(currentProvider.cod_due_balance || 0).round();

      const lockedWalletReplay = await client.query(
        `SELECT provider_id, amount, balance_after FROM provider.wallet_transactions
         WHERE reference_type = 'cod_remittance' AND reference_id = $1 AND status = 'success'
         LIMIT 1`,
        [idempotencyKey]
      );
      if (lockedWalletReplay.rows[0]) {
        await client.query('COMMIT');
        respondCodWalletReplay(res, lockedWalletReplay.rows[0], provider.id, remitAmount, lockedDue);
        return;
      }
      const lockedOrderReplay = await client.query(
        `SELECT * FROM provider.provider_orders
         WHERE provider_id = $1 AND order_type = 'cod_remittance' AND idempotency_key = $2
         LIMIT 1`,
        [provider.id, idempotencyKey]
      );
      if (lockedOrderReplay.rows[0]) {
        await client.query('COMMIT');
        respondCodOrderReplay(res, lockedOrderReplay.rows[0], remitAmount, lockedDue);
        return;
      }
      if (!lockedDue.isPositive()) {
        await client.query('ROLLBACK');
        res.status(400).json({ message: 'NO_COD_DUES', codDueBalance: 0 });
        return;
      }
      if (remitAmount.gt(lockedDue)) {
        await client.query('ROLLBACK');
        res.status(409).json({ message: 'COD_REMITTANCE_RACE: dues changed while remitting, please retry' });
        return;
      }

      const credentials = getRazorpayCredentials();
      const razorpay = createRazorpayClient(credentials);
      const rzpOrder = await razorpay.orders.create({
        amount: Money.toPaise(remitAmount),
        currency: 'INR',
        receipt: `cod_remit_${provider.id.slice(-12)}_${Date.now()}`,
        notes: {
          provider_id: String(provider.id),
          purpose: 'COD_REMITTANCE',
          amount: remitAmount.toPg(),
        },
      });
      const orderRes = await client.query(
        `INSERT INTO provider.provider_orders (
           provider_id, order_type, items, total_amount, currency, status,
           idempotency_key, razorpay_order_id
         ) VALUES ($1, 'cod_remittance', $2::jsonb, $3, 'INR', 'pending', $4, $5)
         RETURNING *`,
        [
          provider.id,
          JSON.stringify({ purpose: 'COD_REMITTANCE' }),
          remitAmount.toPg(),
          idempotencyKey,
          rzpOrder.id,
        ]
      );
      await client.query('COMMIT');
      respondCodOrderReplay(res, orderRes.rows[0], remitAmount, lockedDue);
    } catch (error: any) {
      await client.query('ROLLBACK').catch(() => {});
      respondPaymentError(res, error);
    } finally {
      client.release();
    }
  } catch (error: any) {
    respondPaymentError(res, error);
  }
};

// @desc    Verify online Razorpay payment for COD remittance
// @route   POST /api/providers/wallet/remit-cod/verify
// @access  Private/Provider
export const verifyCodRemittancePayment = async (req: AuthRequest, res: Response): Promise<void> => {
  const db = getDb();
  const client = await db.connect();

  try {
    const {
      razorpay_order_id: orderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: signature,
      dbOrderId,
    } = req.body;
    if (!orderId || !paymentId || !signature) {
      res.status(400).json({ message: 'Missing payment verification fields' });
      return;
    }

    const provider = await ProviderRepository.findByUserId(String(req.user?.id || req.user?._id));
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }

    const orderRes = dbOrderId
      ? await db.query(
          `SELECT * FROM provider.provider_orders
           WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1)
             AND provider_id = $2 AND order_type = 'cod_remittance' LIMIT 1`,
          [String(dbOrderId), provider.id]
        )
      : await db.query(
          `SELECT * FROM provider.provider_orders
           WHERE razorpay_order_id = $1 AND provider_id = $2 AND order_type = 'cod_remittance' LIMIT 1`,
          [String(orderId), provider.id]
        );
    const storedOrder = orderRes.rows[0];
    if (!storedOrder) {
      res.status(404).json({ message: 'COD remittance order not found or does not belong to this provider' });
      return;
    }

    const verified = await verifyCheckoutPayment(
      { orderId: String(orderId), paymentId: String(paymentId), signature: String(signature) },
      {
        id: storedOrder.id,
        providerId: provider.id,
        razorpayOrderId: storedOrder.razorpay_order_id,
        amount: storedOrder.total_amount,
        currency: storedOrder.currency,
      }
    );

    await client.query('BEGIN');
    const lockedOrderRes = await client.query(
      `SELECT * FROM provider.provider_orders WHERE id = $1 FOR UPDATE`,
      [storedOrder.id]
    );
    const order = lockedOrderRes.rows[0];
    const providerRes = await client.query(
      `SELECT cod_due_balance FROM provider.providers WHERE id = $1 FOR UPDATE`,
      [provider.id]
    );
    const currentProvider = providerRes.rows[0];

    if (!order || !currentProvider || order.provider_id !== provider.id || order.razorpay_order_id !== verified.orderId) {
      await client.query('ROLLBACK');
      res.status(409).json({ message: 'COD remittance order changed during verification' });
      return;
    }
    if (!['pending', 'paid'].includes(order.status)) {
      await client.query('ROLLBACK');
      res.status(409).json({ message: 'COD remittance order is not payable' });
      return;
    }
    if (order.razorpay_payment_id && order.razorpay_payment_id !== verified.paymentId) {
      await client.query('ROLLBACK');
      res.status(409).json({ message: 'COD remittance order is already bound to another payment' });
      return;
    }

    const paymentUse = await client.query(
      `SELECT id FROM provider.provider_orders
       WHERE status = 'paid' AND razorpay_payment_id = $1 AND id <> $2 LIMIT 1`,
      [verified.paymentId, order.id]
    );
    if (paymentUse.rows.length > 0) {
      await client.query('ROLLBACK');
      res.status(409).json({ message: 'Payment is already bound to another provider order' });
      return;
    }

    if (order.status === 'paid') {
      const codDue = Money.from(currentProvider.cod_due_balance);
      await client.query('COMMIT');
      res.json({
        success: true,
        message: 'COD remittance payment already processed',
        codDueBalance: codDue.toNumber(),
      });
      return;
    }

    const codDue = Money.from(currentProvider.cod_due_balance);
    if (!codDue.isPositive()) {
      await client.query('ROLLBACK');
      res.status(400).json({ message: 'NO_COD_DUES', codDueBalance: 0 });
      return;
    }
    if (verified.amount.gt(codDue)) {
      await client.query('ROLLBACK');
      res.status(400).json({
        message: `COD_REMITTANCE_EXCEEDS_DUE: outstanding ${codDue.toDisplay()}, paid ${verified.amount.toDisplay()}`,
        codDueBalance: codDue.toNumber(),
      });
      return;
    }

    const decremented = await client.query(
      `UPDATE provider.providers
       SET cod_due_balance = cod_due_balance - $2, updated_at = NOW()
       WHERE id = $1 AND cod_due_balance >= $2
       RETURNING cod_due_balance`,
      [provider.id, verified.amount.toPg()]
    );
    if (decremented.rowCount === 0) {
      await client.query('ROLLBACK');
      res.status(409).json({ message: 'COD_REMITTANCE_RACE: dues changed while remitting, please retry' });
      return;
    }

    const unapplied = await consumePartnerCollectedDues(client, provider.id, verified.amount);
    await client.query(
      `UPDATE provider.provider_orders
       SET status = 'paid', razorpay_payment_id = $1, updated_at = NOW()
       WHERE id = $2`,
      [verified.paymentId, order.id]
    );
    await client.query('COMMIT');

    if (unapplied.isPositive()) {
      console.warn(`[COD-REMIT] ${unapplied.toDisplay()} paid with no matching cod_pending settlement for provider ${provider.id}`);
    }

    try {
      await evaluateProviderCodState(db, provider.id, await readCodEnforcementConfig(db));
    } catch (_) {}

    res.json({
      success: true,
      message: 'COD dues remitted successfully via online payment!',
      codDueBalance: Number(decremented.rows[0].cod_due_balance),
    });
  } catch (error: any) {
    await client.query('ROLLBACK').catch(() => {});
    respondPaymentError(res, error);
  } finally {
    client.release();
  }
};

// @desc    Get admin settlements stats & listing
// @route   GET /api/providers/admin/settlements
// @access  Private/Admin
export const getAdminSettlements = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();

    // #13: paginate the list, and compute aggregate stats over the FULL dataset
    // (a single SQL row) instead of loading every settlement into memory.
    const page = Math.max(parseInt(String(req.query.page || '1'), 10) || 1, 1);
    const rawLimit = parseInt(String(req.query.limit || '50'), 10);
    const limit = Math.min(Math.max(Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 50, 1), 200);
    const offset = (page - 1) * limit;

    const statsRes = await db.query(
      `SELECT
         COALESCE(SUM(net_payable_amount) FILTER (WHERE status = 'pending_hold'), 0)::float8        AS "totalPendingHold",
         COALESCE(SUM(net_payable_amount) FILTER (WHERE status = 'ready_for_payout'), 0)::float8     AS "totalReadyForPayout",
         COALESCE(SUM(net_payable_amount) FILTER (WHERE status = 'paid'), 0)::float8                 AS "totalPaid",
         COALESCE(SUM(cod_due_amount) FILTER (WHERE status = 'cod_pending'), 0)::float8              AS "totalCodOutstanding",
         COALESCE(SUM(net_payable_amount) FILTER (WHERE status = 'failed'), 0)::float8               AS "failedPayouts",
         COALESCE(SUM(commission_amount + gst_on_commission) FILTER (WHERE created_at >= CURRENT_DATE), 0)::float8            AS "todayRevenue",
         COALESCE(SUM(commission_amount + gst_on_commission) FILTER (WHERE created_at >= CURRENT_DATE AND payment_type = 'online'), 0)::float8 AS "todayOnlineRevenue",
         COALESCE(SUM(commission_amount + gst_on_commission) FILTER (WHERE created_at >= CURRENT_DATE AND payment_type = 'cod'), 0)::float8    AS "todayCodRevenue",
         COUNT(*) FILTER (WHERE created_at >= CURRENT_DATE)::int                                     AS "todayJobs"
       FROM provider.provider_settlements`
    );
    const totalRes = await db.query(`SELECT COUNT(*)::int AS n FROM provider.provider_settlements`);
    const totalCount = totalRes.rows[0]?.n || 0;

    const setRes = await db.query(
      `SELECT s.*, p.user_id, p.provider_code, p.wallet_balance, p.reserved_balance, p.credit_limit,
              b.account_holder_name, b.account_number_last4, b.ifsc_code, b.bank_name
       FROM provider.provider_settlements s
       LEFT JOIN provider.providers p ON p.id = s.provider_id
       LEFT JOIN provider.provider_bank_details b ON b.provider_id = p.id
       ORDER BY s.created_at DESC
       LIMIT $1 OFFSET $2`,
      [limit, offset]
    );

    const settlements = setRes.rows.map(r => ({
      ...r,
      gross_amount: Number(r.gross_amount),
      commission_amount: Number(r.commission_amount),
      gst_on_commission: Number(r.gst_on_commission),
      tds_amount: Number(r.tds_amount),
      tcs_amount: Number(r.tcs_amount),
      net_payable_amount: Number(r.net_payable_amount),
      cod_due_amount: Number(r.cod_due_amount),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      provider_id: {
        _id: r.provider_id,
        user_id: r.user_id,
        provider_code: r.provider_code,
        walletBalance: Number(r.wallet_balance) || 0,
        bankDetails: r.account_holder_name ? {
          accountHolderName: r.account_holder_name,
          accountNumberLast4: r.account_number_last4,
          ifscCode: r.ifsc_code,
          bankName: r.bank_name
        } : null
      }
    }));

    // Fetch user details in batch from auth-service
    const userIds = Array.from(new Set(settlements.map(s => s.provider_id?.user_id).filter(Boolean)));
    const users = userIds.length ? await getUsersBatch(userIds) : [];
    const userMap = new Map<string, any>();
    for (const u of users) {
      if (u && (u.id || u._id)) userMap.set(String(u.id || u._id), u);
    }

    for (const s of settlements) {
      if (s.provider_id && typeof s.provider_id === 'object') {
        const u = userMap.get(String(s.provider_id.user_id));
        s.provider_id.name = u?.name || u?.full_name || s.provider_id.bankDetails?.accountHolderName || (s.provider_id.provider_code ? `Provider ${s.provider_id.provider_code}` : '');
        s.provider_id.email = u?.email || '';
        s.provider_id.phone = u?.phone || u?.mobile || '';
      }
    }

    const st = statsRes.rows[0] || {};
    res.json({
      stats: {
        totalPendingHold: Number(st.totalPendingHold) || 0,
        totalReadyForPayout: Number(st.totalReadyForPayout) || 0,
        totalPaid: Number(st.totalPaid) || 0,
        totalCodOutstanding: Number(st.totalCodOutstanding) || 0,
        failedPayouts: Number(st.failedPayouts) || 0,
        todayRevenue: Number(st.todayRevenue) || 0,
        todayOnlineRevenue: Number(st.todayOnlineRevenue) || 0,
        todayCodRevenue: Number(st.todayCodRevenue) || 0,
        todayJobs: Number(st.todayJobs) || 0
      },
      pagination: { page, limit, total: totalCount, totalPages: Math.ceil(totalCount / limit) || 1 },
      settlements
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Bank-verification payout holds: money that reached ready_for_payout
//          but cannot be transferred, with the reason and whether a human has
//          to act (attempt cap or a rejected account).
// @route   GET /api/providers/admin/payout-holds
// @access  Private/Admin
export const getPayoutHoldReport = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();

    const page = Math.max(parseInt(String(req.query.page || '1'), 10) || 1, 1);
    const rawLimit = parseInt(String(req.query.limit || '50'), 10);
    const limit = Math.min(Math.max(Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 50, 1), 200);
    const offset = (page - 1) * limit;

    // Deliberately the same predicate the payout processor holds on, so the
    // report cannot drift from the money that is actually stuck.
    const holdPredicate = `
      s.status = 'ready_for_payout'
      AND (
        COALESCE(b.status, 'pending') <> 'verified'
        OR p.razorpay_account_status IN ('FAILED', 'UNDER_REVIEW')
      )`;

    const fromJoin = `FROM provider.provider_settlements s
       JOIN provider.providers p ON p.id = s.provider_id
       LEFT JOIN provider.provider_bank_details b ON b.provider_id = p.id`;

    const summaryRes = await db.query(
      `SELECT COUNT(*)::int                                                   AS "heldCount",
              COALESCE(SUM(s.net_payable_amount), 0)::float8                   AS "heldAmount",
              COUNT(DISTINCT s.provider_id)::int                               AS "providerCount",
              COUNT(*) FILTER (WHERE b.manual_attention_required)::int          AS "manualAttentionCount",
              COALESCE(SUM(s.net_payable_amount) FILTER (WHERE b.manual_attention_required), 0)::float8 AS "manualAttentionAmount",
              MIN(s.created_at)                                                 AS "oldestHeldAt"
       ${fromJoin}
       WHERE ${holdPredicate}`
    );

    const rowsRes = await db.query(
      `SELECT s.id AS settlement_id, s.provider_id, s.booking_display_id, s.payment_type,
              s.net_payable_amount::float8 AS net_payable_amount, s.payout_hold_notified_at,
              s.payout_attempts, s.created_at, s.updated_at,
              p.provider_code, p.user_id, p.razorpay_account_status,
              b.status AS bank_status, b.account_holder_name, b.account_number_last4,
              b.ifsc_code, b.bank_name, b.failure_reason,
              b.validation_attempt_count, b.last_validation_attempt_at,
              b.manual_attention_required, b.manual_attention_reason,
              COALESCE(b.details_changed_at, b.updated_at) AS verification_since
       ${fromJoin}
       WHERE ${holdPredicate}
       ORDER BY b.manual_attention_required DESC, s.net_payable_amount DESC, s.created_at ASC
       LIMIT $1 OFFSET $2`,
      [limit, offset]
    );

    // Contact details come from auth-service so support can ring the provider.
    const userIds = Array.from(new Set(rowsRes.rows.map(r => r.user_id).filter(Boolean)));
    const users = userIds.length ? await getUsersBatch(userIds.map(String)) : [];
    const userMap = new Map<string, any>();
    for (const u of users) {
      if (u && (u.id || u._id)) userMap.set(String(u.id || u._id), u);
    }

    const holds = rowsRes.rows.map(r => {
      const u = userMap.get(String(r.user_id));
      const reason = r.manual_attention_reason
        || r.failure_reason
        || (r.bank_status === 'pending' && r.razorpay_account_status === 'UNDER_REVIEW'
          ? 'Bank account verification is still awaiting a result from the bank.'
          : 'Bank account is not verified.');
      return {
        settlementId: r.settlement_id,
        providerId: r.provider_id,
        providerCode: r.provider_code,
        providerName: u?.name || u?.full_name || r.account_holder_name || (r.provider_code ? `Provider ${r.provider_code}` : ''),
        providerPhone: u?.phone || u?.mobile || null,
        bookingDisplayId: r.booking_display_id,
        paymentType: r.payment_type,
        netPayableAmount: Number(r.net_payable_amount) || 0,
        bankStatus: r.bank_status || 'not_configured',
        razorpayAccountStatus: r.razorpay_account_status || null,
        accountHolderName: r.account_holder_name || null,
        accountNumberLast4: r.account_number_last4 || null,
        ifscCode: r.ifsc_code || null,
        bankName: r.bank_name || null,
        reason,
        validationAttempts: Number(r.validation_attempt_count) || 0,
        lastValidationAttemptAt: r.last_validation_attempt_at || null,
        manualAttentionRequired: !!r.manual_attention_required,
        payoutHoldNotifiedAt: r.payout_hold_notified_at || null,
        verificationSince: r.verification_since || null,
        settlementCreatedAt: r.created_at,
        heldDays: r.created_at ? Math.floor((Date.now() - new Date(r.created_at).getTime()) / 86400000) : null
      };
    });

    const st = summaryRes.rows[0] || {};
    res.json({
      stats: {
        heldCount: Number(st.heldCount) || 0,
        heldAmount: Number(st.heldAmount) || 0,
        providerCount: Number(st.providerCount) || 0,
        manualAttentionCount: Number(st.manualAttentionCount) || 0,
        manualAttentionAmount: Number(st.manualAttentionAmount) || 0,
        oldestHeldAt: st.oldestHeldAt || null
      },
      pagination: {
        page,
        limit,
        total: Number(st.heldCount) || 0,
        totalPages: Math.ceil((Number(st.heldCount) || 0) / limit) || 1
      },
      holds
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Admin action override on settlements (approve/hold/retry)
// @route   POST /api/providers/admin/settlements/:id/action
// @access  Private/Admin
export const processSettlementAction = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const { action } = req.body;
    const settlementId = req.params.id;

    if (action !== 'hold' && action !== 'retry' && action !== 'approve') {
      res.status(400).json({ message: 'Invalid settlement action' });
      return;
    }

    const currentRes = await db.query(
      `SELECT id, provider_id, status, refund_event_id, payout_reference_id, payout_utr,
              payout_idempotency_key, audit_trail
       FROM provider.provider_settlements
       WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1
       LIMIT 1`,
      [settlementId]
    );
    const current = currentRes.rows[0];
    if (!current) {
      res.status(404).json({ message: 'Settlement record not found' });
      return;
    }

    // A reversed settlement has to be re-openable. It used to answer 409 to
    // every admin action, so the money that came back from the bank could
    // never be paid out again and the row was a permanent dead end.
    const ACTIONABLE_STATUSES = [
      'pending_hold',
      'held_by_admin',
      'failed',
      'cod_pending',
      'refund_pending',
      'reversed',
      'refunded',
    ];
    if (!ACTIONABLE_STATUSES.includes(String(current.status))) {
      // The record is in a terminal/settled state (paid/reversed/cancelled/
      // cod_settled/processing) that must not be re-opened by an admin action.
      res.status(409).json({ message: `Settlement is in '${current.status}' status and cannot be actioned.` });
      return;
    }

    const isReversalRecovery = String(current.status) === 'reversed';
    // A refunded settlement is not paid again: the customer already got the
    // money back and the partner's wallet was clawed back for it. It leaves
    // the dead end into the admin queue instead of back into the payout queue.
    const isRefundRecovery = String(current.status) === 'refunded';

    let targetStatus = 'ready_for_payout';
    if (action === 'hold' || isRefundRecovery) targetStatus = 'held_by_admin';

    // The partner is paid again, so the money that was clawed back from their
    // wallet when the payout was reversed has to go back, and a queued clawback
    // must not fire after the settlement is paid again. This runs BEFORE the
    // status change: a failed compensation must not leave a re-queued payout
    // behind a wallet that is short of the reversed amount.
    let compensation: { compensated: boolean; amount: number; retryCancelled: number } | null = null;
    if (isReversalRecovery && targetStatus === 'ready_for_payout') {
      try {
        compensation = await restoreReversedSettlementClawback({
          settlementId: String(current.id),
          providerId: String(current.provider_id),
        });
      } catch (compensationErr: any) {
        console.error(
          `[SETTLEMENT-ACTION] Could not give the clawed-back wallet amount back for settlement ${current.id}: ${compensationErr?.message}`
        );
        res.status(500).json({
          message: `Could not give the clawed-back wallet amount back: ${compensationErr?.message}`,
        });
        return;
      }
    }

    // A re-payment needs a NEW idempotency key: the permanent one belongs to
    // the reversed payout, and RazorpayX answers a reused key with that same
    // (reversed) payout instead of making a new transfer. The old gateway
    // reference and UTR are cleared for the same reason - they describe a
    // transfer that no longer happened - and are kept in the audit trail.
    const reversalCount = countSettlementReversals(current.audit_trail);
    const newIdempotencyKey = `bharatclap:settlement:${current.id}:r${reversalCount + 1}`;

    const auditEntries: any[] = [{
      action: `STATUS_CHANGED_${action.toUpperCase()}`,
      performed_by: req.user?.id || req.user?._id || 'admin',
      timestamp: new Date().toISOString(),
      notes: `Admin action: ${action}`,
    }];

    if (isReversalRecovery) {
      auditEntries.push({
        action: 'PAYOUT_REVERSAL_REOPENED',
        performed_by: req.user?.id || req.user?._id || 'admin',
        timestamp: new Date().toISOString(),
        notes: `Settlement re-opened after a payout reversal. Previous gateway reference: ${current.payout_reference_id || 'none'}. New idempotency key: ${newIdempotencyKey}.`,
        meta: {
          previous_payout_reference_id: current.payout_reference_id,
          previous_payout_utr: current.payout_utr,
          new_idempotency_key: newIdempotencyKey,
          wallet_amount_given_back: compensation?.amount || 0,
          clawback_retries_cancelled: compensation?.retryCancelled || 0,
        },
      });
    }

    const updateRes = await db.query(
      `UPDATE provider.provider_settlements
       SET status = $2,
           payout_reference_id = CASE WHEN $5 THEN NULL ELSE payout_reference_id END,
           payout_utr = CASE WHEN $5 THEN NULL ELSE payout_utr END,
           payout_completed_at = CASE WHEN $5 THEN NULL ELSE payout_completed_at END,
           payout_idempotency_key = CASE WHEN $5 THEN $6 ELSE payout_idempotency_key END,
           payout_attempts = CASE WHEN $5 THEN 0 ELSE payout_attempts END,
           audit_trail = COALESCE(audit_trail, '[]'::jsonb) || $3::jsonb,
           updated_at = NOW()
       WHERE id = $1 AND status::text = $4
       RETURNING *`,
      [
        current.id,
        targetStatus,
        JSON.stringify(auditEntries),
        String(current.status),
        isReversalRecovery && targetStatus === 'ready_for_payout',
        newIdempotencyKey,
      ]
    );

    if (updateRes.rows.length === 0) {
      // Somebody else moved the row between the read and the write.
      res.status(409).json({ message: 'Settlement was changed by someone else. Reload and try again.' });
      return;
    }

    res.json({ message: `Settlement action '${action}' applied successfully`, settlement: updateRes.rows[0] });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get precomputed provider performance analytics
// @route   GET /api/providers/dashboard-analytics
// @access  Private/Provider
export const getProviderDashboardAnalytics = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const provider = await ProviderRepository.findByUserId(String(req.user?.id || req.user?._id));
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }

    const aggRes = await db.query(
      `SELECT 
         COUNT(*)::int AS total_completed,
         COALESCE(SUM(CASE WHEN created_at >= CURRENT_DATE THEN 1 ELSE 0 END), 0)::int AS today_orders,
         COALESCE(SUM(CASE WHEN created_at >= date_trunc('week', CURRENT_DATE) THEN 1 ELSE 0 END), 0)::int AS week_orders,
         COALESCE(SUM(CASE WHEN created_at >= date_trunc('month', CURRENT_DATE) THEN 1 ELSE 0 END), 0)::int AS month_orders,
         COALESCE(SUM(gross_amount - commission_amount - gst_on_commission - tds_amount - tcs_amount), 0)::numeric(12,2) AS total_revenue,
         COALESCE(SUM(CASE WHEN created_at >= CURRENT_DATE THEN gross_amount - commission_amount - gst_on_commission - tds_amount - tcs_amount ELSE 0 END), 0)::numeric(12,2) AS today_revenue,
         COALESCE(SUM(CASE WHEN created_at >= date_trunc('month', CURRENT_DATE) THEN gross_amount - commission_amount - gst_on_commission - tds_amount - tcs_amount ELSE 0 END), 0)::numeric(12,2) AS month_revenue
       FROM provider.provider_settlements
       WHERE provider_id = $1`,
      [provider.id]
    );

    const agg = aggRes.rows[0] || {};

    // Real response/completion metrics from dispatch history (no hardcoded placeholders)
    const perfRes = await db.query(
      `SELECT
         COUNT(*) FILTER (WHERE status <> 'pending')::int AS responded,
         COUNT(*) FILTER (WHERE status = 'accepted')::int AS accepted
       FROM provider.job_requests
       WHERE provider_id = $1`,
      [provider.id]
    );
    const perf = perfRes.rows[0] || {};
    const respondedTotal = Number(perf.responded) || 0;
    const acceptanceRate = respondedTotal > 0
      ? Math.round((Number(perf.accepted) || 0) / respondedTotal * 100)
      : null;

    const completedTotal = Number(agg.total_completed) || 0;
    const cancelledTotal = Number(provider.cancellation_count) || 0;
    const completionRate = (completedTotal + cancelledTotal) > 0
      ? Math.round(completedTotal / (completedTotal + cancelledTotal) * 100)
      : null;

    res.json({
      provider_id: provider.id,
      todayOrders: Number(agg.today_orders) || 0,
      weekOrders: Number(agg.week_orders) || 0,
      monthOrders: Number(agg.month_orders) || 0,
      totalCompletedOrders: completedTotal,
      todayRevenue: Number(agg.today_revenue) || 0,
      monthRevenue: Number(agg.month_revenue) || 0,
      totalRevenue: Number(agg.total_revenue) || 0,
      acceptanceRate,
      completionRate,
      averageRating: Number(provider.average_rating) || 0
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Admin creation of manual ledger adjustments (Bonus, Penalty, Fuel, Festival)
// @route   POST /api/providers/admin/adjustments
// @access  Private/Admin
export const createManualAdjustmentAdmin = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { provider_id, type, amount, reason } = req.body;

    if (!provider_id || !amount || amount <= 0 || !reason) {
      res.status(400).json({ message: 'Provider ID, positive amount, and reason are required' });
      return;
    }

    const provider = await ProviderRepository.findById(String(provider_id));
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }

    // High-value approval rule (same as walletAuditController): > ₹5000 requires super/finance admin
    const adminUser = (req as any).user || { _id: null, role: 'admin', admin_role: 'operations_admin' };
    const adminRole = adminUser.admin_role || adminUser.role || 'operations_admin';
    const isSuperOrFinance = adminRole === 'super_admin' || adminRole === 'finance_admin';
    const isHighValue = Number(amount) > 5000;

    if (isHighValue && !isSuperOrFinance) {
      res.status(403).json({
        message: `Manual adjustment of ₹${amount} requires Super Admin or Finance Manager approval. Current role: ${adminRole}`
      });
      return;
    }

    const isCredit = ['bonus', 'fuel_allowance', 'compensation'].includes(type);
    const adjustmentAmount = Money.from(amount).toNumber();
    const adjRef = `ADJ_${Date.now()}_${Math.random().toString(36).substring(2, 6).toUpperCase()}`;

    await recordWalletChangeAndAudit({
      providerId: provider.id,
      amount: adjustmentAmount,
      type: isCredit ? 'credit' : 'debit',
      action: `Admin Manual Adjustment (${type.toUpperCase()})`,
      source: 'Admin',
      reason,
      remarks: `Type: ${type}`,
      adminUser: (req as AuthRequest).user,
      referenceId: adjRef,
    });

    const updatedProvider = await ProviderRepository.findById(provider.id);
    res.status(201).json({
      message: `Manual adjustment '${type}' of ₹${adjustmentAmount} recorded successfully`,
      walletBalance: updatedProvider?.wallet_balance,
      reference: adjRef,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Admin execution of payout release (Single Payout Trigger)
// @route   POST /api/providers/admin/settlements/:id/release-payout
// @access  Private/Admin
export const releaseSettlementPayoutAdmin = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const success = await processSingleSettlementPayout(id, { skipCapCheck: true });
    const settlement = await SettlementRepository.findById(id);

    if (success || settlement?.status === 'paid' || settlement?.status === 'processing') {
      res.json({
        message: 'Payout processing initiated with RazorpayX successfully',
        settlement,
      });
    } else {
      res.status(400).json({
        message: 'Payout processing failed',
        settlement,
      });
    }
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Admin execution of batch payouts
// @route   POST /api/providers/admin/settlements/batch-payout
// @access  Private/Admin
export const batchProcessAdminSettlements = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { settlement_ids } = req.body;
    if (!Array.isArray(settlement_ids) || settlement_ids.length === 0) {
      res.status(400).json({ message: 'No settlement IDs provided for batch processing' });
      return;
    }

    const result = await batchProcessSettlements(settlement_ids);

    res.json({
      message: `Batch payout processing initiated for ${result.claimedCount} settlements`,
      batchId: result.batchId,
      totalSubmitted: result.totalSubmitted,
      claimedCount: result.claimedCount,
      skippedCount: result.skippedCount,
      heldCount: result.heldCount,
      failedCount: result.failedCount,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Settlement batch history (one row per payout run)
// @route   GET /api/providers/admin/settlement-batches
// @access  Private/Admin
//
// Migration 052 gives every payout run a durable `provider.settlement_batches`
// row. Without a reader the totals were stored but never surfaced, so an admin
// reconciling a bank debit had no way to tie it back to a run.
export const getAdminSettlementBatches = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const page = Math.max(parseInt(String(req.query.page || '1'), 10) || 1, 1);
    const rawLimit = parseInt(String(req.query.limit || '50'), 10);
    const limit = Math.min(Math.max(Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 50, 1), 200);
    const offset = (page - 1) * limit;

    const countRes = await db.query(`SELECT COUNT(*)::int AS n FROM provider.settlement_batches`);
    const batchRes = await db.query(
      `SELECT b.*,
              COALESCE(st.settled_count, 0)::int  AS linked_settlements,
              COALESCE(st.paid_count, 0)::int     AS linked_paid
       FROM provider.settlement_batches b
       LEFT JOIN LATERAL (
         SELECT COUNT(*) AS settled_count,
                COUNT(*) FILTER (WHERE status = 'paid') AS paid_count
         FROM provider.provider_settlements s
         WHERE s.batch_id = b.id
       ) st ON TRUE
       ORDER BY b.started_at DESC
       LIMIT $1 OFFSET $2`,
      [limit, offset]
    );

    res.json({
      batches: batchRes.rows.map((r: any) => ({
        id: r.id,
        batchRef: r.batch_ref,
        periodStart: r.period_start,
        periodEnd: r.period_end,
        totalPartners: Number(r.total_partners) || 0,
        totalSettlements: Number(r.total_settlements) || 0,
        totalPayable: Number(r.total_payable) || 0,
        totalCodOffset: Number(r.total_cod_offset) || 0,
        totalDeductions: Number(r.total_deductions) || 0,
        successfulPayouts: Number(r.successful_payouts) || 0,
        failedPayouts: Number(r.failed_payouts) || 0,
        status: r.status,
        createdBy: r.created_by,
        linkedSettlements: Number(r.linked_settlements) || 0,
        linkedPaid: Number(r.linked_paid) || 0,
        details: r.details || {},
        startedAt: r.started_at,
        completedAt: r.completed_at,
      })),
      total: countRes.rows[0]?.n || 0,
      page,
      limit,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Members of one settlement batch
// @route   GET /api/providers/admin/settlement-batches/:id
// @access  Private/Admin
export const getAdminSettlementBatchDetail = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const batchId = String(req.params.id || '').trim();
    if (!batchId) {
      res.status(400).json({ message: 'Batch id is required' });
      return;
    }

    const batchRes = await db.query(
      `SELECT * FROM provider.settlement_batches WHERE id = public.try_uuid($1) OR batch_ref = $1 LIMIT 1`,
      [batchId]
    );
    if (!batchRes.rows[0]) {
      res.status(404).json({ message: 'Settlement batch not found' });
      return;
    }
    const batch = batchRes.rows[0];

    const itemsRes = await db.query(
      `SELECT s.id, s.booking_id, s.provider_id, s.status, s.payment_type,
              s.net_payable_amount, s.cod_offset_amount, s.cod_due_amount,
              s.payout_reference_id, s.payout_utr, s.created_at, s.updated_at
       FROM provider.provider_settlements s
       WHERE s.batch_id = $1
       ORDER BY s.created_at ASC`,
      [batch.id]
    );

    res.json({
      batch: {
        id: batch.id,
        batchRef: batch.batch_ref,
        periodStart: batch.period_start,
        periodEnd: batch.period_end,
        totalPartners: Number(batch.total_partners) || 0,
        totalSettlements: Number(batch.total_settlements) || 0,
        totalPayable: Number(batch.total_payable) || 0,
        totalCodOffset: Number(batch.total_cod_offset) || 0,
        totalDeductions: Number(batch.total_deductions) || 0,
        successfulPayouts: Number(batch.successful_payouts) || 0,
        failedPayouts: Number(batch.failed_payouts) || 0,
        status: batch.status,
        createdBy: batch.created_by,
        details: batch.details || {},
        startedAt: batch.started_at,
        completedAt: batch.completed_at,
      },
      settlements: itemsRes.rows.map((r: any) => ({
        ...r,
        net_payable_amount: Number(r.net_payable_amount) || 0,
        cod_offset_amount: Number(r.cod_offset_amount) || 0,
        cod_due_amount: Number(r.cod_due_amount) || 0,
      })),
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};
