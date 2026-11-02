import assert from 'assert';
import { calculateSettlement } from '@bharatclap/shared';

// Test exact worked check from Section C of BharatClap Tax & Settlement spec:
// ₹1,000 job in a 9(5) category
const result = calculateSettlement({
  grossAmount: 1000,
  commissionPercentage: 15,
  paymentType: 'cod',
  taxRegime: 'SECTION_9_5_ECO',
  platformFeeInclusive: 49,
  serviceGstRatePct: 5.0,
  provider: {
    isPanVerified: true,
    isGstRegistered: false,
    panNumber: 'ABCDE1234F',
  },
});

console.log('--- BharatClap Section C Verification Check ---');
console.log('Customer Total Amount:', result.customerTotalAmount);
console.log('Platform Fee Base:', result.platformFeeBase);
console.log('Platform Fee GST (18%):', result.platformFeeGst);
console.log('Service GST (5%):', result.serviceGstAmount);
console.log('Commission Amount (15%):', result.commissionAmount);
console.log('GST on Commission (0% for ECO 9(5)):', result.gstOnCommission);
console.log('TDS Amount (0.1%):', result.tdsAmount);
console.log('Provider Net:', result.providerNet);
console.log('COD Due to Platform:', result.codDueAmount);
console.log('Provider Retained Cash:', result.providerRetainedCod);

assert.strictEqual(result.customerTotalAmount, 1099, 'Customer pays 1000 + 50 + 49 = 1099');
assert.strictEqual(result.platformFeeBase, 41.53, 'Platform fee base should be 41.53');
assert.strictEqual(result.platformFeeGst, 7.47, 'Platform fee GST should be 7.47');
assert.strictEqual(result.serviceGstAmount, 50, 'Service GST should be 50');
assert.strictEqual(result.commissionAmount, 150, 'Commission should be 150');
assert.strictEqual(result.gstOnCommission, 0, 'GST on commission should be 0 in Section 9(5)');
assert.strictEqual(result.tdsAmount, 1, 'TDS should be 1');
assert.strictEqual(result.providerNet, 849, 'Provider net should be 849');
assert.strictEqual(result.codDueAmount, 250, 'COD due should be 250 (1099 - 849)');
assert.strictEqual(result.providerRetainedCod, 849, 'Provider retained cash should be 849');

// Test Online version of the exact same job:
const onlineResult = calculateSettlement({
  grossAmount: 1000,
  commissionPercentage: 15,
  paymentType: 'online',
  taxRegime: 'SECTION_9_5_ECO',
  platformFeeInclusive: 49,
  serviceGstRatePct: 5.0,
  provider: {
    isPanVerified: true,
    isGstRegistered: false,
    panNumber: 'ABCDE1234F',
  },
});

assert.strictEqual(onlineResult.customerTotalAmount, 1099, 'Online customer total should be 1099');
assert.strictEqual(onlineResult.netPayableToProvider, 849, 'Online provider payout should be 849');
assert.strictEqual(onlineResult.codDueAmount, 0, 'Online COD due should be 0');

console.log('✅ ALL WORKED CHECKS PASSED PERFECTLY!');
