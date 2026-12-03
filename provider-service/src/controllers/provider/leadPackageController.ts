import { Request, Response } from 'express';
import { getDb } from '../../config/db';
import { ProviderRepository } from '../../repositories/providerRepository';
import { LeadRepository } from '../../repositories/leadRepository';
import { getLeadBalance, broadcastLeadBalanceUpdate, LEAD_FEE_CREDIT_VALUE } from '../../services/leadService';
import { Money } from '@bharatclap/shared';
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

  console.error('[LEAD-PACKAGE] Payment error:', error);
  res.status(500).json({ success: false, message: 'Payment processing failed' });
};

const respondLeadPackageOrder = async (
  res: Response,
  db: ReturnType<typeof getDb>,
  order: any,
  expected: { packageId: string; amount?: Money; credits?: number }
): Promise<void> => {
  let storedAmount: Money;
  try {
    storedAmount = Money.from(order.amount).round();
  } catch {
    res.status(409).json({ success: false, message: 'Stored lead package amount is invalid' });
    return;
  }

  const storedCredits = Number(order.credits);
  if (
    String(order.package_id) !== String(expected.packageId) ||
    !storedAmount.isPositive() ||
    String(order.currency || 'INR').toUpperCase() !== 'INR' ||
    !Number.isSafeInteger(storedCredits) ||
    storedCredits <= 0 ||
    (expected.amount && storedAmount.toPg() !== expected.amount.toPg()) ||
    (expected.credits !== undefined && storedCredits !== expected.credits)
  ) {
    res.status(409).json({ success: false, message: 'Idempotency key was already used for a different lead package order' });
    return;
  }

  if (order.status === 'paid') {
    const grantRes = await db.query(
      `SELECT provider_id, credits, razorpay_payment_id
       FROM provider.lead_package_credit_grants WHERE order_id = $1 LIMIT 1`,
      [order.id]
    );
    const grant = grantRes.rows[0];
    if (
      !grant ||
      String(grant.provider_id) !== String(order.provider_id) ||
      Number(grant.credits) !== storedCredits ||
      !order.razorpay_payment_id ||
      String(grant.razorpay_payment_id) !== String(order.razorpay_payment_id)
    ) {
      res.status(409).json({ success: false, message: 'Lead package order is paid but its credit grant is missing or inconsistent' });
      return;
    }
    res.json({
      success: true,
      alreadyProcessed: true,
      message: 'Lead package purchase was already processed',
      dbOrderId: order.id,
      credits: storedCredits,
      amount: storedAmount.toNumber(),
      currency: 'INR',
    });
    return;
  }

  if (order.status !== 'pending' || !order.razorpay_order_id) {
    res.status(409).json({ success: false, message: 'Lead package order is not payable' });
    return;
  }

  const rzpOrder = { id: order.razorpay_order_id, amount: Money.toPaise(storedAmount), currency: 'INR' };
  res.json({
    success: true,
    order: rzpOrder,
    razorpayOrder: rzpOrder,
    dbOrderId: order.id,
    key_id: getRazorpayCredentials().keyId,
    amount: Money.toPaise(storedAmount),
  });
};

// ── Admin Package Management (CRUD) ───────────────────────────────────────────

/**
 * The admin panel reads a package as `isActive` + camelCase catalogue fields,
 * while the table stores `status` + snake_case columns. The API is the contract
 * boundary, so the translation happens exactly once, here.
 */
const toAdminLeadPackage = (p: any) => ({
  ...p,
  _id: String(p.id),
  id: String(p.id),
  leads: Number(p.credits) || 0,
  price: Number(p.price) || 0,
  bonusLeads: Number(p.bonus_leads) || 0,
  validityDays: Number(p.validity_days) || 30,
  hasPriorityDispatch: Boolean(p.has_priority_dispatch),
  badgeText: p.badge_text || null,
  description: p.description || null,
  status: p.status,
  isActive: p.status === 'active',
});

/**
 * `status` is the single source of truth for published / disabled. The admin
 * screens send either `status` or the derived `isActive` flag, so both are
 * accepted and normalised to the same two values.
 */
const normalizePackageStatus = (status: unknown, isActive: unknown): string | null => {
  if (typeof status === 'string' && status.trim()) {
    const s = status.trim().toLowerCase();
    if (s === 'active' || s === 'published' || s === 'enabled') return 'active';
    if (s === 'inactive' || s === 'disabled') return 'inactive';
  }
  if (typeof isActive === 'boolean') return isActive ? 'active' : 'inactive';
  return null;
};

export const getLeadPackagesAdmin = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    let resRows = await db.query(`SELECT * FROM provider.lead_packages ORDER BY credits ASC`);
    if (resRows.rows.length === 0) {
      await db.query(
        `INSERT INTO provider.lead_packages (name, credits, price, status, description, bonus_leads, validity_days, has_priority_dispatch, badge_text)
         VALUES
           ('Starter', 25, 299, 'active', 'Entry pack for new service experts taking their first jobs.', 0, 30, FALSE, NULL),
           ('Basic', 60, 499, 'active', 'Steady pack for a regular flow of dispatch offers.', 0, 30, FALSE, NULL),
           ('Silver', 120, 999, 'active', 'High-volume pack with a priority dispatch boost.', 10, 30, TRUE, 'Popular'),
           ('Gold', 300, 1999, 'active', 'Maximum lead pack with the largest bonus and priority dispatch.', 25, 30, TRUE, 'Best Value')`
      );
      resRows = await db.query(`SELECT * FROM provider.lead_packages ORDER BY credits ASC`);
    }
    res.json(resRows.rows.map(p => toAdminLeadPackage(p)));
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const createLeadPackageAdmin = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const { name, price, leads, bonusLeads, validityDays, hasPriorityDispatch, badgeText, description, status, isActive } = req.body;
    const nextStatus = normalizePackageStatus(status, isActive) || 'active';

    const insRes = await db.query(
      `INSERT INTO provider.lead_packages (
         name, price, credits, status, description, bonus_leads, validity_days, has_priority_dispatch, badge_text
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       RETURNING *`,
      [
        name,
        Number(price),
        Number(leads || 25),
        nextStatus,
        description ? String(description) : null,
        Number(bonusLeads || 0),
        Number(validityDays || 30),
        Boolean(hasPriorityDispatch),
        badgeText ? String(badgeText) : null,
      ]
    );
    res.status(201).json({ success: true, package: toAdminLeadPackage(insRes.rows[0]) });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const updateLeadPackageAdmin = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const { id } = req.params;
    const { name, price, leads, bonusLeads, validityDays, hasPriorityDispatch, badgeText, description, status, isActive } = req.body;
    const nextStatus = normalizePackageStatus(status, isActive);

    // Only the fields the caller actually sent are written, so a partial
    // update (the publish / disable toggle sends just `isActive`) never wipes
    // the rest of the package.
    const updRes = await db.query(
      `UPDATE provider.lead_packages
       SET name = COALESCE($2, name),
           price = COALESCE($3, price),
           credits = COALESCE($4, credits),
           status = COALESCE($5, status),
           description = COALESCE($6, description),
           bonus_leads = COALESCE($7, bonus_leads),
           validity_days = COALESCE($8, validity_days),
           has_priority_dispatch = COALESCE($9, has_priority_dispatch),
           badge_text = COALESCE($10, badge_text),
           updated_at = NOW()
       WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1
       RETURNING *`,
      [
        id,
        name === undefined ? null : String(name),
        price === undefined ? null : Number(price),
        leads === undefined ? null : Number(leads),
        nextStatus,
        description === undefined ? null : String(description),
        bonusLeads === undefined ? null : Number(bonusLeads),
        validityDays === undefined ? null : Number(validityDays),
        typeof hasPriorityDispatch === 'boolean' ? hasPriorityDispatch : null,
        badgeText === undefined ? null : String(badgeText),
      ]
    );

    if (updRes.rows.length === 0) {
      res.status(404).json({ message: 'Package not found' });
      return;
    }
    res.json({ success: true, package: toAdminLeadPackage(updRes.rows[0]) });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const deleteLeadPackageAdmin = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const { id } = req.params;
    // A lead package is deactivated rather than deleted: orders reference the
    // package row, so the row has to stay. The admin screen shows the package
    // as "Disabled" and can publish it again.
    const updRes = await db.query(
      `UPDATE provider.lead_packages
       SET status = 'inactive', updated_at = NOW()
       WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1
       RETURNING *`,
      [id]
    );

    if (updRes.rows.length === 0) {
      res.status(404).json({ message: 'Package not found' });
      return;
    }

    res.json({
      success: true,
      message: 'Package deactivated',
      package: toAdminLeadPackage(updRes.rows[0]),
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// ── Provider Lead Package Purchase & Ledger ──────────────────────────────────

export const getActiveLeadPackages = async (req: Request, res: Response): Promise<void> => {
  try {
    const packages = await LeadRepository.getPackages();
    res.json(packages.map(p => ({ ...p, _id: p.id, leads: p.credits })));
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const createLeadPackagePurchaseOrder = async (req: any, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const { packageId } = req.body;
    if (!packageId || !String(packageId).trim()) {
      res.status(400).json({ message: 'Lead package is required' });
      return;
    }
    const userIdStr = String(req.user?.id || req.user?._id);
    const provider = await ProviderRepository.findByUserId(userIdStr);
    if (!provider) {
      res.status(404).json({ message: 'Provider not found' });
      return;
    }

    const rawIdempotencyKey = String(
      req.headers['idempotency-key'] || req.headers['x-idempotency-key'] || req.body?.idempotency_key || ''
    ).trim();
    if (!rawIdempotencyKey || rawIdempotencyKey.length > 200) {
      res.status(400).json({ message: 'A valid Idempotency-Key header is required' });
      return;
    }
    const idempotencyKey = `lead_package:${rawIdempotencyKey}`;

    const existing = await db.query(
      `SELECT * FROM provider.lead_package_orders
       WHERE provider_id = $1 AND idempotency_key = $2 LIMIT 1`,
      [provider.id, idempotencyKey]
    );
    if (existing.rows[0]) {
      await respondLeadPackageOrder(res, db, existing.rows[0], { packageId: String(packageId) });
      return;
    }

    const pkgRes = await db.query(
      `SELECT * FROM provider.lead_packages WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1`,
      [packageId]
    );
    const pkg = pkgRes.rows[0];
    if (!pkg || pkg.status !== 'active') {
      res.status(404).json({ message: 'Active lead package not found' });
      return;
    }

    const price = Money.from(pkg.price).round();
    const credits = Number(pkg.credits);
    if (!price.isPositive() || String(pkg.currency || 'INR').toUpperCase() !== 'INR') {
      res.status(400).json({ message: 'Lead package price is not payable' });
      return;
    }
    if (!Number.isSafeInteger(credits) || credits <= 0) {
      res.status(400).json({ message: 'Lead package has an invalid credit quantity' });
      return;
    }

    const credentials = getRazorpayCredentials();
    const razorpay = createRazorpayClient(credentials);
    const rzpOrder = await razorpay.orders.create({
      amount: Money.toPaise(price),
      currency: 'INR',
      receipt: `lead_${provider.id.slice(-12)}_${Date.now()}`,
      notes: { provider_id: String(provider.id), purpose: 'LEAD_PACKAGE' },
    });

    let orderRes;
    try {
      orderRes = await db.query(
        `INSERT INTO provider.lead_package_orders (
           provider_id, package_id, credits, amount, currency, status,
           razorpay_order_id, idempotency_key
         ) VALUES ($1, $2, $3, $4, 'INR', 'pending', $5, $6)
         RETURNING *`,
        [provider.id, pkg.id, credits, price.toPg(), rzpOrder.id, idempotencyKey]
      );
    } catch (error: any) {
      if (error?.code !== '23505' || error?.constraint !== 'uq_lead_package_orders_idempotency') {
        throw error;
      }
      const replay = await db.query(
        `SELECT * FROM provider.lead_package_orders
         WHERE provider_id = $1 AND idempotency_key = $2 LIMIT 1`,
        [provider.id, idempotencyKey]
      );
      if (!replay.rows[0]) throw error;
      await respondLeadPackageOrder(res, db, replay.rows[0], { packageId: String(pkg.id), amount: price, credits });
      return;
    }

    res.status(201).json({
      success: true,
      order: rzpOrder,
      razorpayOrder: rzpOrder,
      dbOrderId: orderRes.rows[0].id,
      key_id: credentials.keyId,
      amount: rzpOrder.amount,
      currency: rzpOrder.currency,
    });
  } catch (error: any) {
    respondPaymentError(res, error);
  }
};

export const verifyLeadPackagePayment = async (req: any, res: Response): Promise<void> => {
  const client = await getDb().connect();

  try {
    const db = getDb();
    const userIdStr = String(req.user?.id || req.user?._id);
    const provider = await ProviderRepository.findByUserId(userIdStr);
    if (!provider) {
      res.status(404).json({ message: 'Provider not found' });
      return;
    }

    const {
      razorpay_order_id: orderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: signature,
      dbOrderId,
    } = req.body;
    if (!dbOrderId || !orderId || !paymentId || !signature) {
      res.status(400).json({ message: 'Missing required payment verification parameters' });
      return;
    }

    const orderRes = await db.query(
      `SELECT * FROM provider.lead_package_orders
       WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1) AND provider_id = $2 LIMIT 1`,
      [String(dbOrderId), provider.id]
    );

    const storedOrder = orderRes.rows[0];
    if (!storedOrder) {
      res.status(404).json({ message: 'Lead package order not found or does not belong to this provider' });
      return;
    }

    if (storedOrder.status === 'paid') {
      if (storedOrder.razorpay_order_id !== String(orderId) || storedOrder.razorpay_payment_id !== String(paymentId)) {
        res.status(409).json({ message: 'Lead package order is already bound to another payment' });
        return;
      }
      const grantRes = await db.query(
        `SELECT provider_id, credits, razorpay_payment_id
         FROM provider.lead_package_credit_grants WHERE order_id = $1 LIMIT 1`,
        [storedOrder.id]
      );
      const grant = grantRes.rows[0];
      if (
        !grant ||
        String(grant.provider_id) !== provider.id ||
        Number(grant.credits) !== Number(storedOrder.credits) ||
        String(grant.razorpay_payment_id) !== String(paymentId)
      ) {
        res.status(409).json({ message: 'Lead package order is paid but its credit grant is missing or inconsistent' });
        return;
      }
      res.json({ success: true, alreadyProcessed: true, message: 'Lead package payment was already processed' });
      return;
    }

    const verified = await verifyCheckoutPayment(
      { orderId: String(orderId), paymentId: String(paymentId), signature: String(signature) },
      {
        id: storedOrder.id,
        providerId: provider.id,
        razorpayOrderId: storedOrder.razorpay_order_id,
        amount: storedOrder.amount,
        currency: storedOrder.currency,
      }
    );

    await client.query('BEGIN');
    const lockedOrderRes = await client.query(
      `SELECT * FROM provider.lead_package_orders WHERE id = $1 FOR UPDATE`,
      [storedOrder.id]
    );
    const order = lockedOrderRes.rows[0];

    if (!order || order.provider_id !== provider.id || order.razorpay_order_id !== verified.orderId) {
      await client.query('ROLLBACK');
      res.status(409).json({ message: 'Lead package order changed during verification' });
      return;
    }
    if (!['pending', 'paid'].includes(order.status)) {
      await client.query('ROLLBACK');
      res.status(409).json({ message: 'Lead package order is not payable' });
      return;
    }
    if (order.razorpay_payment_id && order.razorpay_payment_id !== verified.paymentId) {
      await client.query('ROLLBACK');
      res.status(409).json({ message: 'Lead package order is already bound to another payment' });
      return;
    }

    const credits = Number(order.credits);
    if (!Number.isSafeInteger(credits) || credits <= 0) {
      await client.query('ROLLBACK');
      res.status(409).json({ message: 'Stored lead package quantity is invalid' });
      return;
    }

    let creditsGranted = false;
    const existingGrant = await client.query(
      `SELECT provider_id, credits, razorpay_payment_id
       FROM provider.lead_package_credit_grants WHERE order_id = $1 LIMIT 1`,
      [order.id]
    );
    if (existingGrant.rows[0]) {
      const grant = existingGrant.rows[0];
      if (
        String(grant.provider_id) !== provider.id ||
        Number(grant.credits) !== credits ||
        String(grant.razorpay_payment_id) !== verified.paymentId
      ) {
        await client.query('ROLLBACK');
        res.status(409).json({ message: 'Stored lead package credit grant is inconsistent' });
        return;
      }
    } else {
      const grant = await client.query(
        `INSERT INTO provider.lead_package_credit_grants (
           order_id, provider_id, credits, razorpay_payment_id
         ) VALUES ($1, $2, $3, $4)
         RETURNING order_id`,
        [order.id, provider.id, credits, verified.paymentId]
      );
      if (!grant.rows[0]) {
        throw new Error('Lead package credit grant was not persisted');
      }
      await LeadRepository.addLeadCredits(provider.id, credits, order.id, client);
      creditsGranted = true;
    }

    await client.query(
      `UPDATE provider.lead_package_orders
       SET status = 'paid', razorpay_payment_id = $1, updated_at = NOW()
       WHERE id = $2`,
      [verified.paymentId, order.id]
    );
    await client.query('COMMIT');

    await broadcastLeadBalanceUpdate(provider.id);
    res.json({
      success: true,
      message: creditsGranted ? 'Lead package purchased successfully' : 'Lead package payment already processed',
    });
  } catch (error: any) {
    await client.query('ROLLBACK').catch(() => {});
    respondPaymentError(res, error);
  } finally {
    client.release();
  }
};

export const getProviderLeadBalanceAndHistory = async (req: any, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const userIdStr = String(req.user?.id || req.user?._id);
    const provider = await ProviderRepository.findByUserId(userIdStr);
    if (!provider) {
      res.status(404).json({ message: 'Provider not found' });
      return;
    }

    const balanceInfo = await getLeadBalance(provider.id);

    const txRes = await db.query(
      `SELECT * FROM provider.lead_transactions
       WHERE provider_id = $1
       ORDER BY created_at DESC
       LIMIT 50`,
      [provider.id]
    );

    res.json({
      ...balanceInfo,
      transactions: txRes.rows
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const adminAdjustLeads = async (req: any, res: Response): Promise<void> => {
  try {
    const { providerId } = req.body;
    // The admin screen sends `amount`, the API contract is `credits`. Both mean
    // the same thing: a signed number of lead credits (+ grants, - revokes).
    const rawCredits = req.body.credits !== undefined ? req.body.credits : req.body.amount;
    const reason = String(req.body.reason || '').trim();

    if (!providerId) {
      res.status(400).json({ message: 'providerId is required' });
      return;
    }
    if (rawCredits === undefined || rawCredits === null || rawCredits === '') {
      res.status(400).json({ message: 'credits (or amount) is required' });
      return;
    }

    const credits = Number(rawCredits);
    if (!Number.isSafeInteger(credits) || credits === 0) {
      res.status(400).json({ message: 'credits must be a non-zero whole number (+ to grant, - to revoke)' });
      return;
    }
    if (reason.length < 3) {
      res.status(400).json({ message: 'A mandatory audit reason is required' });
      return;
    }

    const provider = await ProviderRepository.findById(String(providerId));
    if (!provider) {
      res.status(404).json({ message: 'Provider not found' });
      return;
    }

    // Fail closed: the acting principal must be a real admin record, never a
    // role claim taken from the request body.
    const adminUser = (req as any).user;
    if (!adminUser || !adminUser._id) {
      res.status(401).json({ message: 'Not authorized' });
      return;
    }
    const adminRole = String(adminUser.admin_role || '').toLowerCase();
    const isSuperOrFinance = adminRole === 'super_admin' || adminRole === 'finance_admin';

    // One credit is worth ₹100 (migration 092), so a large grant is a money
    // decision and needs the same approval as a wallet adjustment.
    const rupeeValue = Math.abs(credits) * LEAD_FEE_CREDIT_VALUE;
    if (rupeeValue > 5000 && !isSuperOrFinance) {
      res.status(403).json({
        message: `Adjusting ${Math.abs(credits)} lead credits (₹${rupeeValue}) requires Super Admin or Finance Manager approval. Current role: ${adminRole || 'unknown'}`,
      });
      return;
    }

    const referenceId = `LADJ_${Date.now()}_${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
    const balanceBefore = Number(provider.lead_balance) || 0;

    let balanceAfter: number;
    try {
      balanceAfter = credits > 0
        ? await LeadRepository.addLeadCredits(provider.id, credits, referenceId, undefined, 'admin_adjustment')
        : await LeadRepository.deductLeadCredits(provider.id, Math.abs(credits), referenceId, undefined, 'admin_adjustment');
    } catch (error: any) {
      const message = String(error?.message || 'Lead adjustment failed');
      if (/insufficient lead credits/i.test(message)) {
        res.status(409).json({ message });
        return;
      }
      throw error;
    }

    // Audit trail: the table has no reason column, so the reason travels
    // inside the value payload. A broken audit write must not fail a ledger
    // change that already happened.
    try {
      await getDb().query(
        `INSERT INTO provider.subscription_audit_logs (
           provider_id, action, old_value, new_value, performed_by
         ) VALUES ($1, 'admin_lead_adjustment', $2, $3, $4)`,
        [
          provider.id,
          JSON.stringify({ lead_balance: balanceBefore, credits, reason, reference_id: referenceId }),
          JSON.stringify({ lead_balance: balanceAfter, credits, reason, reference_id: referenceId }),
          String(adminUser._id),
        ]
      );
    } catch (auditError: any) {
      console.error('[LEAD-PACKAGE] Failed to write the lead adjustment audit row:', auditError.message);
    }

    await broadcastLeadBalanceUpdate(provider.id);
    res.json({
      success: true,
      message: credits > 0
        ? `Granted ${credits} lead credit(s) to ${provider.provider_code || provider.id}`
        : `Revoked ${Math.abs(credits)} lead credit(s) from ${provider.provider_code || provider.id}`,
      credits,
      balanceBefore,
      balanceAfter,
      leadCredits: balanceAfter,
      referenceId,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

export const getLeadPackageDashboardStatsAdmin = async (req: Request, res: Response): Promise<void> => {
  try {
    const db = getDb();

    const pkgRes = await db.query(
      `SELECT COUNT(*)::int as total_packages,
              COUNT(*) FILTER (WHERE status = 'active')::int as active_packages,
              COUNT(*) FILTER (WHERE has_priority_dispatch = TRUE)::int as priority_packages
       FROM provider.lead_packages`
    );

    const orderRes = await db.query(
      `SELECT COUNT(*)::int as packages_sold,
              COALESCE(SUM(amount), 0)::numeric(12,2) as total_revenue
       FROM provider.lead_package_orders
       WHERE status = 'paid'`
    );

    // A partner's lead balance is their lead credits plus their wallet credit
    // converted at the ₹100 lead-fee rate (see leadService.getLeadBalance):
    // one lead credit waives one ₹100 lead fee.
    const balanceRes = await db.query(
      `WITH balances AS (
         SELECT GREATEST(
           COALESCE(lead_balance, 0) + FLOOR((COALESCE(wallet_balance, 0) - COALESCE(reserved_balance, 0) + COALESCE(credit_limit, 0)) / 100),
           0
         )::int AS lead_balance
         FROM provider.providers
         WHERE deleted_at IS NULL
       )
       SELECT COUNT(*) FILTER (WHERE lead_balance > 0 AND lead_balance <= 5)::int as low_lead,
              COUNT(*) FILTER (WHERE lead_balance = 0)::int as zero_lead
       FROM balances`
    );

    const historyRes = await db.query(
      `SELECT o.id, o.provider_id, o.amount, o.credits, o.status, o.currency, o.created_at,
              pkg.name AS package_name,
              p.provider_code,
              u.name AS user_name, u.email AS user_email
       FROM provider.lead_package_orders o
       LEFT JOIN provider.lead_packages pkg ON pkg.id = o.package_id
       LEFT JOIN provider.providers p ON p.id = o.provider_id
       LEFT JOIN auth.users u ON u.id = p.user_id
       ORDER BY o.created_at DESC
       LIMIT 25`
    );

    const pkg = pkgRes.rows[0] || {};
    const ord = orderRes.rows[0] || {};
    const bal = balanceRes.rows[0] || {};

    res.json({
      totalPackages: Number(pkg.total_packages) || 0,
      activePackages: Number(pkg.active_packages) || 0,
      priorityCount: Number(pkg.priority_packages) || 0,
      packagesSold: Number(ord.packages_sold) || 0,
      totalRevenue: Number(ord.total_revenue) || 0,
      lowLeadCount: Number(bal.low_lead) || 0,
      zeroLeadCount: Number(bal.zero_lead) || 0,
      rechargeHistory: historyRes.rows.map((r: any) => ({
        _id: String(r.id),
        provider_id: {
          _id: r.provider_id ? String(r.provider_id) : null,
          provider_code: r.provider_code || null,
          user_id: {
            _id: r.provider_id ? String(r.provider_id) : null,
            name: r.user_name || 'Service Provider',
            email: r.user_email || null,
          },
        },
        packageName: r.package_name || 'Lead Package',
        price: Number(r.amount) || 0,
        currency: r.currency || 'INR',
        totalLeadsGranted: Number(r.credits) || 0,
        paymentStatus: r.status === 'paid' ? 'success' : String(r.status || 'pending'),
        status: r.status === 'paid' ? 'ACTIVE' : String(r.status || 'PENDING').toUpperCase(),
        createdAt: r.created_at,
      })),
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};
