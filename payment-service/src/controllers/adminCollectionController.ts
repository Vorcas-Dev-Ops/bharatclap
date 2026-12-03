import { Request, Response } from 'express';
import { CollectionRepository } from '../repositories/collectionRepository';
import { AuthRequest } from '../middleware/authMiddleware';
import { sendProviderNotification, reevaluateProviderCodState } from '../utils/internalApi';
import { sendSuccess, sendError, ErrorCodes } from '@bharatclap/shared';

// 1. Admin Collections Table Endpoint
export const getAdminProviderCollections = async (req: Request, res: Response): Promise<void> => {
  try {
    const { page = 1, limit = 20, method, status, search } = req.query;

    const pageNum = Number(page);
    const limitNum = Number(limit);

    const { collections, total } = await CollectionRepository.findCollections({
      method: method as string,
      status: status as string,
      search: search as string,
      page: pageNum,
      limit: limitNum,
    });

    sendSuccess(res, 200, 'Admin provider collections retrieved', {
      collections,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        pages: Math.ceil(total / limitNum),
      },
    });
  } catch (error: any) {
    console.error('[ADMIN_COLLECTION] request failed:', error);
    sendError(res, 500, 'Failed fetching admin provider collections', ErrorCodes.INTERNAL_ERROR);
  }
};

// 2. Admin Finance Dashboard Metrics Endpoint
export const getAdminCollectionMetrics = async (req: Request, res: Response): Promise<void> => {
  try {
    const { collections } = await CollectionRepository.findCollections({ limit: 1000 });

    const confirmed = collections.filter((c) =>
      ['CONFIRMED_BY_BOTH', 'CASH_CONFIRMED', 'VERIFIED'].includes(c.status)
    );

    const upiCollectionsTotal = confirmed
      .filter((c) => c.method === 'PROVIDER_UPI')
      .reduce((sum, c) => sum + (c.amount_snapshot?.amount || c.amount), 0);

    const cashCollectionsTotal = confirmed
      .filter((c) => c.method === 'PROVIDER_CASH')
      .reduce((sum, c) => sum + (c.amount_snapshot?.amount || c.amount), 0);

    const totalCollections = upiCollectionsTotal + cashCollectionsTotal;
    const cashFallbackPercent = collections.length > 0
      ? Number(((collections.filter((c) => c.method === 'PROVIDER_CASH').length / collections.length) * 100).toFixed(2))
      : 0;

    const pendingConfirmationsCount = collections.filter((c) =>
      ['CUSTOMER_CONFIRMED', 'PROVIDER_CONFIRMED'].includes(c.status)
    ).length;

    const disputesCount = collections.filter((c) =>
      ['DISPUTED', 'UNDER_REVIEW'].includes(c.status)
    ).length;

    const remittances = await CollectionRepository.findRemittances();

    const pendingRemittanceTotal = remittances
      .filter((r) => r.status === 'pending' || r.status === 'PENDING_REMITTANCE')
      .reduce((sum, r) => sum + r.amount, 0);

    const remittedTotal = remittances
      .filter((r) => r.status === 'collected' || r.status === 'REMITTED')
      .reduce((sum, r) => sum + r.amount, 0);

    const reconciledTotal = remittances
      .filter((r) => r.status === 'verified' || r.status === 'RECONCILED')
      .reduce((sum, r) => sum + r.amount, 0);

    sendSuccess(res, 200, 'Admin collection metrics retrieved', {
      metrics: {
        totalProviderCollections: totalCollections,
        providerUpiCollections: upiCollectionsTotal,
        providerCashCollections: cashCollectionsTotal,
        cashFallbackPercent,
        pendingConfirmationsCount,
        disputesCount,
        cashPendingRemittance: pendingRemittanceTotal,
        cashRemitted: remittedTotal,
        cashReconciled: reconciledTotal,
      },
    });
  } catch (error: any) {
    console.error('[ADMIN_COLLECTION] request failed:', error);
    sendError(res, 500, 'Failed fetching admin collection metrics', ErrorCodes.INTERNAL_ERROR);
  }
};

// 3. Admin Cash Remittance Reconciliation
export const reconcileCashRemittance = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { remittanceId, notes, verificationRef, bankReference, verifiedAmount, amountCredited } = req.body;

    if (!remittanceId) {
      sendError(res, 400, 'remittanceId is required', ErrorCodes.VALIDATION_ERROR);
      return;
    }

    // #14: capture the reconciling admin from the authenticated session (not the
    // request body) so the audit trail cannot be spoofed.
    const adminId = req.user?._id ? String(req.user._id) : undefined;
    const credited = verifiedAmount ?? amountCredited;

    let result;
    try {
      result = await CollectionRepository.verifyRemittance({
        remittanceId,
        adminUserId: adminId,
        // Bank statement reference that proves the credit landed.
        verificationRef: verificationRef || bankReference || null,
        notes: notes ? String(notes) : null,
        verifiedAmount: credited !== undefined && credited !== null ? Number(credited) : null,
      });
    } catch (verifyErr: any) {
      if (verifyErr?.statusCode === 400) {
        sendError(res, 400, verifyErr.message, ErrorCodes.VALIDATION_ERROR);
        return;
      }
      throw verifyErr;
    }

    if (!result) {
      sendError(res, 404, 'Cash remittance record not found', ErrorCodes.NOT_FOUND);
      return;
    }

    const { remittance, alreadyVerified } = result;

    // #14: notify the provider who deposited the cash that the remittance was
    // reconciled/verified. Best-effort — never fail the reconciliation on a
    // notification error.
    if (!alreadyVerified) {
      try {
        const providerUserId = await CollectionRepository.findProviderUserId(remittance.providerId);
        if (providerUserId) {
          await sendProviderNotification(
            providerUserId,
            'Cash Remittance Reconciled',
            `Your cash remittance of \u20B9${Number(remittance.amount).toLocaleString('en-IN')} has been verified and reconciled by our team.`,
            'payment_alert',
            { remittanceId: remittance._id, amount: remittance.amount, reconciledBy: adminId || 'admin' }
          );
        }
      } catch (notifyErr: any) {
        console.error('[ADMIN_COLLECTION] provider reconciliation notification failed:', notifyErr?.message || notifyErr);
      }
    }

    // Verifying the remittance cleared the partner's COD due in this service;
    // ask provider-service to re-evaluate so a suspension lifts right away
    // instead of waiting for the cron sweep. Best-effort by design.
    if (!alreadyVerified) {
      void reevaluateProviderCodState(String(remittance.provider_id));
    }

    sendSuccess(res, 200, alreadyVerified
      ? 'Cash remittance was already verified'
      : 'Cash remittance reconciled successfully', {
      remittanceId: remittance._id,
      status: remittance.status,
      alreadyVerified,
      utr: remittance.utr,
      verificationRef: remittance.verification_ref,
      reconciledBy: adminId || null,
      reconciledAt: remittance.verified_at || new Date(),
    });
  } catch (error: any) {
    console.error('[ADMIN_COLLECTION] request failed:', error);
    sendError(res, 500, 'Failed reconciling cash remittance', ErrorCodes.INTERNAL_ERROR);
  }
};

// 4. Admin Payment Dispute Resolution
export const resolvePaymentDispute = async (req: Request, res: Response): Promise<void> => {
  try {
    const id = req.params.id as string;
    const { resolution, adminUserId, remarks } = req.body;

    if (!resolution || !['RESOLVED_CUSTOMER', 'RESOLVED_PROVIDER'].includes(resolution)) {
      sendError(res, 400, 'Valid resolution outcome (RESOLVED_CUSTOMER or RESOLVED_PROVIDER) is required', ErrorCodes.VALIDATION_ERROR);
      return;
    }

    const collection = await CollectionRepository.findById(id);
    if (!collection) {
      sendError(res, 404, 'Provider collection record not found', ErrorCodes.NOT_FOUND);
      return;
    }

    const updated = await CollectionRepository.updateCollection(collection.id, {
      status: resolution,
    });

    sendSuccess(res, 200, `Dispute resolved in favor of ${resolution === 'RESOLVED_CUSTOMER' ? 'Customer' : 'Provider'}`, {
      collectionId: updated?._id || collection._id,
      bookingId: updated?.booking_id || collection.booking_id,
      status: resolution,
      resolvedBy: adminUserId || 'admin',
      remarks,
    });
  } catch (error: any) {
    console.error('[ADMIN_COLLECTION] request failed:', error);
    sendError(res, 500, 'Failed resolving payment dispute', ErrorCodes.INTERNAL_ERROR);
  }
};
