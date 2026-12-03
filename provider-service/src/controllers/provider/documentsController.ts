import { Response } from 'express';
import { AuthRequest } from '../../middleware/authMiddleware';
import { ProviderRepository } from '../../repositories/providerRepository';
import { getDb } from '../../config/db';

// @desc    Real document & KYC status for the provider-facing documents page.
//          Everything here is derived from stored state only:
//           * providers.kyc_status / is_verified / kyc_rejection_reason
//           * providers.verification_docs (upload presence — no timestamps exist)
//           * providers.pan_verified / aadhaar_last4 / gstin
//           * provider_bank_details (verification lane incl. failure_reason)
//           * provider.verification_actions (real admin decision dates)
//          Document EXPIRY dates are not captured anywhere in the schema today,
//          so `expiresAt` is always null and the UI must say "not tracked"
//          instead of inventing one.
// @route   GET /api/providers/documents
// @access  Private/Provider
export const getProviderDocuments = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const provider = await ProviderRepository.findByUserId(String(req.user?.id || req.user?._id));
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }

    const db = getDb();

    const [bankRes, actionsRes] = await Promise.all([
      db.query(
        `SELECT status, failure_reason, verified_at, bank_name, ifsc_code, account_number_last4
         FROM provider.provider_bank_details WHERE provider_id = $1`,
        [provider.id]
      ),
      // Latest real admin decisions (approval timeline) for this provider.
      db.query(
        `SELECT DISTINCT ON (action_type) action_type, status, details, created_at
         FROM provider.verification_actions
         WHERE provider_id = $1
         ORDER BY action_type, created_at DESC`,
        [provider.id]
      ),
    ]);

    const bank = bankRes.rows[0];
    const actionByType: Record<string, any> = {};
    for (const a of actionsRes.rows) actionByType[a.action_type] = a;

    const docs = (provider as any).verification_docs || {};
    const kycDecision = actionByType['approved'] || actionByType['rejected'] || null;

    const maskTail = (val?: string | null) =>
      val && val.length >= 4 ? `••••${String(val).slice(-4)}` : val || null;

    res.json({
      kyc: {
        status: provider.kyc_status || 'pending',
        isVerified: Boolean(provider.is_verified),
        rejectionReason: provider.kyc_rejection_reason || null,
        onboardingStatus: provider.onboarding_status || 'DRAFT',
        decidedAt: kycDecision?.created_at || null,
      },
      documents: [
        {
          key: 'aadhaar',
          title: 'Identity Proof (Aadhaar)',
          status: provider.kyc_status === 'verified'
            ? 'verified'
            : (docs.aadhaar_front_url || docs.id_proof_url) ? 'uploaded' : 'missing',
          detail: provider.aadhaar_last4 ? `Linked to ••••${provider.aadhaar_last4}` : null,
          expiresAt: null,
        },
        {
          key: 'selfie',
          title: 'Selfie / Liveness Proof',
          status: docs.selfie_url ? (provider.kyc_status === 'verified' ? 'verified' : 'uploaded') : 'missing',
          detail: null,
          expiresAt: null,
        },
        {
          key: 'pan',
          title: 'PAN Card',
          status: provider.pan_verified
            ? 'verified'
            : provider.pan_number ? 'uploaded' : 'missing',
          detail: provider.pan_number ? maskTail(String(provider.pan_number)) : null,
          expiresAt: null,
        },
        {
          key: 'gst',
          title: 'GST Registration (optional)',
          status: provider.is_gst_registered && provider.gstin ? 'uploaded' : 'not_provided',
          detail: provider.gstin ? maskTail(String(provider.gstin)) : null,
          expiresAt: null,
        },
        {
          key: 'bank',
          title: 'Payout Bank Account',
          status: bank ? (bank.status || 'pending') : 'missing',
          detail: bank
            ? `${bank.bank_name || 'Bank'} ••••${bank.account_number_last4 || ''} · ${bank.ifsc_code || ''}`
            : null,
          failureReason: bank?.failure_reason || null,
          verifiedAt: bank?.verified_at || null,
          expiresAt: null,
        },
      ],
      // Honest capability statement: the schema has no document expiry data.
      expiryTracking: false,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};
