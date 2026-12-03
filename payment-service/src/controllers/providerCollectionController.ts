import { Request, Response } from 'express';
import { CollectionRepository } from '../repositories/collectionRepository';
import { PaymentRepository } from '../repositories/paymentRepository';
import { sendSuccess, sendError, ErrorCodes, Money } from '@bharatclap/shared';
import { getBookingsBatch, resolveCollectionVpa } from '../utils/internalApi';
import { triggerPaymentEventOutboxFlush } from '../services/paymentEventOutboxPoller';

/**
 * Object-level authorization + amount-integrity helpers.
 *
 * The provider collection endpoints are self-service (guarded only by `protect`),
 * so every read/mutation must be bound to the authenticated caller. Admins have a
 * separate controller (adminCollectionController) and are allowed to bypass these
 * per-caller checks. Amounts must be derived from the authoritative booking, never
 * from the client payload (mirrors createRazorpayBookingQr on the online path).
 */
const FORBIDDEN = ErrorCodes.FORBIDDEN || 'FORBIDDEN';

function callerIdOf(req: Request): string | undefined {
  const id = (req as any).user?._id || (req as any).user?.id;
  return id ? String(id) : undefined;
}

function isAdminCaller(req: Request): boolean {
  const role = String((req as any).user?.role || '').toLowerCase();
  const adminRole = String((req as any).user?.admin_role || '').toLowerCase();
  return role === 'admin' || role === 'super_admin' || adminRole === 'super_admin';
}

/** Resolve the authoritative payable amount (in rupees) for a booking, or null. */
async function authoritativeBookingAmount(bookingId: string): Promise<number | null> {
  const bookings = await getBookingsBatch([bookingId]);
  const booking = bookings?.[0];
  if (!booking) return null;
  const amt = booking.payable_amount ?? booking.final_amount ?? booking.service_price;
  const num = Number(amt);
  return Number.isFinite(num) && num > 0 ? num : null;
}

/** Enforce that an explicitly client-supplied amount matches the authoritative one. */
function amountConsistent(clientAmount: number, authoritative: number): boolean {
  if (!clientAmount) return true; // not supplied -> use authoritative
  return Money.toPaise(Money.from(clientAmount)) === Money.toPaise(Money.from(authoritative));
}

/**
 * Statuses from which a collection can never move again. A repeat confirmation
 * from either side must be a no-op, not a transition backwards.
 */
const COLLECTION_TERMINAL_STATUSES = ['CASH_CONFIRMED', 'VERIFIED', 'CONFIRMED_BY_BOTH'];

function isTerminallyConfirmed(status: string | undefined | null): boolean {
  return COLLECTION_TERMINAL_STATUSES.includes(String(status || '').toUpperCase());
}

/**
 * Resolve the provider a self-service caller may act for, sending the error
 * response and returning null when access must be refused.
 *
 * The apps authenticate with an auth user id, while collections, remittances
 * and settlements all key off provider.providers.id. Comparing the two raw ids
 * denies every real partner, so both sides are resolved first.
 */
async function resolveScopedProviderId(
  req: Request,
  res: Response,
  forbiddenMessage: string,
  requested?: string | null
): Promise<string | null> {
  if (isAdminCaller(req)) {
    const target = requested ? String(requested).trim() : '';
    if (!target) {
      sendError(res, 400, 'Provider ID is required', ErrorCodes.VALIDATION_ERROR);
      return null;
    }
    return (await CollectionRepository.resolveProviderId(target)) || target;
  }

  const callerId = callerIdOf(req);
  if (!callerId) {
    sendError(res, 401, 'Not authenticated', ErrorCodes.UNAUTHORIZED || 'UNAUTHORIZED');
    return null;
  }

  const ownProviderId = await CollectionRepository.resolveProviderId(String(callerId));
  if (!ownProviderId) {
    sendError(res, 403, 'No provider profile is linked to this account', FORBIDDEN);
    return null;
  }

  const target = requested ? String(requested).trim() : '';
  if (target) {
    const targetProviderId = (await CollectionRepository.resolveProviderId(target)) || target;
    if (targetProviderId !== ownProviderId) {
      sendError(res, 403, forbiddenMessage, FORBIDDEN);
      return null;
    }
  }

  return ownProviderId;
}

/**
 * A confirmed partner collection is the canonical event: it must produce the
 * commission receivable in provider-service and overwrite the booking-side
 * projection. Queued in the outbox so a crash retries rather than losing money.
 */
async function enqueueCollectionConfirmed(collection: any): Promise<void> {
  const id = String(collection?._id || collection?.id || '');
  if (!id || !collection?.booking_id || !collection?.provider_id) return;

  await PaymentRepository.createOutboxEvent({
    eventId: `provider_collection.confirmed:${id}`,
    eventType: 'provider_collection.confirmed',
    payload: {
      collectionId: id,
      bookingId: String(collection.booking_id),
      providerId: String(collection.provider_id),
      customerId: collection.customer_id ? String(collection.customer_id) : null,
      method: collection.method,
      amount: Number(collection.amount_snapshot?.amount || collection.amount || 0),
    },
  });
  triggerPaymentEventOutboxFlush();
}

// 1. Generate Booking Payment QR Payload
export const generateBookingQr = async (req: Request, res: Response): Promise<void> => {
  try {
    const callerId = callerIdOf(req);
    const { bookingId, providerId, customerId, displayName, amountBreakdown, idempotencyKey } = req.body;

    const bId = (typeof bookingId === 'object' && bookingId !== null) ? String(bookingId._id || bookingId.id || bookingId) : String(bookingId || '');
    const pId = (typeof providerId === 'object' && providerId !== null) ? String(providerId._id || providerId.id || providerId) : String(providerId || '');
    const cId = (typeof customerId === 'object' && customerId !== null) ? String(customerId._id || customerId.id || customerId) : String(customerId || '');
    const clientAmount = Money.from(amountBreakdown?.amount || amountBreakdown || req.body.amount || 0).toNumber();

    if (!bId) {
      sendError(res, 400, 'Missing required booking details for QR generation', ErrorCodes.VALIDATION_ERROR);
      return;
    }

    // ponytail: IDOR guard — caller must be the provider generating the QR
    if (!isAdminCaller(req) && callerId && pId && String(callerId) !== String(pId)) {
      sendError(res, 403, 'Forbidden: caller is not the provider for this booking', FORBIDDEN);
      return;
    }

    // The payee comes from the partner's verified collection VPA only. A
    // client-supplied `upiId` is ignored outright: it used to be accepted and
    // the panel hardcoded `bharatclap.provider@upi`, so customers paid an
    // address nobody owned.
    const resolvedVpa = pId ? await resolveCollectionVpa(pId) : null;
    if (!resolvedVpa) {
      sendError(
        res,
        409,
        'Partner has no verified collection UPI ID. Add and verify a UPI ID in the partner app before collecting by QR.',
        'COLLECTION_VPA_NOT_VERIFIED'
      );
      return;
    }
    const upi = resolvedVpa.vpa;

    // Server-authoritative amount: never trust the client-declared value.
    const authoritative = await authoritativeBookingAmount(bId);
    if (authoritative == null) {
      sendError(res, 400, 'Authoritative booking amount could not be determined', ErrorCodes.VALIDATION_ERROR);
      return;
    }
    if (!amountConsistent(clientAmount, authoritative)) {
      sendError(res, 400, 'Requested amount does not match the authoritative booking payable amount', ErrorCodes.VALIDATION_ERROR);
      return;
    }
    const amt = authoritative;

    const key = idempotencyKey || `booking-${bId}-provider-payment-${Date.now()}`;

    // Check existing active collection for this booking
    const existingActive = await CollectionRepository.findActiveByBookingId(bId);

    if (existingActive) {
      if (existingActive.qr_expires_at && new Date() > new Date(existingActive.qr_expires_at)) {
        await CollectionRepository.updateCollection(existingActive.id, { status: 'EXPIRED' });
      } else {
        sendSuccess(res, 200, 'Active QR collection payload retrieved', {
          collectionId: existingActive._id,
          bookingId: existingActive.booking_id,
          amount: existingActive.amount_snapshot?.amount || existingActive.amount,
          amountBreakdown: existingActive.amount_snapshot,
          method: existingActive.method,
          upiId: existingActive.provider_upi_id,
          displayName,
          qrReference: existingActive.qr_reference,
          qrPayload: existingActive.qr_payload,
          expiresAt: existingActive.qr_expires_at,
          status: existingActive.status,
        });
        return;
      }
    }

    const qrReference = `BHCLAP-${bId}-${Date.now().toString().slice(-6).toUpperCase()}`;
    const amount = amt;

    const encodedPn = encodeURIComponent(displayName || 'BharatClap Service');
    const qrPayload = `upi://pay?pa=${upi}&pn=${encodedPn}&am=${Money.from(amount).toPg()}&tr=${qrReference}&cu=INR`;
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000);

    const amountSnapshot = {
      amount,
      service_amount: Money.from(amountBreakdown?.serviceAmount || amount).toNumber(),
      additional_charges: Money.from(amountBreakdown?.additionalCharges || 0).toNumber(),
      tax: Money.from(amountBreakdown?.tax || 0).toNumber(),
      discount: Money.from(amountBreakdown?.discount || 0).toNumber(),
    };

    const collection = await CollectionRepository.createCollection({
      bookingId: bId,
      providerId: pId || 'provider',
      customerId: cId || 'customer',
      method: 'PROVIDER_UPI',
      status: 'AWAITING_CUSTOMER',
      amount,
      amountSnapshot,
      qrReference,
      qrPayload,
      qrExpiresAt: expiresAt,
      providerUpiId: upi,
      idempotencyKey: key,
    });

    sendSuccess(res, 201, 'Booking payment QR payload generated successfully', {
      collectionId: collection._id,
      bookingId: collection.booking_id,
      amount: collection.amount_snapshot?.amount || collection.amount,
      amountBreakdown: collection.amount_snapshot,
      method: collection.method,
      upiId: collection.provider_upi_id,
      displayName: displayName || 'BharatClap Partner',
      qrReference: collection.qr_reference,
      qrPayload: collection.qr_payload,
      expiresAt: collection.qr_expires_at,
      status: collection.status,
    });
  } catch (error: any) {
    console.error('[PROVIDER_COLLECTION] request failed:', error);
    sendError(res, 500, 'Failed generating booking QR payload', ErrorCodes.INTERNAL_ERROR);
  }
};

// 2. Customer Confirms UPI Payment
export const customerConfirmUpi = async (req: Request, res: Response): Promise<void> => {
  try {
    const callerId = (req as any).user?._id;
    const { collectionId, transactionReference } = req.body;

    if (!collectionId) {
      sendError(res, 400, 'Collection ID is required', ErrorCodes.VALIDATION_ERROR);
      return;
    }

    const collection = await CollectionRepository.findById(collectionId);
    if (!collection) {
      sendError(res, 404, 'Provider collection record not found', ErrorCodes.NOT_FOUND);
      return;
    }

    // ponytail: IDOR guard — only the booking's customer may confirm
    if (callerId && collection.customer_id && String(callerId) !== String(collection.customer_id)) {
      sendError(res, 403, 'Forbidden: only the booking customer can confirm payment', ErrorCodes.FORBIDDEN || 'FORBIDDEN');
      return;
    }

    if (collection.qr_expires_at && new Date() > new Date(collection.qr_expires_at)) {
      await CollectionRepository.updateCollection(collection.id, { status: 'EXPIRED' });
      sendError(res, 400, 'Payment QR has expired. Please ask the provider to generate a new QR.', ErrorCodes.VALIDATION_ERROR);
      return;
    }

    // Already fully confirmed: never regress CONFIRMED_BY_BOTH/VERIFIED, never
    // enqueue the receivable twice.
    if (isTerminallyConfirmed(collection.status)) {
      sendSuccess(res, 200, 'Payment already confirmed', {
        collectionId: collection._id,
        bookingId: collection.booking_id,
        status: collection.status,
      });
      return;
    }

    const nextStatus = collection.status === 'PROVIDER_CONFIRMED' ? 'CONFIRMED_BY_BOTH' : 'CUSTOMER_CONFIRMED';
    const updated = await CollectionRepository.updateCollection(collection.id, {
      status: nextStatus,
      customerTxnRef: transactionReference?.trim() || undefined,
    });

    if (nextStatus === 'CONFIRMED_BY_BOTH') {
      await enqueueCollectionConfirmed(updated || collection);
    }

    sendSuccess(res, 200, 'Customer payment confirmation recorded', {
      collectionId: updated?._id || collection._id,
      bookingId: updated?.booking_id || collection.booking_id,
      status: updated?.status || nextStatus,
      customerConfirmedAt: new Date(),
      customerTransactionReference: transactionReference,
    });
  } catch (error: any) {
    console.error('[PROVIDER_COLLECTION] request failed:', error);
    sendError(res, 500, 'Failed recording customer payment confirmation', ErrorCodes.INTERNAL_ERROR);
  }
};

// 3. Provider Confirms Receipt of UPI Payment
export const providerConfirmUpi = async (req: Request, res: Response): Promise<void> => {
  try {
    const callerId = (req as any).user?._id;
    const { collectionId } = req.body;

    if (!collectionId) {
      sendError(res, 400, 'Collection ID is required', ErrorCodes.VALIDATION_ERROR);
      return;
    }

    const collection = await CollectionRepository.findById(collectionId);
    if (!collection) {
      sendError(res, 404, 'Provider collection record not found', ErrorCodes.NOT_FOUND);
      return;
    }

    // ponytail: IDOR guard — only the booking's provider may confirm receipt
    if (callerId && collection.provider_id && String(callerId) !== String(collection.provider_id)) {
      sendError(res, 403, 'Forbidden: only the assigned provider can confirm receipt', ErrorCodes.FORBIDDEN || 'FORBIDDEN');
      return;
    }

    if (isTerminallyConfirmed(collection.status)) {
      sendSuccess(res, 200, 'Payment already confirmed', {
        collectionId: collection._id,
        bookingId: collection.booking_id,
        status: collection.status,
      });
      return;
    }

    const nextStatus = collection.status === 'CUSTOMER_CONFIRMED' ? 'CONFIRMED_BY_BOTH' : 'PROVIDER_CONFIRMED';
    const updated = await CollectionRepository.updateCollection(collection.id, { status: nextStatus });

    if (nextStatus === 'CONFIRMED_BY_BOTH') {
      await enqueueCollectionConfirmed(updated || collection);
    }

    sendSuccess(res, 200, 'Provider payment confirmation recorded', {
      collectionId: updated?._id || collection._id,
      bookingId: updated?.booking_id || collection.booking_id,
      status: updated?.status || nextStatus,
      providerConfirmedAt: new Date(),
    });
  } catch (error: any) {
    console.error('[PROVIDER_COLLECTION] request failed:', error);
    sendError(res, 500, 'Failed recording provider payment confirmation', ErrorCodes.INTERNAL_ERROR);
  }
};

// 4. Verify Payment (Automated / Admin verification)
export const verifyCollection = async (req: Request, res: Response): Promise<void> => {
  try {
    const { collectionId, verifiedTransactionReference } = req.body;

    const collection = await CollectionRepository.findById(collectionId);
    if (!collection) {
      sendError(res, 404, 'Provider collection record not found', ErrorCodes.NOT_FOUND);
      return;
    }

    const ref = verifiedTransactionReference || collection.customer_transaction_reference || `VER-${Date.now()}`;
    const updated = await CollectionRepository.updateCollection(collection.id, {
      status: 'VERIFIED',
      verifiedTxnRef: ref,
    });

    await enqueueCollectionConfirmed(updated || collection);

    sendSuccess(res, 200, 'Payment verified successfully', {
      collectionId: updated?._id || collection._id,
      bookingId: updated?.booking_id || collection.booking_id,
      status: 'VERIFIED',
      verifiedTransactionReference: ref,
      verifiedAt: new Date(),
    });
  } catch (error: any) {
    console.error('[PROVIDER_COLLECTION] request failed:', error);
    sendError(res, 500, 'Failed verifying payment collection', ErrorCodes.INTERNAL_ERROR);
  }
};

// 5. Emergency Cash Fallback Initiation
export const initiateCashFallback = async (req: Request, res: Response): Promise<void> => {
  try {
    const callerId = callerIdOf(req);
    const { bookingId, providerId, customerId, amountBreakdown, reason, reasonDetails } = req.body;

    const bId = (typeof bookingId === 'object' && bookingId !== null) ? String(bookingId._id || bookingId.id || bookingId) : String(bookingId || '');
    const pId = (typeof providerId === 'object' && providerId !== null) ? String(providerId._id || providerId.id || providerId) : String(providerId || '');
    const cId = (typeof customerId === 'object' && customerId !== null) ? String(customerId._id || customerId.id || customerId) : String(customerId || '');

    if (!bId) {
      sendError(res, 400, 'Booking ID is mandatory for cash collection', ErrorCodes.VALIDATION_ERROR);
      return;
    }

    // ponytail: IDOR guard — caller must be the assigned provider for this booking
    if (!isAdminCaller(req) && callerId && pId && String(callerId) !== String(pId)) {
      sendError(res, 403, 'Forbidden: caller is not the provider for this booking', FORBIDDEN);
      return;
    }

    const existingActive = await CollectionRepository.findActiveByBookingId(bId);
    if (existingActive && ['VERIFIED', 'CONFIRMED_BY_BOTH', 'CASH_CONFIRMED'].includes(existingActive.status)) {
      sendError(res, 400, 'Payment for this booking has already been completed or confirmed.', ErrorCodes.VALIDATION_ERROR);
      return;
    }

    const qrReference = `BHCLAP-CASH-${bId}-${Date.now().toString().slice(-6).toUpperCase()}`;
    const clientAmount = Money.from(amountBreakdown?.amount || req.body.amount || 0).toNumber();

    // Server-authoritative amount: never trust the client-declared value.
    const authoritative = await authoritativeBookingAmount(bId);
    if (authoritative == null) {
      sendError(res, 400, 'Authoritative booking amount could not be determined', ErrorCodes.VALIDATION_ERROR);
      return;
    }
    if (!amountConsistent(clientAmount, authoritative)) {
      sendError(res, 400, 'Requested amount does not match the authoritative booking payable amount', ErrorCodes.VALIDATION_ERROR);
      return;
    }
    const amount = authoritative;

    const amountSnapshot = {
      amount,
      service_amount: Money.from(amountBreakdown?.serviceAmount || amount).toNumber(),
      additional_charges: Money.from(amountBreakdown?.additionalCharges || 0).toNumber(),
      tax: Money.from(amountBreakdown?.tax || 0).toNumber(),
      discount: Money.from(amountBreakdown?.discount || 0).toNumber(),
    };

    const collection = await CollectionRepository.createCollection({
      bookingId: bId,
      providerId: pId || 'provider',
      customerId: cId || 'customer',
      method: 'PROVIDER_CASH',
      status: 'AWAITING_CUSTOMER',
      amount,
      amountSnapshot,
      qrReference,
      qrPayload: 'CASH_FALLBACK',
      qrExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      idempotencyKey: `cash-fallback-${bId}-${Date.now()}`,
    });

    sendSuccess(res, 201, 'Emergency cash fallback requested', {
      collectionId: collection._id,
      bookingId: collection.booking_id,
      amount: collection.amount,
      method: collection.method,
      cashReason: reason,
      status: collection.status,
    });
  } catch (error: any) {
    console.error('[PROVIDER_COLLECTION] request failed:', error);
    sendError(res, 500, 'Failed initiating emergency cash fallback', ErrorCodes.INTERNAL_ERROR);
  }
};

// 6. Dual Confirmation for Cash Collection
export const customerConfirmCash = async (req: Request, res: Response): Promise<void> => {
  try {
    const callerId = callerIdOf(req);
    const { collectionId } = req.body;

    const collection = await CollectionRepository.findById(collectionId);
    if (!collection || collection.method !== 'PROVIDER_CASH') {
      sendError(res, 404, 'Provider cash collection record not found', ErrorCodes.NOT_FOUND);
      return;
    }

    // ponytail: IDOR guard — only the booking's customer may confirm (mirrors customerConfirmUpi)
    if (!isAdminCaller(req) && callerId && collection.customer_id && String(callerId) !== String(collection.customer_id)) {
      sendError(res, 403, 'Forbidden: only the booking customer can confirm cash payment', FORBIDDEN);
      return;
    }

    // Already fully confirmed: a repeat confirmation must never regress the
    // state machine (CASH_CONFIRMED -> CUSTOMER_CONFIRMED) or re-enqueue the
    // receivable and its remittance request.
    if (isTerminallyConfirmed(collection.status)) {
      sendSuccess(res, 200, 'Cash payment already confirmed', {
        collectionId: collection._id,
        bookingId: collection.booking_id,
        status: collection.status,
      });
      return;
    }

    const nextStatus = collection.status === 'PROVIDER_CONFIRMED' ? 'CASH_CONFIRMED' : 'CUSTOMER_CONFIRMED';
    const updated = await CollectionRepository.updateCollection(collection.id, { status: nextStatus });

    if (nextStatus === 'CASH_CONFIRMED') {
      // The platform's COD due is only known once the receivable exists, so the
      // outbox dispatcher raises the remittance request for that due amount.
      await enqueueCollectionConfirmed(updated || collection);
    }

    sendSuccess(res, 200, 'Customer cash confirmation recorded', {
      collectionId: updated?._id || collection._id,
      bookingId: updated?.booking_id || collection.booking_id,
      status: updated?.status || nextStatus,
      customerConfirmedAt: new Date(),
    });
  } catch (error: any) {
    console.error('[PROVIDER_COLLECTION] request failed:', error);
    sendError(res, 500, 'Failed recording customer cash confirmation', ErrorCodes.INTERNAL_ERROR);
  }
};

export const providerConfirmCash = async (req: Request, res: Response): Promise<void> => {
  try {
    const callerId = callerIdOf(req);
    const { collectionId } = req.body;

    const collection = await CollectionRepository.findById(collectionId);
    if (!collection || collection.method !== 'PROVIDER_CASH') {
      sendError(res, 404, 'Provider cash collection record not found', ErrorCodes.NOT_FOUND);
      return;
    }

    // ponytail: IDOR guard — only the assigned provider may confirm receipt (mirrors providerConfirmUpi)
    if (!isAdminCaller(req) && callerId && collection.provider_id && String(callerId) !== String(collection.provider_id)) {
      sendError(res, 403, 'Forbidden: only the assigned provider can confirm cash receipt', FORBIDDEN);
      return;
    }

    // Already fully confirmed: see customerConfirmCash — no regression, no replay.
    if (isTerminallyConfirmed(collection.status)) {
      sendSuccess(res, 200, 'Cash payment already confirmed', {
        collectionId: collection._id,
        bookingId: collection.booking_id,
        status: collection.status,
      });
      return;
    }

    const nextStatus = collection.status === 'CUSTOMER_CONFIRMED' ? 'CASH_CONFIRMED' : 'PROVIDER_CONFIRMED';
    const updated = await CollectionRepository.updateCollection(collection.id, { status: nextStatus });

    if (nextStatus === 'CASH_CONFIRMED') {
      // The platform's COD due is only known once the receivable exists, so the
      // outbox dispatcher raises the remittance request for that due amount.
      await enqueueCollectionConfirmed(updated || collection);
    }

    sendSuccess(res, 200, 'Provider cash confirmation recorded', {
      collectionId: updated?._id || collection._id,
      bookingId: updated?.booking_id || collection.booking_id,
      status: updated?.status || nextStatus,
      providerConfirmedAt: new Date(),
    });
  } catch (error: any) {
    console.error('[PROVIDER_COLLECTION] request failed:', error);
    sendError(res, 500, 'Failed recording provider cash confirmation', ErrorCodes.INTERNAL_ERROR);
  }
};

// 6b. Read the collection that is still awaiting a confirmation
export const getActiveCollection = async (req: Request, res: Response): Promise<void> => {
  try {
    const callerId = callerIdOf(req);
    const bookingId = String(req.query.bookingId || req.query.booking_id || '').trim();

    if (!bookingId) {
      sendError(res, 400, 'bookingId is required', ErrorCodes.VALIDATION_ERROR);
      return;
    }

    const collection = await CollectionRepository.findActiveByBookingId(bookingId);
    if (!collection) {
      sendError(res, 404, 'No active payment collection for this booking', ErrorCodes.NOT_FOUND);
      return;
    }

    // Only the two parties to this collection (or an admin) may read it.
    if (!isAdminCaller(req)) {
      const ownProviderId = callerId
        ? await CollectionRepository.resolveProviderId(String(callerId))
        : null;
      const participants = [collection.customer_id, collection.provider_id]
        .filter(Boolean)
        .map((v) => String(v));
      const allowed =
        (callerId && participants.includes(String(callerId))) ||
        (ownProviderId && participants.includes(ownProviderId));
      if (!allowed) {
        sendError(res, 403, 'Forbidden: not a party to this payment collection', FORBIDDEN);
        return;
      }
    }

    // Which side the state machine is waiting on, so the UI can offer the right
    // action instead of guessing from the status string.
    let nextConfirmation: 'customer' | 'provider' | 'either' | null = 'either';
    if (collection.status === 'CUSTOMER_CONFIRMED') nextConfirmation = 'provider';
    else if (collection.status === 'PROVIDER_CONFIRMED') nextConfirmation = 'customer';
    else if (isTerminallyConfirmed(collection.status)) nextConfirmation = null;

    sendSuccess(res, 200, 'Active payment collection retrieved', {
      collectionId: collection._id,
      bookingId: collection.booking_id,
      method: collection.method,
      status: collection.status,
      amount: collection.amount,
      customerId: collection.customer_id || null,
      providerId: collection.provider_id || null,
      qrExpiresAt: collection.qr_expires_at || null,
      nextConfirmation,
    });
  } catch (error: any) {
    console.error('[PROVIDER_COLLECTION] request failed:', error);
    sendError(res, 500, 'Failed fetching the active payment collection', ErrorCodes.INTERNAL_ERROR);
  }
};

// 7. Get Provider Pending Cash Remittances
export const getProviderPendingRemittances = async (req: Request, res: Response): Promise<void> => {
  try {
    const providerId = await resolveScopedProviderId(
      req,
      res,
      'Forbidden: cannot access another provider\'s remittances',
      req.query.providerId as string
    );
    if (!providerId) return;

    const pending = await CollectionRepository.findRemittances(String(providerId));
    const totalPendingAmount = pending
      .filter((r) => r.status === 'pending' || r.status === 'PENDING_REMITTANCE')
      .reduce((sum, r) => sum + r.amount, 0);

    sendSuccess(res, 200, 'Pending cash remittances retrieved', {
      pendingRemittances: pending,
      totalPendingAmount,
      count: pending.length,
    });
  } catch (error: any) {
    console.error('[PROVIDER_COLLECTION] request failed:', error);
    sendError(res, 500, 'Failed fetching pending remittances', ErrorCodes.INTERNAL_ERROR);
  }
};

// 8. Submit Provider Cash Remittance
const REMITTANCE_UTR_PATTERN = /^[A-Za-z0-9]{8,30}$/;

export const submitCashRemittance = async (req: Request, res: Response): Promise<void> => {
  try {
    const callerId = callerIdOf(req);
    // `remittanceReference` is what the existing partner UI sends; `utr` and
    // `reference` are the newer names. All three carry the same evidence.
    const { remittanceId, utr, reference, remittanceReference, receivingAccount, notes, amount } = req.body;

    if (!remittanceId) {
      sendError(res, 400, 'remittanceId is required', ErrorCodes.VALIDATION_ERROR);
      return;
    }

    // A remittance is only cleared against a real transfer reference. Without
    // one the platform has no evidence the cash ever left the partner.
    const transferRef = String(utr || reference || remittanceReference || '').trim();
    if (!REMITTANCE_UTR_PATTERN.test(transferRef)) {
      sendError(res, 400, 'A valid UTR / transfer reference (8-30 alphanumeric characters) is required', ErrorCodes.VALIDATION_ERROR);
      return;
    }

    const existing = await CollectionRepository.findRemittanceById(remittanceId);
    if (!existing) {
      sendError(res, 404, 'Cash remittance record not found', ErrorCodes.NOT_FOUND);
      return;
    }

    // IDOR guard — caller must own the remittance (unless admin). Remittances
    // hold the provider profile id, the caller presents an auth user id.
    if (!isAdminCaller(req)) {
      const ownProviderId = callerId
        ? await CollectionRepository.resolveProviderId(String(callerId))
        : null;
      if (!ownProviderId || String(existing.provider_id) !== String(ownProviderId)) {
        sendError(res, 403, 'Forbidden: cannot submit another provider\'s remittance', FORBIDDEN);
        return;
      }
    }

    if (existing.status === 'verified') {
      sendError(res, 409, 'Remittance is already verified', ErrorCodes.VALIDATION_ERROR);
      return;
    }

    // The submitted amount must be exactly what the platform expects for this
    // remittance — a mismatch is a reconciliation error, not something to clamp.
    if (amount !== undefined && amount !== null) {
      const submitted = Number(amount);
      if (!Number.isFinite(submitted) || Math.round(submitted * 100) !== Math.round(Number(existing.amount) * 100)) {
        sendError(
          res,
          400,
          `REMITTANCE_AMOUNT_MISMATCH: expected ₹${Number(existing.amount).toFixed(2)}, submitted ₹${submitted.toFixed(2)}`,
          ErrorCodes.VALIDATION_ERROR
        );
        return;
      }
    }

    const remittance = await CollectionRepository.submitRemittanceEvidence({
      remittanceId,
      utr: transferRef,
      receivingAccount: receivingAccount ? String(receivingAccount) : null,
      notes: notes ? String(notes) : null,
      submittedBy: callerId ? String(callerId) : null,
    });

    if (!remittance) {
      sendError(
        res,
        409,
        'Remittance is already submitted or verified — wait for admin reconciliation',
        ErrorCodes.VALIDATION_ERROR
      );
      return;
    }

    sendSuccess(res, 200, 'Cash remittance submitted for admin reconciliation', {
      remittanceId: remittance._id,
      status: remittance.status,
      amount: remittance.amount,
      utr: remittance.utr,
      receivingAccount: remittance.receiving_account,
      submittedAt: remittance.submitted_at,
      submittedBy: remittance.submitted_by,
    });
  } catch (error: any) {
    if (error?.code === '23505') {
      // ux_remittance_utr — one transfer reference may clear one remittance only.
      sendError(res, 409, 'This UTR has already been submitted for another remittance', ErrorCodes.VALIDATION_ERROR);
      return;
    }
    console.error('[PROVIDER_COLLECTION] request failed:', error);
    sendError(res, 500, 'Failed submitting cash remittance', ErrorCodes.INTERNAL_ERROR);
  }
};

// 9. Provider Collection History
export const getProviderCollectionHistory = async (req: Request, res: Response): Promise<void> => {
  try {
    const { method, status } = req.query;

    const providerId = await resolveScopedProviderId(
      req,
      res,
      'Forbidden: cannot access another provider\'s collection history',
      req.query.providerId as string
    );
    if (!providerId) return;

    const { collections } = await CollectionRepository.findCollections({
      providerId: String(providerId),
      method: method as string,
      status: status as string,
      limit: 50,
    });

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const todayCollections = collections.filter((c) => new Date(c.createdAt) >= todayStart);

    const upiTodayTotal = todayCollections
      .filter((c) => c.method === 'PROVIDER_UPI' && (c.status === 'CONFIRMED_BY_BOTH' || c.status === 'VERIFIED'))
      .reduce((sum, c) => sum + (c.amount_snapshot?.amount || c.amount), 0);

    const cashTodayTotal = todayCollections
      .filter((c) => c.method === 'PROVIDER_CASH' && (c.status === 'CASH_CONFIRMED' || c.status === 'VERIFIED'))
      .reduce((sum, c) => sum + (c.amount_snapshot?.amount || c.amount), 0);

    sendSuccess(res, 200, 'Provider collection history retrieved', {
      collections,
      todaySummary: {
        upiTotal: upiTodayTotal,
        cashTotal: cashTodayTotal,
        grandTotal: upiTodayTotal + cashTodayTotal,
      },
    });
  } catch (error: any) {
    console.error('[PROVIDER_COLLECTION] request failed:', error);
    sendError(res, 500, 'Failed fetching collection history', ErrorCodes.INTERNAL_ERROR);
  }
};

// 10. Raise Payment Dispute
export const raisePaymentDispute = async (req: Request, res: Response): Promise<void> => {
  try {
    const callerId = callerIdOf(req);
    const { collectionId, reason } = req.body;

    const collection = await CollectionRepository.findById(collectionId);
    if (!collection) {
      sendError(res, 404, 'Provider collection record not found', ErrorCodes.NOT_FOUND);
      return;
    }

    // IDOR guard — only a participant (customer or provider) of the collection may dispute.
    const isCustomer = collection.customer_id && String(callerId) === String(collection.customer_id);
    const isProvider = collection.provider_id && String(callerId) === String(collection.provider_id);
    if (!isAdminCaller(req) && !(isCustomer || isProvider)) {
      sendError(res, 403, 'Forbidden: only the customer or provider of this collection can raise a dispute', FORBIDDEN);
      return;
    }

    // Derive the raiser identity server-side; never trust a client-supplied raisedBy.
    const raisedBy = isAdminCaller(req) ? 'admin' : (isProvider ? 'provider' : 'customer');
    const updated = await CollectionRepository.updateCollection(collection.id, {
      status: 'DISPUTED',
      dispute: { reason, raisedBy, raisedAt: new Date().toISOString() },
    });

    sendSuccess(res, 200, 'Payment dispute raised successfully', {
      collectionId: updated?._id || collection._id,
      bookingId: updated?.booking_id || collection.booking_id,
      status: 'DISPUTED',
      reason,
      raisedBy: raisedBy || 'user',
    });
  } catch (error: any) {
    console.error('[PROVIDER_COLLECTION] request failed:', error);
    sendError(res, 500, 'Failed raising payment dispute', ErrorCodes.INTERNAL_ERROR);
  }
};
