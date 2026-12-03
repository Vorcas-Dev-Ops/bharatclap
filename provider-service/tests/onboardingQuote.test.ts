import assert from 'node:assert/strict';
import test from 'node:test';
import type { Response } from 'express';
import {
  onboardingOrderMatchesRequest,
  parseOnboardingAccessorySelection,
  respondOnboardingOrder,
} from '../src/controllers/provider/onboardingController';

const request = {
  kitId: 'kit-1',
  kitSize: 'M',
  accessories: [{ accessory_id: 'accessory-1', quantity: 2 }],
};

const storedOrder = {
  id: 'order-1',
  provider_id: 'provider-1',
  status: 'pending',
  currency: 'INR',
  total_amount: '590.00',
  razorpay_order_id: 'order_real_1',
  razorpay_payment_id: null as string | null,
  items: {
    kit: { kit_id: 'kit-1', size: 'M', price: 500 },
    accessories: [
      {
        accessory_id: 'accessory-1',
        quantity: 2,
        unit_price: 100,
        total_price: 200,
      },
    ],
    pricing: { grandTotal: 590 },
  },
};

const captureResponse = () => {
  const state: { statusCode: number; body: unknown } = {
    statusCode: 200,
    body: undefined,
  };
  const res = {
    status(code: number) {
      state.statusCode = code;
      return this;
    },
    json(body: unknown) {
      state.body = body;
      return this;
    },
  } as unknown as Response;
  return { res, state };
};

test('accessory selections are validated, deduplicated and canonicalized', () => {
  assert.deepEqual(parseOnboardingAccessorySelection(undefined), []);
  assert.deepEqual(
    parseOnboardingAccessorySelection([
      { accessory_id: 'b', quantity: 1, unit_price: 9999 },
      { accessory_id: 'a', quantity: 2 },
    ]),
    [
      { accessory_id: 'a', quantity: 2 },
      { accessory_id: 'b', quantity: 1 },
    ]
  );
});

test('accessory selections reject duplicates, invalid quantities and oversized carts', () => {
  assert.throws(() => parseOnboardingAccessorySelection([
    { accessory_id: 'a', quantity: 1 },
    { accessory_id: 'a', quantity: 2 },
  ]));
  assert.throws(() => parseOnboardingAccessorySelection([
    { accessory_id: 'a', quantity: 0 },
  ]));
  assert.throws(() => parseOnboardingAccessorySelection([
    { accessory_id: 'a', quantity: 1.5 },
  ]));
  assert.throws(() => parseOnboardingAccessorySelection(
    Array.from({ length: 21 }, (_, index) => ({ accessory_id: `a-${index}`, quantity: 1 }))
  ));
});

test('stored starter-kit orders match immutable kit, size and accessory selections', () => {
  assert.equal(onboardingOrderMatchesRequest(storedOrder, request), true);
  assert.equal(onboardingOrderMatchesRequest(storedOrder, { ...request, kitSize: 'L' }), false);
  assert.equal(onboardingOrderMatchesRequest(storedOrder, {
    ...request,
    accessories: [{ accessory_id: 'accessory-1', quantity: 3 }],
  }), false);
});

test('legacy request identifiers can replay canonical stored identifiers', () => {
  const legacyRequest = {
    kitId: 'legacy-kit',
    kitSize: 'M',
    accessories: [{ accessory_id: 'legacy-accessory', quantity: 2 }],
  };
  const legacyOrder = {
    ...storedOrder,
    items: {
      ...storedOrder.items,
      kit: { ...storedOrder.items.kit, requested_kit_id: 'legacy-kit' },
      accessories: [
        {
          ...storedOrder.items.accessories[0],
          requested_accessory_id: 'legacy-accessory',
        },
      ],
    },
  };

  assert.equal(onboardingOrderMatchesRequest(legacyOrder, legacyRequest), true);
});

test('corrupt stored line math or grand totals fail closed', () => {
  const corruptLine = {
    ...storedOrder,
    items: {
      ...storedOrder.items,
      accessories: [{ ...storedOrder.items.accessories[0], total_price: 201 }],
    },
  };
  const corruptTotal = {
    ...storedOrder,
    items: { ...storedOrder.items, pricing: { grandTotal: 591 } },
  };

  assert.equal(onboardingOrderMatchesRequest(corruptLine, request), false);
  assert.equal(onboardingOrderMatchesRequest(corruptTotal, request), false);
});

test('paid starter-kit replay returns already processed without gateway credentials', async () => {
  const { res, state } = captureResponse();
  await respondOnboardingOrder(
    res,
    { ...storedOrder, status: 'paid', razorpay_payment_id: 'pay_real_1' },
    request,
    { kit_payment_status: 'PAID', kit_collection_status: 'PENDING' }
  );

  assert.equal(state.statusCode, 200);
  const body = state.body as { alreadyProcessed?: boolean; amount?: number; dbOrderId?: string };
  assert.equal(body.alreadyProcessed, true);
  assert.equal(body.amount, 590);
  assert.equal(body.dbOrderId, 'order-1');
});

test('paid orders with inconsistent provider or payment bindings are rejected', async () => {
  const missingPayment = captureResponse();
  await respondOnboardingOrder(
    missingPayment.res,
    { ...storedOrder, status: 'paid' },
    request,
    { kit_payment_status: 'PAID', kit_collection_status: 'PENDING' }
  );
  assert.equal(missingPayment.state.statusCode, 409);

  const inconsistentProvider = captureResponse();
  await respondOnboardingOrder(
    inconsistentProvider.res,
    { ...storedOrder, status: 'paid', razorpay_payment_id: 'pay_real_1' },
    request,
    { kit_payment_status: 'PENDING', kit_collection_status: 'PENDING' }
  );
  assert.equal(inconsistentProvider.state.statusCode, 409);
});

test('a pending replay cannot open another checkout after the provider already paid', async () => {
  const { res, state } = captureResponse();
  await respondOnboardingOrder(res, storedOrder, request, {
    kit_payment_status: 'PAID',
    kit_collection_status: 'PENDING',
  });

  assert.equal(state.statusCode, 409);
  const body = state.body as { code?: string };
  assert.equal(body.code, 'KIT_ALREADY_PAID');
});
