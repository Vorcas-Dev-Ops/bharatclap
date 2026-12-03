import { Response } from 'express';
import { AuthRequest } from '../../middleware/authMiddleware';
import { getDb } from '../../config/db';
import { ProviderRepository } from '../../repositories/providerRepository';
import { ProviderServiceRepository } from '../../repositories/providerServiceRepository';
import { getCatalogBatch, getUsersBatch } from '../../utils/internalApi';
import { Money } from '@bharatclap/shared';
import {
  createRazorpayClient,
  getRazorpayCredentials,
  ProviderPaymentVerificationError,
  verifyCheckoutPayment,
} from '../../services/providerPaymentVerification';
import axios from 'axios';

const CATALOG_SERVICE_URL = process.env.CATALOG_SERVICE_URL || 'http://127.0.0.1:5002';

class OnboardingOrderError extends Error {
  constructor(message: string, public readonly statusCode: number) {
    super(message);
    this.name = 'OnboardingOrderError';
  }
}

const readMoney = (value: unknown, label: string, allowZero = true): Money => {
  let amount: Money;
  try {
    amount = Money.from(value as string | number).round();
  } catch {
    throw new OnboardingOrderError(`${label} is invalid`, 400);
  }

  if ((!allowZero && !amount.isPositive()) || amount.isNegative()) {
    throw new OnboardingOrderError(`${label} is invalid`, 400);
  }
  return amount;
};

// GET /api/providers/onboarding/starter-kit
export const getOnboardingStarterKit = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const kitRes = await db.query(
      `SELECT * FROM provider.starter_kits WHERE status = 'active' ORDER BY created_at DESC LIMIT 1`
    );
    const kit = kitRes.rows[0];
    if (!kit) {
      res.status(404).json({ message: 'No active starter kit found' });
      return;
    }

    const items = typeof kit.items === 'string' ? JSON.parse(kit.items) : (kit.items || []);
    const sizes = typeof kit.sizes === 'string' ? JSON.parse(kit.sizes) : (kit.sizes || []);
    const images = typeof kit.images === 'string' ? JSON.parse(kit.images) : (kit.images || {});

    const price = readMoney(kit.price, 'Starter kit price', false);
    const gstRate = readMoney(kit.gst, 'Starter kit GST rate');
    if (gstRate.gt(Money.from(100))) {
      throw new OnboardingOrderError('Starter kit GST rate is invalid', 400);
    }
    const delivery = readMoney(kit.delivery, 'Delivery charge');
    const convenience = readMoney(kit.convenience, 'Convenience charge');
    const gstAmount = Money.percentage(price, gstRate.toNumber()).round();
    const grandTotal = price.add(gstAmount).add(delivery).add(convenience).round();

    res.json({
      ...kit,
      _id: kit.id,
      id: kit.id,
      name: kit.name || 'Provider Starter Kit',
      description: kit.description || '',
      price: price.toNumber(),
      gst: gstRate.toNumber(),
      delivery: delivery.toNumber(),
      convenience: convenience.toNumber(),
      pricing: {
        kitBase: price.toNumber(),
        kitGst: gstAmount.toNumber(),
        delivery: delivery.toNumber(),
        convenience: convenience.toNumber(),
        grandTotal: grandTotal.toNumber(),
      },
      estimatedDays: kit.estimated_days ?? kit.estimatedDays ?? 3,
      shippingPartner: kit.shipping_partner || kit.shippingPartner || 'Courier',
      enableLiveTracking: kit.enable_live_tracking ?? kit.enableLiveTracking ?? true,
      paymentMandatory: kit.payment_mandatory ?? kit.paymentMandatory ?? true,
      allowRegistrationWithoutPayment: kit.allow_registration_without_payment ?? kit.allowRegistrationWithoutPayment ?? false,
      autoActivateAfterPayment: kit.auto_activate_after_payment ?? kit.autoActivateAfterPayment ?? true,
      requireAdminApproval: kit.require_admin_approval ?? kit.requireAdminApproval ?? false,
      items,
      sizes,
      images,
    });
  } catch (error: any) {
    if (error instanceof OnboardingOrderError) {
      res.status(error.statusCode).json({ success: false, message: error.message });
      return;
    }
    res.status(500).json({ message: 'Starter kit details are temporarily unavailable' });
  }
};

// GET /api/providers/onboarding/accessories
export const getOnboardingAccessories = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userIdStr = String(req.user?.id || req.user?._id);
    const provider = await ProviderRepository.findByUserId(userIdStr);
    if (!provider) {
      res.status(404).json({ message: 'Provider not found' });
      return;
    }

    const providerServices = await ProviderServiceRepository.getServicesForProvider(provider.id);
    const subserviceIds = [...new Set(providerServices.flatMap(s => s.subservice_ids).map(String))];

    let categoryIds: string[] = [];

    if (subserviceIds.length > 0) {
      const catalogData = await getCatalogBatch(subserviceIds, [], [], []);
      const subservices = catalogData?.subservices || [];

      const serviceIds: string[] = [
        ...new Set<string>(
          (subservices as any[])
            .map((s) => s.service_id?.toString() as string)
            .filter((id): id is string => Boolean(id))
        ),
      ];

      if (serviceIds.length > 0) {
        const catalogData2 = await getCatalogBatch([], serviceIds, [], []);
        const services = catalogData2?.services || [];
        categoryIds = [
          ...new Set<string>(
            (services as any[])
              .map((s) => s.category_id?.toString() as string)
              .filter((id): id is string => Boolean(id))
          ),
        ];
      }
    }

    let url = `${CATALOG_SERVICE_URL}/api/accessories?status=active`;
    if (categoryIds.length > 0) {
      url += `&category=${categoryIds[0]}`;
    }

    let data: any;
    try {
      ({ data } = await axios.get(url, { timeout: 3000 }));
    } catch {
      throw new OnboardingOrderError('Accessories are temporarily unavailable', 502);
    }
    if (!Array.isArray(data)) {
      throw new OnboardingOrderError('Accessories are temporarily unavailable', 502);
    }

    const items = data
      .filter((item: any) => item?.status === 'active' && String(item?.currency || 'INR').toUpperCase() === 'INR')
      .map((item: any) => {
        const price = readMoney(item.price, 'Accessory price', false);
        return {
          _id: String(item.id || item._id),
          title: String(item.title || item.name || 'Accessory'),
          description: String(item.description || ''),
          image: item.image || '',
          price: price.toNumber(),
          currency: 'INR',
          status: 'active',
        };
      });
    res.json(items);
  } catch (error: any) {
    if (error instanceof OnboardingOrderError) {
      res.status(error.statusCode).json({ success: false, message: error.message });
      return;
    }
    res.status(500).json({ message: error.message });
  }
};

interface IProviderOrderAccessoryItem {
  accessory_id: string;
  requested_accessory_id?: string;
  name: string;
  quantity: number;
  unit_price: number;
  total_price: number;
}

interface OnboardingAccessorySelection {
  accessory_id: string;
  quantity: number;
}

interface OnboardingQuote {
  kit: { id: string; name: string; size: string };
  kitBase: Money;
  kitGst: Money;
  delivery: Money;
  convenience: Money;
  gstRate: Money;
  accessoryItems: IProviderOrderAccessoryItem[];
  accessorySubtotal: Money;
  accessoryGst: Money;
  grandTotal: Money;
}

export const parseOnboardingAccessorySelection = (accessories: unknown): OnboardingAccessorySelection[] => {
  if (accessories === undefined || accessories === null) return [];
  if (!Array.isArray(accessories) || accessories.length > 20) {
    throw new OnboardingOrderError('A maximum of 20 accessories can be ordered', 400);
  }

  const selections = accessories.map((item: any): OnboardingAccessorySelection => {
    const accessoryId = typeof item?.accessory_id === 'string' ? item.accessory_id.trim() : '';
    const quantity = item?.quantity;
    if (!accessoryId || typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 20) {
      throw new OnboardingOrderError('Accessory selections and quantities are invalid', 400);
    }
    return { accessory_id: accessoryId, quantity };
  });

  if (new Set(selections.map((item) => item.accessory_id)).size !== selections.length) {
    throw new OnboardingOrderError('Accessory selections are invalid or duplicated', 400);
  }

  return selections.sort((a, b) => a.accessory_id.localeCompare(b.accessory_id));
};

const priceOnboardingAccessories = async (
  selections: OnboardingAccessorySelection[],
  gstRate: Money
): Promise<{
  items: IProviderOrderAccessoryItem[];
  subtotal: Money;
  gst: Money;
}> => {
  if (selections.length === 0) {
    return { items: [], subtotal: Money.zero(), gst: Money.zero() };
  }

  const catalogItems = await Promise.all(selections.map(async ({ accessory_id }) => {
    try {
      const { data } = await axios.get(
        `${CATALOG_SERVICE_URL}/api/accessories/${encodeURIComponent(accessory_id)}`,
        { timeout: 3000 }
      );
      return data;
    } catch (error: any) {
      if (error?.response?.status === 404) {
        throw new OnboardingOrderError('One or more selected accessories are unavailable', 400);
      }
      throw new OnboardingOrderError('Accessory pricing is temporarily unavailable', 502);
    }
  }));

  const items: IProviderOrderAccessoryItem[] = [];
  let subtotal = Money.zero();

  for (let index = 0; index < selections.length; index += 1) {
    const selection = selections[index];
    const accessory = catalogItems[index];
    if (!accessory || accessory.status !== 'active' || String(accessory.currency || 'INR').toUpperCase() !== 'INR') {
      throw new OnboardingOrderError('One or more selected accessories are unavailable', 400);
    }

    const unitPrice = readMoney(accessory.price, 'Accessory price', false);
    const totalPrice = unitPrice.mul(selection.quantity).round();
    subtotal = subtotal.add(totalPrice);
    items.push({
      accessory_id: String(accessory.id || accessory._id || selection.accessory_id),
      requested_accessory_id: selection.accessory_id,
      name: String(accessory.title || accessory.name || 'Accessory'),
      quantity: selection.quantity,
      unit_price: unitPrice.toNumber(),
      total_price: totalPrice.toNumber(),
    });
  }

  return { items, subtotal, gst: Money.percentage(subtotal, gstRate.toNumber()).round() };
};

const buildOnboardingQuote = async (
  db: ReturnType<typeof getDb>,
  kitId: string,
  kitSize: string,
  accessories: unknown
): Promise<OnboardingQuote> => {
  const selections = parseOnboardingAccessorySelection(accessories);
  const kitRes = await db.query(
    `SELECT * FROM provider.starter_kits WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1`,
    [kitId]
  );
  const kit = kitRes.rows[0];
  if (!kit || kit.status !== 'active') {
    throw new OnboardingOrderError('Active starter kit not found', 404);
  }
  if (String(kit.currency || 'INR').toUpperCase() !== 'INR') {
    throw new OnboardingOrderError('Starter kit currency is not supported', 400);
  }

  const sizes = typeof kit.sizes === 'string' ? JSON.parse(kit.sizes) : (kit.sizes || []);
  if (!Array.isArray(sizes) || sizes.length === 0) {
    throw new OnboardingOrderError('Starter kit sizes are not configured', 400);
  }
  const selectedSize = sizes.find((size: any) => String(size?.size) === kitSize);
  const selectedStock = Number(selectedSize?.stock ?? 0);
  if (!selectedSize || selectedSize.active === false || !Number.isSafeInteger(selectedStock) || selectedStock <= 0) {
    throw new OnboardingOrderError('Selected starter kit size is unavailable', 400);
  }

  const kitBase = readMoney(kit.price, 'Starter kit price', false);
  const gstRate = readMoney(kit.gst, 'Starter kit GST rate');
  if (gstRate.gt(Money.from(100))) {
    throw new OnboardingOrderError('Starter kit GST rate is invalid', 400);
  }
  const kitGst = Money.percentage(kitBase, gstRate.toNumber()).round();
  const delivery = readMoney(kit.delivery, 'Delivery charge');
  const convenience = readMoney(kit.convenience, 'Convenience charge');
  const pricedAccessories = await priceOnboardingAccessories(selections, gstRate);
  const grandTotal = kitBase
    .add(kitGst)
    .add(delivery)
    .add(convenience)
    .add(pricedAccessories.subtotal)
    .add(pricedAccessories.gst)
    .round();

  return {
    kit: { id: String(kit.id), name: String(kit.name || 'Provider Starter Kit'), size: kitSize },
    kitBase,
    kitGst,
    delivery,
    convenience,
    gstRate,
    accessoryItems: pricedAccessories.items,
    accessorySubtotal: pricedAccessories.subtotal,
    accessoryGst: pricedAccessories.gst,
    grandTotal,
  };
};

const serializeOnboardingBreakdown = (quote: OnboardingQuote) => ({
  kitBase: quote.kitBase.toNumber(),
  kitGst: quote.kitGst.toNumber(),
  delivery: quote.delivery.toNumber(),
  convenience: quote.convenience.toNumber(),
  accSubtotal: quote.accessorySubtotal.toNumber(),
  accGst: quote.accessoryGst.toNumber(),
  grandTotal: quote.grandTotal.toNumber(),
});

export const onboardingOrderMatchesRequest = (
  order: any,
  request: { kitId: string; kitSize: string; accessories: OnboardingAccessorySelection[] }
): boolean => {
  try {
    const storedAmount = Money.from(order.total_amount).round();
    if (!storedAmount.isPositive() || String(order.currency || 'INR').toUpperCase() !== 'INR') return false;

    const storedItems = typeof order.items === 'string' ? JSON.parse(order.items) : (order.items || {});
    if (
      (String(storedItems?.kit?.kit_id) !== request.kitId && String(storedItems?.kit?.requested_kit_id) !== request.kitId) ||
      String(storedItems?.kit?.size) !== request.kitSize
    ) {
      return false;
    }

    const storedAccessories = Array.isArray(storedItems?.accessories) ? storedItems.accessories : [];
    if (storedAccessories.length !== request.accessories.length) return false;

    for (const expected of request.accessories) {
      const stored = storedAccessories.find((item: any) =>
        String(item?.accessory_id) === expected.accessory_id || String(item?.requested_accessory_id) === expected.accessory_id
      );
      if (!stored || Number(stored?.quantity) !== expected.quantity) return false;
      const unitPrice = Money.from(stored.unit_price).round();
      const totalPrice = Money.from(stored.total_price).round();
      if (!unitPrice.isPositive() || unitPrice.mul(expected.quantity).round().toPg() !== totalPrice.toPg()) return false;
    }

    if (storedItems?.pricing) {
      const storedGrandTotal = Money.from(storedItems.pricing.grandTotal).round();
      if (storedGrandTotal.toPg() !== storedAmount.toPg()) return false;
    }

    return true;
  } catch {
    return false;
  }
};

export const respondOnboardingOrder = async (
  res: Response,
  order: any,
  request: { kitId: string; kitSize: string; accessories: OnboardingAccessorySelection[] },
  provider: any
): Promise<void> => {
  if (!onboardingOrderMatchesRequest(order, request)) {
    res.status(409).json({ success: false, message: 'Idempotency key was already used for a different starter kit order' });
    return;
  }

  const storedAmount = Money.from(order.total_amount).round();
  if (order.status === 'paid') {
    if (!order.razorpay_payment_id || provider.kit_payment_status !== 'PAID') {
      res.status(409).json({ success: false, message: 'Starter kit order is paid but its payment binding is missing or inconsistent' });
      return;
    }
    res.json({
      success: true,
      alreadyProcessed: true,
      message: 'Starter kit payment was already processed',
      dbOrderId: order.id,
      amount: storedAmount.toNumber(),
      amountPaise: Money.toPaise(storedAmount),
      currency: 'INR',
    });
    return;
  }

  if (provider.kit_payment_status === 'PAID' || provider.kit_collection_status === 'COLLECTED') {
    res.status(409).json({ success: false, code: 'KIT_ALREADY_PAID', message: 'Starter kit payment has already been completed.' });
    return;
  }
  if (order.status !== 'pending' || !order.razorpay_order_id) {
    res.status(409).json({ success: false, message: 'Starter kit order is not payable' });
    return;
  }

  const storedItems = typeof order.items === 'string' ? JSON.parse(order.items) : (order.items || {});
  res.json({
    success: true,
    orderId: order.razorpay_order_id,
    amount: Money.toPaise(storedAmount),
    currency: 'INR',
    dbOrderId: order.id,
    key_id: getRazorpayCredentials().keyId,
    breakdown: storedItems?.pricing,
  });
};

// POST /api/providers/onboarding/quote
export const quoteOnboarding = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userIdStr = String(req.user?.id || req.user?._id);
    const provider = await ProviderRepository.findByUserId(userIdStr);
    if (!provider) {
      res.status(404).json({ message: 'Provider not found' });
      return;
    }
    if (provider.onboarding_status !== 'APPROVED') {
      res.status(403).json({ success: false, code: 'PROVIDER_NOT_APPROVED', message: 'Provider application must be approved before kit payment.' });
      return;
    }

    const kitId = String(req.body?.kitId || '').trim();
    const kitSize = String(req.body?.kitSize || '').trim();
    if (!kitId || !kitSize) {
      res.status(400).json({ success: false, message: 'Starter kit and size are required' });
      return;
    }

    const quote = await buildOnboardingQuote(getDb(), kitId, kitSize, req.body?.accessories);
    res.json({
      success: true,
      kit: quote.kit,
      currency: 'INR',
      gstRate: quote.gstRate.toNumber(),
      breakdown: serializeOnboardingBreakdown(quote),
      accessories: quote.accessoryItems,
    });
  } catch (error: any) {
    if (error instanceof OnboardingOrderError || error instanceof ProviderPaymentVerificationError) {
      res.status(error.statusCode).json({ success: false, message: error.message });
      return;
    }
    console.error('[ONBOARDING-QUOTE] Error:', error.message);
    res.status(500).json({ success: false, message: 'Starter kit quote is temporarily unavailable' });
  }
};

// POST /api/providers/onboarding/create-order
export const createOnboardingOrder = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const rawIdempotencyKey = String(
      req.headers['idempotency-key'] || req.headers['x-idempotency-key'] || req.body?.idempotency_key || ''
    ).trim();
    if (!rawIdempotencyKey || rawIdempotencyKey.length > 200) {
      res.status(400).json({ success: false, message: 'A valid Idempotency-Key header is required' });
      return;
    }

    const kitId = String(req.body?.kitId || '').trim();
    const kitSize = String(req.body?.kitSize || '').trim();
    if (!kitId || !kitSize) {
      res.status(400).json({ success: false, message: 'Starter kit and size are required' });
      return;
    }
    const selections = parseOnboardingAccessorySelection(req.body?.accessories);
    const request = { kitId, kitSize, accessories: selections };
    const idempotencyKey = `starter_kit:${rawIdempotencyKey}`;

    const db = getDb();
    const userIdStr = String(req.user?.id || req.user?._id);
    const provider = await ProviderRepository.findByUserId(userIdStr);
    if (!provider) {
      res.status(404).json({ message: 'Provider not found' });
      return;
    }
    if (provider.onboarding_status !== 'APPROVED') {
      res.status(403).json({
        success: false,
        code: 'PROVIDER_NOT_APPROVED',
        message: 'Provider application must be approved by admin before kit payment can be processed.',
      });
      return;
    }

    // Replay is checked before current kit/payment state so a paid purchase remains retryable.
    const existing = await db.query(
      `SELECT * FROM provider.provider_orders
       WHERE provider_id = $1 AND order_type = 'starter_kit' AND idempotency_key = $2
       LIMIT 1`,
      [provider.id, idempotencyKey]
    );
    if (existing.rows[0]) {
      await respondOnboardingOrder(res, existing.rows[0], request, provider);
      return;
    }

    if (provider.kit_collection_status === 'COLLECTED') {
      res.status(409).json({
        success: false,
        code: 'KIT_ALREADY_COMPLETED',
        message: 'Your starter kit has already been paid for and collected.',
      });
      return;
    }
    if (provider.kit_payment_status === 'PAID') {
      res.status(409).json({
        success: false,
        code: 'KIT_ALREADY_PAID',
        message: 'Starter kit payment has already been completed. Please collect your kit at the hub.',
      });
      return;
    }

    const quote = await buildOnboardingQuote(db, kitId, kitSize, selections);
    const replayAfterQuote = await db.query(
      `SELECT * FROM provider.provider_orders
       WHERE provider_id = $1 AND order_type = 'starter_kit' AND idempotency_key = $2
       LIMIT 1`,
      [provider.id, idempotencyKey]
    );
    if (replayAfterQuote.rows[0]) {
      await respondOnboardingOrder(res, replayAfterQuote.rows[0], request, provider);
      return;
    }

    const credentials = getRazorpayCredentials();
    const razorpay = createRazorpayClient(credentials);
    const rzpOrder = await razorpay.orders.create({
      amount: Money.toPaise(quote.grandTotal),
      currency: 'INR',
      receipt: `on_${provider.id.slice(-12)}_${Math.floor(Date.now() / 1000)}`,
      notes: { provider_id: String(provider.id), purpose: 'STARTER_KIT' },
    });

    const itemsPayload = {
      kit: {
        kit_id: quote.kit.id,
        requested_kit_id: kitId,
        kit_name: quote.kit.name,
        price: quote.kitBase.toNumber(),
        size: quote.kit.size,
      },
      accessories: quote.accessoryItems,
      pricing: serializeOnboardingBreakdown(quote),
      razorpay_order_id: rzpOrder.id,
    };

    let orderRes;
    try {
      orderRes = await db.query(
        `INSERT INTO provider.provider_orders (
           provider_id, order_type, items, total_amount, currency, status, idempotency_key, razorpay_order_id
         ) VALUES ($1, 'starter_kit', $2::jsonb, $3, 'INR', 'pending', $4, $5)
         RETURNING *`,
        [provider.id, JSON.stringify(itemsPayload), quote.grandTotal.toPg(), idempotencyKey, rzpOrder.id]
      );
    } catch (error: any) {
      if (error?.code !== '23505' || error?.constraint !== 'uq_provider_orders_idempotency') throw error;
      const replay = await db.query(
        `SELECT * FROM provider.provider_orders
         WHERE provider_id = $1 AND order_type = 'starter_kit' AND idempotency_key = $2
         LIMIT 1`,
        [provider.id, idempotencyKey]
      );
      if (!replay.rows[0]) throw error;
      await respondOnboardingOrder(res, replay.rows[0], request, provider);
      return;
    }

    const providerOrder = orderRes.rows[0];
    if (!providerOrder) throw new Error('Starter kit order was not persisted');
    res.status(201).json({
      success: true,
      orderId: rzpOrder.id,
      amount: Money.toPaise(quote.grandTotal),
      currency: 'INR',
      dbOrderId: providerOrder.id,
      key_id: credentials.keyId,
      breakdown: serializeOnboardingBreakdown(quote),
    });
  } catch (error: any) {
    if (error instanceof OnboardingOrderError || error instanceof ProviderPaymentVerificationError) {
      res.status(error.statusCode).json({ success: false, message: error.message });
      return;
    }
    console.error('[CREATE-ORDER] Error:', error.message);
    res.status(500).json({ success: false, message: 'Starter kit order could not be created' });
  }
};

// POST /api/providers/onboarding/verify-payment
export const verifyOnboardingPayment = async (req: AuthRequest, res: Response): Promise<void> => {
  const db = getDb();
  const client = await db.connect();

  try {
    const userIdStr = String(req.user?.id || req.user?._id);
    const provider = await ProviderRepository.findByUserId(userIdStr);
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }
    if (provider.onboarding_status !== 'APPROVED') {
      res.status(403).json({
        success: false,
        code: 'PROVIDER_NOT_APPROVED',
        message: 'Provider application must be approved by admin before kit payment can be processed.',
      });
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
      `SELECT * FROM provider.provider_orders
       WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1)
         AND provider_id = $2 AND order_type = 'starter_kit' LIMIT 1`,
      [String(dbOrderId), provider.id]
    );
    const storedOrder = orderRes.rows[0];
    if (!storedOrder) {
      res.status(404).json({ message: 'Starter kit order not found or does not belong to this provider' });
      return;
    }

    if (storedOrder.razorpay_order_id !== String(orderId)) {
      res.status(409).json({ message: 'Submitted Razorpay order does not match the starter kit order' });
      return;
    }
    if (storedOrder.status === 'paid') {
      if (storedOrder.razorpay_payment_id !== String(paymentId) || provider.kit_payment_status !== 'PAID') {
        res.status(409).json({ message: 'Starter kit payment binding is inconsistent' });
        return;
      }
      res.json({
        success: true,
        alreadyProcessed: true,
        message: 'Starter kit payment is already verified',
        kit_payment_status: 'PAID',
        kit_payment_id: provider.kit_payment_id,
        kit_payment_date: provider.kit_payment_date,
        kit_collection_id: provider.kit_collection_id,
        kit_collection_status: provider.kit_collection_status || 'PENDING',
      });
      return;
    }
    if (storedOrder.status !== 'pending') {
      res.status(409).json({ message: 'Starter kit order is not payable' });
      return;
    }
    if (storedOrder.razorpay_payment_id && storedOrder.razorpay_payment_id !== String(paymentId)) {
      res.status(409).json({ message: 'Starter kit order is already bound to another payment' });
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
      `SELECT * FROM provider.providers WHERE id = $1 FOR UPDATE`,
      [provider.id]
    );
    const curProvider = providerRes.rows[0];

    if (!order || !curProvider || order.provider_id !== provider.id || order.razorpay_order_id !== verified.orderId) {
      await client.query('ROLLBACK');
      res.status(409).json({ message: 'Starter kit order changed during verification' });
      return;
    }
    if (!['pending', 'paid'].includes(order.status)) {
      await client.query('ROLLBACK');
      res.status(409).json({ message: 'Starter kit order is not payable' });
      return;
    }
    if (
      (order.razorpay_payment_id && order.razorpay_payment_id !== verified.paymentId) ||
      (order.status === 'paid' && order.razorpay_payment_id !== verified.paymentId)
    ) {
      await client.query('ROLLBACK');
      res.status(409).json({ message: 'Starter kit order is already bound to another payment' });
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

    const providerPaymentMatches =
      curProvider.kit_payment_status !== 'PAID' ||
      curProvider.kit_payment_id === verified.paymentId ||
      curProvider.kit_payment_id === order.id;
    if (!providerPaymentMatches) {
      await client.query('ROLLBACK');
      res.status(409).json({ message: 'Provider is already bound to a different starter kit payment' });
      return;
    }

    if (curProvider.kit_payment_status === 'PAID') {
      await client.query('COMMIT');
      res.status(200).json({
        success: true,
        alreadyProcessed: true,
        message: 'Starter kit payment is already verified',
        kit_payment_status: 'PAID',
        kit_payment_id: curProvider.kit_payment_id,
        kit_payment_date: curProvider.kit_payment_date,
        kit_collection_id: curProvider.kit_collection_id,
        kit_collection_status: curProvider.kit_collection_status || 'PENDING',
      });
      return;
    }

    if (curProvider.kit_collection_status === 'COLLECTED') {
      await client.query('ROLLBACK');
      res.status(409).json({ message: 'Collected starter kit has no matching payment binding' });
      return;
    }

    await client.query(
      `UPDATE provider.provider_orders
       SET status = 'paid', razorpay_payment_id = $1, updated_at = NOW()
       WHERE id = $2`,
      [verified.paymentId, order.id]
    );

    const settingsRes = await client.query(
      `SELECT location_name, collection_address, contact_person, contact_number, collection_instructions, operating_hours
       FROM provider.kit_collection_settings ORDER BY created_at ASC LIMIT 1`
    );
    const hubSnapshot = settingsRes.rows[0] || null;
    const collectionId = curProvider.kit_collection_id || `BC-KIT-${Math.floor(100000 + Math.random() * 900000)}`;

    await client.query(
      `UPDATE provider.providers
       SET kit_payment_status = 'PAID',
           kit_payment_id = $1,
           kit_payment_date = NOW(),
           kit_collection_id = COALESCE(kit_collection_id, $2),
           kit_collection_status = CASE WHEN kit_collection_status = 'COLLECTED' THEN 'COLLECTED' ELSE 'PENDING' END,
           kit_collection_hub_snapshot = COALESCE(kit_collection_hub_snapshot, $3::jsonb),
           onboarding_step = GREATEST(COALESCE(onboarding_step, 0), 4),
           updated_at = NOW()
       WHERE id = $4`,
      [verified.paymentId, collectionId, hubSnapshot ? JSON.stringify(hubSnapshot) : null, provider.id]
    );

    await client.query('COMMIT');
    res.json({
      success: true,
      message: 'Provider kit payment verified successfully',
      kit_payment_status: 'PAID',
      kit_payment_id: verified.paymentId,
      kit_payment_date: new Date(),
      kit_collection_id: collectionId,
      kit_collection_status: 'PENDING',
    });
  } catch (error: any) {
    await client.query('ROLLBACK').catch(() => {});
    if (error instanceof ProviderPaymentVerificationError) {
      res.status(error.statusCode).json({ success: false, code: error.code, message: error.message });
      return;
    }
    console.error('[ONBOARDING] Payment verification error:', error);
    res.status(500).json({ success: false, message: 'Starter kit payment verification failed' });
  } finally {
    client.release();
  }
};

// GET /api/providers/onboarding/kit-collection
export const getKitCollectionDetails = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const userIdStr = String(req.user?.id || req.user?._id);
    const provider = await ProviderRepository.findByUserId(userIdStr);
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }

    // Use immutable assigned hub snapshot if present; otherwise fall back to live hub settings
    const snapshot = provider.kit_collection_hub_snapshot;
    let settings = snapshot && snapshot.location_name ? snapshot : null;

    if (!settings) {
      const settingsRes = await db.query(
        `SELECT location_name, collection_address, contact_person, contact_number, collection_instructions, operating_hours
         FROM provider.kit_collection_settings ORDER BY created_at ASC LIMIT 1`
      );
      settings = settingsRes.rows[0] || {
        location_name: 'BharatClap Bengaluru Central Hub',
        collection_address: 'BharatClap Regional Center, 4th Floor, 80 Feet Road, Koramangala 4th Block, Bengaluru, Karnataka 560034',
        contact_person: 'Kit Distribution & Ops Team',
        contact_number: '+91 98765 43210',
        collection_instructions: 'Please carry your original Aadhaar card / Government ID and present your Unique Collection ID at the reception counter. Kit verification and handover takes approximately 5-10 minutes.',
        operating_hours: 'Mon - Sat: 10:00 AM - 6:00 PM'
      };
    }

    const users = await getUsersBatch([provider.user_id]).catch(() => []);
    const user = users[0] || (req.user ? { name: req.user.name, phone: (req.user as any).phone || '' } : null);

    // If kit is paid but kit_collection_id is not yet generated, generate it now
    let collectionId = provider.kit_collection_id;
    let collectionStatus = provider.kit_collection_status;
    if (provider.kit_payment_status === 'PAID' && !collectionId) {
      collectionId = `BC-KIT-${Math.floor(100000 + Math.random() * 900000)}`;
      collectionStatus = 'PENDING';
      await db.query(
        `UPDATE provider.providers 
         SET kit_collection_id = $1, 
             kit_collection_status = COALESCE(NULLIF(kit_collection_status, 'NOT_APPLICABLE'), 'PENDING')
         WHERE id = $2`,
        [collectionId, provider.id]
      );
    }

    res.json({
      collection_id: collectionId || null,
      collection_status: collectionStatus || 'NOT_APPLICABLE',
      collected_at: provider.kit_collected_at || null,
      collected_by_name: provider.kit_collected_by_name || null,
      kit_payment_status: provider.kit_payment_status || 'PENDING',
      kit_payment_date: provider.kit_payment_date || null,
      access_status: provider.access_status || 'PENDING',
      settings,
      provider: {
        id: provider.id,
        name: user?.name || 'Partner',
        phone: user?.phone || ''
      }
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// POST /api/providers/access-plan
export const selectAccessPlan = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const userIdStr = String(req.user?.id || req.user?._id);
    const provider = await ProviderRepository.findByUserId(userIdStr);
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }

    if (provider.onboarding_status !== 'APPROVED') {
      res.status(403).json({
        success: false,
        code: 'PROVIDER_NOT_APPROVED',
        message: 'Provider application must be approved first'
      });
      return;
    }

    if (provider.kit_payment_status !== 'PAID') {
      res.status(403).json({
        success: false,
        code: 'KIT_PAYMENT_REQUIRED',
        message: 'Provider Kit payment must be completed before choosing an access plan'
      });
      return;
    }

    if (provider.kit_collection_status !== 'COLLECTED') {
      res.status(403).json({
        success: false,
        code: 'KIT_COLLECTION_REQUIRED',
        message: 'Provider Kit must be collected from the hub before selecting an access plan.'
      });
      return;
    }

    const { plan_type } = req.body;
    const type = plan_type === 'SUBSCRIPTION' ? 'SUBSCRIPTION' : 'FREE';
    const mode = type === 'SUBSCRIPTION' ? 'subscription' : 'free';

    await db.query(
      `UPDATE provider.providers
       SET access_type = $1,
           access_status = 'ACTIVE',
           access_mode = $2,
           updated_at = NOW()
       WHERE id = $3`,
      [type, mode, provider.id]
    );

    res.json({
      success: true,
      message: `${type} access plan activated successfully`,
      access_type: type,
      access_status: 'ACTIVE',
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// POST /api/providers/onboarding/skip
export const skipOnboarding = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const userIdStr = String(req.user?.id || req.user?._id);
    const provider = await ProviderRepository.findByUserId(userIdStr);
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }

    await db.query(
      `INSERT INTO provider.provider_orders (
         provider_id, order_type, items, total_amount, currency, status
       ) VALUES ($1, 'starter_kit', '{"skipped": true}'::jsonb, 0, 'INR', 'skipped')
       RETURNING *`,
      [provider.id]
    );

    res.json({ success: true, message: 'Onboarding skipped temporarily for this session' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};
