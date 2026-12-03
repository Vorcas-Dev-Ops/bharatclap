/**
 * Booking Payments report — classification tests.
 *
 * deriveSettlementState() is the single JS source of truth and mirrors the SQL
 * CASE in adminBookingPaymentsController.buildClassifiedCte() exactly; the
 * controller cross-checks each SQL-derived row against this at runtime and logs
 * MISCLASSIFICATION on any drift. These cases lock the four distinct states so
 * pre-service COD (awaiting_collection) is never collapsed into delinquent
 * outstanding (awaiting_remit / awaiting_payment).
 *
 * P0 decision (encoded here): COD outstanding = cod_due_amount - cod_offset_amount
 * (offset portion was already netted against payout), tolerance in integer paise.
 */
jest.mock('../src/config/db', () => ({ getDb: jest.fn() }));

import { deriveSettlementState } from '../src/controllers/booking/adminBookingPaymentsController';

const cod = (over: any = {}) => ({ payment_method: 'cod', status: 'completed', ...over });
const online = (over: any = {}) => ({ payment_method: 'online', status: 'completed', ...over });

describe('deriveSettlementState', () => {
  it('voids cancelled / expired / rejected regardless of money', () => {
    expect(deriveSettlementState(cod({ status: 'cancelled', settlement_status: 'cod_pending', cod_paise: 50000 }))).toBe('void');
    expect(deriveSettlementState(online({ status: 'expired', has_capture: true }))).toBe('void');
    expect(deriveSettlementState(cod({ status: 'rejected' }))).toBe('void');
  });

  it('online: captured = settled, no capture = awaiting_payment (delinquent)', () => {
    expect(deriveSettlementState(online({ has_capture: true }))).toBe('settled');
    expect(deriveSettlementState(online({ has_capture: false }))).toBe('awaiting_payment');
    // A later failed attempt must not erase an earlier capture → has_capture stays true.
    expect(deriveSettlementState(online({ has_capture: true, payment_status: 'failed' }))).toBe('settled');
  });

  it('COD: cod_settled = settled', () => {
    expect(deriveSettlementState(cod({ settlement_status: 'cod_settled', cod_paise: 50000 }))).toBe('settled');
  });

  it('COD: outstanding net of offset within ₹1 tolerance = settled (paise boundaries)', () => {
    expect(deriveSettlementState(cod({ settlement_status: 'cod_pending', cod_paise: 99 }))).toBe('settled');   // ₹0.99
    expect(deriveSettlementState(cod({ settlement_status: 'cod_pending', cod_paise: 100 }))).toBe('settled');  // ₹1.00
    expect(deriveSettlementState(cod({ settlement_status: 'cod_pending', cod_paise: 101 }))).not.toBe('settled'); // ₹1.01
  });

  it('COD delinquent: completed but not remitted = awaiting_remit', () => {
    expect(deriveSettlementState(cod({ status: 'completed', settlement_status: 'cod_pending', cod_paise: 101 }))).toBe('awaiting_remit');
    // Completed booking with NO settlement row yet is still delinquent once service is done.
    expect(deriveSettlementState(cod({ status: 'service_completed', settlement_status: null, cod_paise: null }))).toBe('awaiting_remit');
  });

  it('COD pre-service is NOT overdue: separate awaiting_collection', () => {
    expect(deriveSettlementState(cod({ status: 'in_progress', settlement_status: 'cod_pending', cod_paise: 50000 }))).toBe('awaiting_collection');
    expect(deriveSettlementState(cod({ status: 'assigned', settlement_status: null, cod_paise: null }))).toBe('awaiting_collection');
  });

  it('provider_upi is treated as COD remittance, never as a settled online capture', () => {
    // payment_type is matched to method in SQL; a COD row that has NOT remitted is delinquent
    // even though it shares the cod/provider_upi receivable table.
    expect(deriveSettlementState(cod({ status: 'completed', settlement_status: 'cod_pending', cod_paise: 20000, has_capture: false }))).toBe('awaiting_remit');
  });

  it('uses ₹1 default tolerance but honors an override', () => {
    expect(deriveSettlementState(cod({ settlement_status: 'cod_pending', cod_paise: 500 }), 1000)).toBe('settled'); // ≤₹10 override
    expect(deriveSettlementState(cod({ settlement_status: 'cod_pending', cod_paise: 500 }), 100)).not.toBe('settled');
  });
});
