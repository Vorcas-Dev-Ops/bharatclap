import { Request, Response } from 'express';
import { getDb } from '../../config/db';
import { ProviderRepository } from '../../repositories/providerRepository';
import { CollectionVpaRepository } from '../../repositories/collectionVpaRepository';
import { razorpayXService, RazorpayXConfigError } from '../../services/razorpayXService';
import { getUsersBatch } from '../../utils/internalApi';
import { AuthRequest } from '../../middleware/authMiddleware';

/**
 * The "app QR" payee. A partner's payout bank account and the UPI handle a
 * customer pays to are different things, so the collection VPA is stored and
 * verified separately (provider.provider_collection_vpas).
 *
 * A QR is only ever rendered for a VPA that RazorpayX has confirmed belongs to
 * the partner. Anything else is refused — the previous build hardcoded
 * `bharatclap.provider@upi`, which sent customer money to nobody.
 */

const VPA_PATTERN = /^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/;

/** Handles that belong to the platform, never to a partner. */
const RESERVED_HANDLES = new Set(['bharatclap.provider@upi', 'bharatclap.partner@upi']);

const resolveProviderForCaller = async (callerId: string) => {
  const repo = ProviderRepository;
  let provider = await repo.findByUserId(callerId);
  if (!provider) provider = (await repo.findById(callerId)) as any;
  return provider;
};

const publicView = (row: any) =>
  row
    ? {
        id: row.id,
        vpa: row.vpa,
        status: row.status,
        verifiedAt: row.verified_at,
        note: row.verification_note,
      }
    : null;

const ensureContactId = async (provider: any): Promise<string> => {
  if (provider.razorpay_contact_id) return String(provider.razorpay_contact_id);

  const db = getDb();
  const users = provider.user_id ? await getUsersBatch([String(provider.user_id)]) : [];
  const user = users?.[0];

  const contact = await razorpayXService.createContact({
    _id: provider.id,
    name: user?.name || provider.provider_code || 'BharatClap Partner',
    email: user?.email || undefined,
    phone: (user as any)?.phone || (user as any)?.mobile || undefined,
    provider_code: provider.provider_code,
    bankDetails: provider.bank_details
      ? { accountHolderName: provider.bank_details.account_holder_name }
      : undefined,
  });

  await db.query(`UPDATE provider.providers SET razorpay_contact_id = $1 WHERE id = $2`, [
    contact.id,
    provider.id,
  ]);
  return contact.id;
};

// @desc    Current collection VPA for the signed-in partner
// @route   GET /api/providers/collection-vpa
export const getCollectionVpa = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const provider = await resolveProviderForCaller(String(req.user?.id || ''));
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }
    const repo = new CollectionVpaRepository(getDb());
    const latest = await repo.findLatest(String(provider.id));
    res.json({ collectionVpa: publicView(latest), canGenerateQr: latest?.status === 'verified' });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Submit a collection VPA and start ownership verification
// @route   POST /api/providers/collection-vpa
export const submitCollectionVpa = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const rawVpa = String(req.body?.vpa || '').trim().toLowerCase();
    if (!VPA_PATTERN.test(rawVpa)) {
      res.status(400).json({ message: 'Invalid UPI ID format (expected name@bank)' });
      return;
    }
    if (RESERVED_HANDLES.has(rawVpa)) {
      res.status(400).json({ message: 'This UPI ID belongs to the platform and cannot be used by a partner' });
      return;
    }

    const provider = await resolveProviderForCaller(String(req.user?.id || ''));
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }

    const repo = new CollectionVpaRepository(getDb());
    const row = await repo.upsertPending(String(provider.id), rawVpa);

    if (row.status === 'verified') {
      // Same handle resubmitted — already proven, nothing to redo.
      res.json({
        message: 'UPI ID already verified',
        collectionVpa: publicView(row),
        canGenerateQr: true,
      });
      return;
    }

    let verificationRef: string | null = null;
    let verificationStatus = 'pending';
    try {
      const contactId = await ensureContactId(provider);
      const validation = await razorpayXService.validateVpa(contactId, rawVpa);
      verificationRef = validation.id;
      verificationStatus = validation.status;
      await repo.setVerificationRef(row.id, verificationRef);
    } catch (verificationErr: any) {
      // The platform is misconfigured (no RazorpayX account number): the UPI ID
      // was never tested, so it must stay pending. Marking it rejected would
      // tell the partner their UPI is bad when it is our setting that is.
      if (verificationErr instanceof RazorpayXConfigError) {
        console.error('[COLLECTION-VPA] RazorpayX is not configured for validation:', verificationErr.message);
        res.status(503).json({
          message: 'UPI verification is temporarily unavailable. Please try again later.',
          detail: verificationErr.message,
        });
        return;
      }

      // Verification could not even be started: keep the row pending, tell the
      // partner it failed so they can retry, but never mark it verified.
      await repo.finalise(row.id, 'rejected', verificationErr.message);
      res.status(502).json({
        message: 'Could not start UPI verification. Please try again.',
        detail: verificationErr.message,
      });
      return;
    }

    res.status(202).json({
      message: 'Verification started — we will confirm the UPI ID belongs to you',
      collectionVpa: publicView(await repo.findById(row.id)),
      verificationRef,
      verificationStatus,
      canGenerateQr: false,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Re-poll the verification result (webhook is the primary path)
// @route   POST /api/providers/collection-vpa/refresh
export const refreshCollectionVpa = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const provider = await resolveProviderForCaller(String(req.user?.id || ''));
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }
    const repo = new CollectionVpaRepository(getDb());
    const latest = await repo.findLatest(String(provider.id));
    if (!latest) {
      res.status(404).json({ message: 'No UPI ID submitted yet' });
      return;
    }
    if (latest.status !== 'pending' || !latest.verification_ref) {
      res.json({ collectionVpa: publicView(latest), canGenerateQr: latest.status === 'verified' });
      return;
    }

    const validation = await razorpayXService.getVpaValidation(String(latest.verification_ref));
    const accountStatus = validation?.results?.account_status;
    const isComplete = String(validation?.status || '').toLowerCase() === 'completed';

    if (isComplete) {
      const updated =
        accountStatus === 'active'
          ? await repo.finalise(latest.id, 'verified', validation?.results?.registered_name || null)
          : await repo.finalise(latest.id, 'rejected', validation?.results?.failure_reason || 'UPI ID could not be verified');
      res.json({ collectionVpa: publicView(updated), canGenerateQr: updated?.status === 'verified' });
      return;
    }

    res.json({ collectionVpa: publicView(latest), canGenerateQr: false, verificationStatus: validation?.status });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Revoke the collection VPA (QRs stop being issued immediately)
// @route   DELETE /api/providers/collection-vpa
export const revokeCollectionVpa = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const provider = await resolveProviderForCaller(String(req.user?.id || ''));
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }
    await new CollectionVpaRepository(getDb()).revoke(String(provider.id));
    res.json({ message: 'Collection UPI ID revoked', canGenerateQr: false });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Internal: resolve the verified collection VPA for a partner
// @route   POST /api/providers/internal/collection-vpa/resolve
// @access  Internal
export const resolveCollectionVpaInternal = async (req: Request, res: Response): Promise<void> => {
  try {
    const providerIdRaw = String(req.body?.provider_id || '').trim();
    if (!providerIdRaw) {
      res.status(400).json({ message: 'provider_id is required' });
      return;
    }

    let provider = await ProviderRepository.findById(providerIdRaw);
    if (!provider) provider = await ProviderRepository.findByUserId(providerIdRaw);
    if (!provider) provider = await ProviderRepository.findByProviderCode(providerIdRaw);
    if (!provider) {
      res.status(404).json({ message: 'Provider not found' });
      return;
    }

    const verified = await new CollectionVpaRepository(getDb()).findVerified(String(provider.id));
    if (!verified) {
      res.status(409).json({
        code: 'COLLECTION_VPA_NOT_VERIFIED',
        message: 'Partner has no verified collection UPI ID',
        provider_id: String(provider.id),
      });
      return;
    }

    res.json({
      provider_id: String(provider.id),
      vpa_id: verified.id,
      vpa: verified.vpa,
      verified_at: verified.verified_at,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};
