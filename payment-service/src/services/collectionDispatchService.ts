import axios from 'axios';
import { getInternalServiceKey } from '@bharatclap/shared';
import { getBookingsBatch } from '../utils/internalApi';
import { CollectionRepository } from '../repositories/collectionRepository';

/**
 * Turns a confirmed partner collection (cash or partner UPI) into three durable
 * effects, all idempotent:
 *
 *   1. provider-service records the commission receivable for that booking
 *      (payment_type 'cod' | 'provider_upi') — previously this never happened,
 *      so QR-collected money carried no platform commission at all.
 *   2. payment-service raises the remittance request for the platform's COD
 *      due only (commission + GST + fees), never the gross cash the partner
 *      already holds.
 *   3. booking-service overwrites its payment-collection projection from the
 *      canonical payment-service record, keyed by provider_collection_id —
 *      it no longer independently "confirms" a payment.
 *
 * Delivery runs through payment.payment_event_outbox, so a crash mid-flight
 * retries instead of losing the receivable.
 */

const PROVIDER_SERVICE_URL = process.env.PROVIDER_SERVICE_URL || 'http://127.0.0.1:5003';
const BOOKING_SERVICE_URL = process.env.BOOKING_SERVICE_URL || 'http://127.0.0.1:5004';

const headers = () => ({ 'x-internal-service-key': getInternalServiceKey() });

export interface CollectionConfirmedPayload {
  collectionId: string;
  bookingId: string;
  providerId: string;
  customerId?: string | null;
  /** PROVIDER_UPI | PROVIDER_CASH */
  method: string;
  amount: number;
}

export const COLLECTION_CONFIRMED_EVENT = 'provider_collection.confirmed';

const settlementTypeFor = (method: string): 'cod' | 'provider_upi' =>
  String(method).toUpperCase() === 'PROVIDER_CASH' ? 'cod' : 'provider_upi';

const applyBookingProjection = async (payload: CollectionConfirmedPayload): Promise<void> => {
  await axios.post(
    `${BOOKING_SERVICE_URL}/api/bookings/internal/payment-collection/apply`,
    {
      booking_id: payload.bookingId,
      provider_collection_id: payload.collectionId,
      method: settlementTypeFor(payload.method) === 'cod' ? 'cash' : 'upi',
      amount: payload.amount,
      confirmed_by: 'system',
    },
    { headers: headers(), timeout: 8000 }
  );
};

const createReceivable = async (payload: CollectionConfirmedPayload): Promise<any> => {
  const bookings = await getBookingsBatch([payload.bookingId]);
  const booking = bookings?.[0];

  try {
    const res = await axios.post(
      `${PROVIDER_SERVICE_URL}/api/providers/internal/settlements/create`,
      {
        provider_id: String(payload.providerId),
        booking_id: String(payload.bookingId),
        booking_display_id: booking?.booking_id || String(payload.bookingId),
        payment_type: settlementTypeFor(payload.method),
        payable_amount: payload.amount,
        commission_percentage: booking?.commission_percentage,
        service_name: booking?.service_name,
        variant_name: booking?.variant_name,
        collection_id: String(payload.collectionId),
      },
      { headers: headers(), timeout: 10000 }
    );
    return res.data?.settlement || null;
  } catch (err: any) {
    const status = err?.response?.status;
    if (status === 409) {
      console.log(`[COLLECTION-DISPATCH] Settlement already exists for booking ${payload.bookingId}`);
      return err?.response?.data?.settlement || null;
    }
    if (status === 400) {
      // Unsupported payment type: never silently swallow, never pay out.
      throw new Error(`Settlement rejected: ${err?.response?.data?.message || 'bad request'}`);
    }
    throw err;
  }
};

/**
 * The partner is holding the customer's cash, so only the platform's COD due
 * (commission + GST + fees, already computed by the settlement engine) is
 * money owed back to BharatClap. Requesting the gross amount would ask the
 * partner to deposit cash they are entitled to keep.
 *
 * The receivable must exist first: it is the only place cod_due_amount is
 * computed. One collection has at most one remittance, so a retried event
 * cannot ask for the same deposit twice.
 */
const createPlatformRemittance = async (
  payload: CollectionConfirmedPayload,
  settlement: any
): Promise<void> => {
  if (!settlement) {
    // Retry the event: the settlement exists already, so the next attempt reads
    // it back instead of creating a duplicate.
    throw new Error(`Settlement row unavailable for booking ${payload.bookingId}`);
  }

  const dueAmount = Number(settlement.cod_due_amount || 0);
  if (!(dueAmount > 0)) return;

  await CollectionRepository.createRemittance({
    providerId: String(settlement.provider_id || payload.providerId),
    amount: dueAmount,
    status: 'pending',
    collectionId: String(payload.collectionId),
    bookingId: String(payload.bookingId),
  });
};

/**
 * Returns true when this event type belongs to the collection pipeline.
 * Throws on transport failure so the outbox retries (or DLQs after N attempts).
 */
export const dispatchCollectionEvent = async (
  eventType: string,
  payloadObj: any
): Promise<boolean> => {
  if (eventType !== COLLECTION_CONFIRMED_EVENT) return false;

  const payload = payloadObj as CollectionConfirmedPayload;
  if (!payload?.bookingId || !payload?.providerId || !payload?.collectionId) {
    console.error('[COLLECTION-DISPATCH] Malformed payload, dropping:', JSON.stringify(payloadObj));
    return true; // handled (bad data must not retry forever)
  }

  const settlement = await createReceivable(payload);
  await createPlatformRemittance(payload, settlement);

  await applyBookingProjection(payload);
  return true;
};
