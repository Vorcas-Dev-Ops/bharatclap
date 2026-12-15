import { Request, Response } from 'express';
import { getDb } from '../config/db';
import crypto from 'crypto';
import { Money } from '@bharatclap/shared';
import { AuthRequest } from '../middleware/authMiddleware';
import { ProviderRepository } from '../repositories/providerRepository';

// ── Checkout bounds ────────────────────────────────────────────────────────
// A cart is a shopping basket, not a bulk-import tool. Both bounds are
// enforced BEFORE any database work so an oversized cart cannot be used to
// amplify the catalogue lookup below.
const MAX_CART_LINES = 50;
const MAX_QUANTITY_PER_LINE = 20;

// `provider.kit_orders.status` is a VARCHAR(20); a longer value would abort
// the UPDATE with a driver error and surface as a 500 instead of a 400.
const ORDER_STATUS_PATTERN = /^[A-Za-z _-]{1,20}$/;

/**
 * The provider profile of the CALLER.
 *
 * The provider id is derived from the authenticated session, never from the
 * request body. `protect` attaches the profile to `req.provider` for a
 * provider principal; the repository lookup is the fallback for a session that
 * predates the profile row.
 */
const resolveCallerProvider = async (req: AuthRequest) => {
  const attached = (req as any).provider;
  if (attached && attached.id) return attached;

  const userId = String(req.user?.id || req.user?._id || '');
  if (!userId) return null;
  return ProviderRepository.findByUserId(userId);
};

/**
 * The provider's ORDER list.
 *
 * Two tables feed it, because there are two kinds of provider order:
 *
 *   - `provider.kit_orders`       — a starter kit bought from the admin hub
 *                                   (the admin "Starter Kit > Orders" tab);
 *   - `provider.provider_orders`  — an EQUIPMENT order placed by the provider
 *                                   in the shop (`order_type = 'accessory'`),
 *                                   which is what this service's checkout
 *                                   creates.
 *
 * The scoping is the important part: a provider principal sees ONLY their own
 * rows, filtered by the provider id taken from the session. The list used to be
 * public and unscoped, so every kit order on the platform (provider code, kit
 * price, status) was readable by anyone who could reach the gateway. The admin
 * Starter Kit screen still sees the full list.
 */
export const getKitOrders = async (req: Request, res: Response) => {
  try {
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;
    const offset = (page - 1) * limit;
    const pool = getDb();

    const role = String((req as any).user?.role || '').toLowerCase();
    const isAdminPrincipal = role === 'admin' || role === 'super_admin';
    const callerProviderId = isAdminPrincipal ? null : (req as any).provider?.id || null;

    if (!isAdminPrincipal && !callerProviderId) {
      // Authenticated, but not a provider with a profile: no orders to show.
      res.json({ data: [], total: 0, page, limit, pages: 0 });
      return;
    }

    // `$3` is the provider scope: NULL for an admin principal (every row),
    // the caller's own provider id otherwise.
    const scope = '$3::uuid IS NULL OR ko.provider_id = $3';
    const params: any[] = [limit, offset, callerProviderId];

    const [ordersRes, countRes] = await Promise.all([
      pool.query(
        `SELECT * FROM (
           SELECT ko.id, ko.provider_id, ko.kit_id, ko.status, sk.name AS kit_name,
                  sk.price AS kit_price, p.provider_code, ko.created_at, ko.updated_at,
                  'starter_kit'::text AS order_type, NULL::jsonb AS items, sk.currency
           FROM provider.kit_orders ko
           LEFT JOIN provider.starter_kits sk ON sk.id = ko.kit_id
           LEFT JOIN provider.providers p ON p.id = ko.provider_id
           WHERE ${scope}
           UNION ALL
           SELECT po.id, po.provider_id, NULL::uuid AS kit_id, po.status,
                  NULL::text AS kit_name, po.total_amount AS kit_price,
                  p.provider_code, po.created_at, po.updated_at,
                  'accessory'::text AS order_type, po.items, po.currency
           FROM provider.provider_orders po
           LEFT JOIN provider.providers p ON p.id = po.provider_id
           WHERE po.order_type = 'accessory' AND ($3::uuid IS NULL OR po.provider_id = $3)
         ) t
         ORDER BY created_at DESC
         LIMIT $1 OFFSET $2`,
        params
      ),
      pool.query(
        `SELECT COUNT(*) FROM (
           SELECT 1 FROM provider.kit_orders ko WHERE ${scope}
           UNION ALL
           SELECT 1 FROM provider.provider_orders po
           WHERE po.order_type = 'accessory' AND ($3::uuid IS NULL OR po.provider_id = $3)
         ) t`,
        params
      )
    ]);

    const total = Number(countRes.rows[0]?.count) || 0;
    const orders = ordersRes.rows.map(r => {
      const items = Array.isArray(r.items) ? r.items : [];
      const itemNames = items
        .map((it: any) => String(it?.name || '').trim())
        .filter((n: string) => n.length > 0);
      const totalAmount = Number(r.kit_price) || 0;

      return {
        _id: r.id,
        id: r.id,
        provider_id: r.provider_id,
        kit_id: r.kit_id,
        status: r.status,
        // A starter kit has a catalogue name; an equipment order is named
        // after what it contains.
        kit_name: r.order_type === 'accessory' ? (itemNames.join(', ') || 'Equipment order') : r.kit_name,
        kit_price: totalAmount,
        amount: totalAmount,
        total_amount: totalAmount,
        totalAmount: totalAmount,
        currency: r.currency || 'INR',
        items: items.map((it: any) => ({
          id: it?.id ?? null,
          name: it?.name ?? '',
          quantity: Number(it?.quantity) || 1,
          unit_price: Number(it?.unit_price) || 0,
          line_total: Number(it?.line_total) || 0,
        })),
        order_type: r.order_type,
        provider_code: r.provider_code,
        createdAt: r.created_at,
        updatedAt: r.updated_at
      };
    });

    res.json({ data: orders, total, page, limit, pages: Math.ceil(total / limit) });
  } catch (error) {
    res.status(500).json({ message: 'Server Error', error });
  }
};

/**
 * The provider's CHECKOUT.
 *
 * The Flutter shop posts here (`POST /api/kit-orders`) and the endpoint did
 * not exist, so every checkout ended in a 404. The obvious "fix" — granting
 * `providers:update` to ordinary providers — would hand every partner an
 * admin capability, so the endpoint is instead provider-owned:
 *
 *   - the provider id comes from the session, never from the body;
 *   - the PRICE of every line is resolved from the catalogue on the server,
 *     so a client cannot order a ₹40,000 kit for ₹1 by editing its payload;
 *   - the client may send `name`/`price`/`amount`, and they are IGNORED;
 *   - no admin permission is involved at all.
 *
 * The order is written to `provider.provider_orders` with
 * `order_type = 'accessory'`: it is the provider order table that carries the
 * line items, the money columns and an idempotency key, and it is what the
 * list above reads back.
 */
export const createKitOrder = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const role = String(req.user?.role || '').toLowerCase();
    if (role !== 'provider') {
      res.status(403).json({
        success: false,
        code: 'PROVIDER_ONLY',
        message: 'Only a provider account may place an order.',
      });
      return;
    }

    const provider = await resolveCallerProvider(req);
    if (!provider) {
      res.status(404).json({ success: false, message: 'Provider profile not found' });
      return;
    }

    // A partner whose application has not cleared KYC may not order. Either
    // signal counts: the KYC decision or the onboarding decision.
    const kycVerified = String((provider as any).kyc_status || '').toLowerCase() === 'verified';
    const onboardingApproved = String((provider as any).onboarding_status || '').toUpperCase() === 'APPROVED';
    if (!kycVerified && !onboardingApproved) {
      res.status(403).json({
        success: false,
        code: 'PROVIDER_NOT_APPROVED',
        message: 'Your account must be approved before you can place an order.',
      });
      return;
    }

    const rawItems = Array.isArray(req.body?.items) ? req.body.items : [];
    if (rawItems.length === 0) {
      res.status(400).json({ success: false, message: 'items must be a non-empty array' });
      return;
    }
    if (rawItems.length > MAX_CART_LINES) {
      res.status(400).json({
        success: false,
        message: `An order may contain at most ${MAX_CART_LINES} different items`,
      });
      return;
    }

    // An idempotency key is optional (the mobile client does not send one),
    // but when it IS sent the same key must not create a second order. The
    // replay is resolved BEFORE the catalogue lookup, so a retried request
    // returns the order it already made instead of pricing the cart again.
    const rawIdempotencyKey = String(
      req.headers['idempotency-key'] || req.headers['x-idempotency-key'] || req.body?.idempotency_key || ''
    ).trim();
    const idempotencyKey = rawIdempotencyKey
      ? `equipment:${rawIdempotencyKey.slice(0, 200)}`
      : null;

    const pool = getDb();

    if (idempotencyKey) {
      const replayRes = await pool.query(
        `SELECT * FROM provider.provider_orders
         WHERE provider_id = $1 AND order_type = 'accessory' AND idempotency_key = $2
         LIMIT 1`,
        [provider.id, idempotencyKey]
      );
      if (replayRes.rows[0]) {
        res.status(200).json({ success: true, replayed: true, order: replayRes.rows[0] });
        return;
      }
    }

    const lines: Array<Record<string, unknown>> = [];
    let total = Money.zero();

    for (const raw of rawItems) {
      const itemId = String(raw?.id ?? '').trim();
      if (!itemId) {
        res.status(400).json({ success: false, message: 'Every order line must reference a catalogue item' });
        return;
      }

      const requestedQuantity = Number(raw?.quantity ?? 1);
      const quantity = Number.isSafeInteger(requestedQuantity) && requestedQuantity > 0
        ? Math.min(requestedQuantity, MAX_QUANTITY_PER_LINE)
        : 1;

      // The catalogue is the only source of truth for what a thing costs.
      // `name` and `price` sent by the client are deliberately not read.
      const catalogueRes = await pool.query(
        `SELECT id, name, price, currency
         FROM catalog.accessories
         WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1)
           AND status = 'active'
         LIMIT 1`,
        [itemId]
      );
      const catalogueItem = catalogueRes.rows[0];
      if (!catalogueItem) {
        res.status(400).json({
          success: false,
          code: 'ITEM_UNAVAILABLE',
          message: `Item ${itemId} is not available for order`,
        });
        return;
      }

      const unitPrice = Money.from(String(catalogueItem.price));
      const lineTotal = unitPrice.mul(quantity);
      total = total.add(lineTotal);

      lines.push({
        id: catalogueItem.id,
        name: catalogueItem.name,
        unit_price: unitPrice.toPg(),
        quantity,
        line_total: lineTotal.toPg(),
      });
    }

    const grandTotal = total.round();
    if (!grandTotal.isPositive()) {
      res.status(400).json({ success: false, message: 'The order total must be greater than zero' });
      return;
    }

    const insertRes = await pool.query(
      `INSERT INTO provider.provider_orders (
         provider_id, order_type, items, total_amount, currency, status, idempotency_key
       ) VALUES ($1, 'accessory', $2::jsonb, $3, 'INR', 'pending', $4)
       RETURNING *`,
      [provider.id, JSON.stringify(lines), grandTotal.toPg(), idempotencyKey]
    );

    const order = insertRes.rows[0];
    res.status(201).json({
      success: true,
      order: {
        _id: order.id,
        id: order.id,
        provider_id: order.provider_id,
        status: order.status,
        items: lines,
        total_amount: Number(order.total_amount) || grandTotal.toNumber(),
        currency: order.currency || 'INR',
        createdAt: order.created_at,
      },
      message: 'Order placed successfully',
    });
  } catch (error: any) {
    // A concurrent request with the same idempotency key wins the insert.
    if (error?.code === '23505') {
      res.status(409).json({
        success: false,
        code: 'DUPLICATE_ORDER',
        message: 'This order has already been placed.',
      });
      return;
    }
    res.status(500).json({ message: 'Server Error', error });
  }
};

/**
 * The admin status update.
 *
 * It moves an order through its lifecycle, so it is admin-only and
 * permissioned (`providers:update`). An order id may name a row in either
 * order table, so both are tried.
 */
export const updateKitOrder = async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    if (status !== undefined && status !== null) {
      const candidate = String(status);
      if (!ORDER_STATUS_PATTERN.test(candidate)) {
        res.status(400).json({ message: 'Invalid order status' });
        return;
      }
    }

    const pool = getDb();

    const kitOrderRes = await pool.query(
      `UPDATE provider.kit_orders
       SET status = COALESCE($1, status), updated_at = NOW()
       WHERE id = public.try_uuid($2) OR legacy_mongo_id = $2
       RETURNING *`,
      [status, id]
    );

    const row = kitOrderRes.rows[0] || (await pool.query(
      `UPDATE provider.provider_orders
       SET status = COALESCE($1, status), updated_at = NOW()
       WHERE (id = public.try_uuid($2) OR legacy_mongo_id = $2) AND order_type = 'accessory'
       RETURNING *`,
      [status, id]
    )).rows[0];

    if (!row) return res.status(404).json({ message: 'Not found' });
    res.json({
      _id: row.id,
      id: row.id,
      provider_id: row.provider_id,
      kit_id: row.kit_id ?? null,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    });
  } catch (error) {
    res.status(500).json({ message: 'Server Error', error });
  }
};

// For testing purposes
export const createDummyOrder = async (req: Request, res: Response) => {
  try {
    const pool = getDb();
    // Find any provider and any kit to link
    const pRes = await pool.query(`SELECT id FROM provider.providers LIMIT 1`);
    const kRes = await pool.query(`SELECT id FROM provider.starter_kits LIMIT 1`);

    if (pRes.rowCount === 0 || kRes.rowCount === 0) {
      return res.status(400).json({ message: 'Missing provider or starter kit' });
    }

    const result = await pool.query(
      `INSERT INTO provider.kit_orders (
         provider_id, kit_id, status
       ) VALUES ($1, $2, 'pending')
       RETURNING *`,
      [pRes.rows[0].id, kRes.rows[0].id]
    );

    const r = result.rows[0];
    res.status(201).json({
      _id: r.id,
      id: r.id,
      orderId: `KITORDER-${crypto.randomUUID().slice(0, 6).toUpperCase()}`,
      provider_id: r.provider_id,
      kit_id: r.kit_id,
      status: r.status,
      createdAt: r.created_at
    });
  } catch (error) {
    res.status(500).json({ message: 'Server Error', error });
  }
};
