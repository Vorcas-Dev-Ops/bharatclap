import { Response } from 'express';
import { AuthRequest } from '../../middleware/authMiddleware';
import { getDb } from '../../config/db';
import { ProviderRepository } from '../../repositories/providerRepository';
import type { ProviderEntity } from '../../repositories/providerRepository';
import { ProviderServiceRepository } from '../../repositories/providerServiceRepository';
import { saveFileToCloud, deleteFileFromCloud } from '../../utils/fileHelper';
import { getUsersBatch, getCatalogBatch, sendProviderNotification } from '../../utils/internalApi';
import bcrypt from 'bcryptjs';
import axios from 'axios';
import { encrypt } from '@bharatclap/shared';
import { initializeProviderWalletOnce } from '../../services/walletLedgerService';
import { generateProviderCode } from '../../utils/providerIdGenerator';
import { CollectionVpaRepository } from '../../repositories/collectionVpaRepository';
import { submitCollectionVpa } from './collectionVpaController';

interface ResolvedSubService {
  _id: string;
  subservice_name: string;
}

/**
 * Security & DPDP Compliance:
 * Sanitizes onboarding draft JSONB. Strips raw PAN numbers, Aadhaar numbers,
 * and full bank account numbers from onboarding draft JSONB.
 * Retains only masked or last-4 references for draft previews so plaintext sensitive credentials
 * are NEVER persisted in draft storage or exposed via GET /api/providers/me.
 */
export const sanitizeOnboardingDraft = (draft: any): any => {
  if (!draft || typeof draft !== 'object') return draft;
  const safe = { ...draft };

  // Strip raw PAN and convert to masked / last4 if present
  if (safe.pan_number) {
    const raw = String(safe.pan_number).trim().toUpperCase();
    if (raw.length === 10) {
      safe.pan_last4 = raw.slice(-4);
      safe.has_pan = true;
    }
    delete safe.pan_number;
  }

  // Strip raw Aadhaar and convert to masked / last4 if present
  if (safe.aadhaar_number) {
    const raw = String(safe.aadhaar_number).replace(/\s/g, '');
    if (raw.length === 12) {
      safe.aadhaar_last4 = raw.slice(-4);
      safe.has_aadhaar = true;
    }
    delete safe.aadhaar_number;
  }

  // Strip any raw bank account credentials from draft JSONB
  delete safe.account_number;
  delete safe.accountNumber;
  delete safe.bank_account_number;
  delete safe.bankAccountNumber;
  delete safe.card_number;
  delete safe.cvv;

  return safe;
};

const calculateRegistrationState = (provider: any, services: any[]) => {
  const servicesCompleted = Array.isArray(services) && services.length > 0;
  // Locations must be explicitly saved during onboarding (migration 048).
  // legacy fallback: GPS live_location set by the app's location ping.
  const locationsCompleted = Boolean(
    (Array.isArray(provider.service_locations) && provider.service_locations.length > 0) ||
    provider.live_location
  );
  // ponytail: identity is "completed" if docs were persisted, draft flags exist, or already verified
  const draft = provider.onboarding_draft || {};
  const docs = provider.verification_docs || {};
  const identityCompleted = Boolean(
    provider.kyc_status === 'verified' || provider.is_verified ||
    draft.has_pan || draft.has_aadhaar || provider.aadhaar_last4 ||
    docs.id_proof_url || docs.aadhaar_front_url
  );
  const bankCompleted = Boolean(provider.bank_details?.account_holder_name || provider.bank_details?.ifsc_code);

  const completed = servicesCompleted && locationsCompleted && identityCompleted && bankCompleted;

  let applicationStatus = 'PENDING';
  if (provider.kyc_status === 'verified' || provider.is_verified) {
    applicationStatus = 'VERIFIED';
  } else if (provider.kyc_status === 'rejected') {
    applicationStatus = 'REJECTED';
  } else if (completed) {
    applicationStatus = 'UNDER_REVIEW';
  }

  return {
    registration: {
      services_completed: servicesCompleted,
      locations_completed: locationsCompleted,
      identity_completed: identityCompleted,
      bank_completed: bankCompleted,
      completed,
    },
    application_status: applicationStatus,
  };
};

/**
 * The outcome of resolving the provider profile that belongs to the signed-in
 * partner. The three cases are kept apart on purpose:
 *  - live    : the profile exists and is active.
 *  - deleted : an admin removed the profile. The soft-deleted row still owns
 *              `ux_provider_user`, so a profile can never be created again for
 *              that user; the caller has to answer 403 instead of inserting.
 *  - missing : there is no profile for this account at all.
 */
type OwnProviderResolution =
  | { kind: 'live'; provider: ProviderEntity }
  | { kind: 'deleted'; provider: ProviderEntity }
  | { kind: 'missing' };

/**
 * Resolves the provider profile of the signed-in partner, provisioning it on a
 * first login.
 *
 * The provisioning insert is race-safe: the partner app fires more than one
 * GET /providers/me right after the OTP login, and a plain INSERT lets one
 * request win while the other one dies on `ux_provider_user`.
 */
const resolveOwnProvider = async (userId: string, role?: string): Promise<OwnProviderResolution> => {
  const live = await ProviderRepository.findByUserId(userId);
  if (live) return { kind: 'live', provider: live };

  // A soft-deleted profile is invisible to findByUserId but still occupies the
  // unique index, so it has to be detected explicitly.
  const includingDeleted = await ProviderRepository.findByUserIdIncludingDeleted(userId);
  if (includingDeleted) return { kind: 'deleted', provider: includingDeleted };

  // Only a partner account gets a profile provisioned for it. An admin that
  // opens the partner endpoints has no profile of their own.
  if (role !== 'provider') return { kind: 'missing' };

  const { provider, created } = await ProviderRepository.provisionForUser(userId);
  if (created) {
    await initializeProviderWalletOnce(provider.id, 0);
    return { kind: 'live', provider };
  }
  // A concurrent request created the profile first.
  if (provider && !provider.deleted_at) return { kind: 'live', provider };
  if (provider) return { kind: 'deleted', provider };
  return { kind: 'missing' };
};

// @desc    Get current provider profile
// @route   GET /api/providers/me
// @access  Private/Provider
export const getMyProviderProfile = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const userIdStr = String(req.user?.id || req.user?._id);
    const resolution = await resolveOwnProvider(userIdStr, req.user?.role);
    if (resolution.kind === 'deleted') {
      res.status(403).json({
        code: 'PROVIDER_DELETED',
        message: 'This provider account was deleted. Please contact support.',
      });
      return;
    }
    if (resolution.kind === 'missing') {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }
    let provider = resolution.provider;

    if (!provider.provider_code) {
      await generateProviderCode(provider.id).catch(() => {});
      provider = await ProviderRepository.findById(provider.id) || provider;
    }

    const services = await ProviderServiceRepository.getServicesForProvider(provider.id);
    const subserviceIds = [...new Set(services.flatMap(s => s.subservice_ids).map(String))];
    const BOOKING_URL = process.env.BOOKING_SERVICE_URL || 'http://127.0.0.1:5004';
    const { getInternalServiceKey } = require('@bharatclap/shared');

    const [catalogData, users, providerStatsRes] = await Promise.all([
      getCatalogBatch(subserviceIds, [], [], []).catch(() => ({ subservices: [], services: [], categories: [], coupons: [] })),
      getUsersBatch([provider.user_id]).catch(() => []),
      axios.get(
        `${BOOKING_URL}/api/bookings/provider/${provider.id}/stats`,
        {
          headers: { 'x-internal-service-key': getInternalServiceKey() },
          timeout: 2000
        }
      ).catch(() => ({ data: { total_jobs: 0, completed_jobs: 0, earnings: 0 } }))
    ]);

    const subserviceMap = new Map<string, ResolvedSubService>(
      (catalogData?.subservices || []).map((s: any) => [String(s._id || s.id), s as ResolvedSubService])
    );

    const processedServices = services.map(s => ({
      ...s,
      subservice_ids: (s.subservice_ids || []).map(id => subserviceMap.get(String(id)) || { _id: id, subservice_name: '—' })
    }));

    const profileData = { ...provider } as any;
    const user = Array.isArray(users) && users.length ? users[0] : (req.user ? { _id: req.user._id, name: req.user.name, role: req.user.role } : null);
    profileData.user_id = user ?? provider.user_id;

    const providerStats = providerStatsRes.data;
    profileData.total_jobs     = providerStats.total_jobs     ?? provider.total_bookings ?? 0;
    profileData.completed_jobs = providerStats.completed_jobs ?? provider.successful_bookings ?? 0;
    profileData.earnings       = providerStats.earnings        ?? 0;
    const kitPaidRes = await db.query(
      `SELECT id, status, updated_at FROM provider.provider_orders WHERE provider_id = $1 AND order_type = 'starter_kit' AND status = 'paid' LIMIT 1`,
      [provider.id]
    ).catch(() => ({ rowCount: 0, rows: [] }));
    const paidOrder = kitPaidRes?.rows?.[0];
    const hasPaidKit = provider.kit_payment_status === 'PAID' || (kitPaidRes?.rowCount || 0) > 0;
    
    // Canonical lifecycle fields
    profileData.onboarding_status = provider.onboarding_status || 'DRAFT';
    profileData.kyc_status = provider.kyc_status || 'pending';
    // Onboarding evidence keys consumed by the app AuthGate (serviceapp auth_gate.dart)
    profileData.service_locations = Array.isArray(provider.service_locations) ? provider.service_locations : [];
    profileData.aadhaar_last4 = provider.aadhaar_last4 || null;
    profileData.aadhar_last4 = provider.aadhaar_last4 || null;
    profileData.verification_docs = provider.verification_docs || {};
    profileData.kit_payment_status = hasPaidKit ? 'PAID' : (provider.kit_payment_status || 'PENDING');
    profileData.kit_payment_id = provider.kit_payment_id || paidOrder?.id || null;
    profileData.kit_payment_date = provider.kit_payment_date || paidOrder?.updated_at || null;
    profileData.kit_collection_id = provider.kit_collection_id || null;
    profileData.kit_collection_status = provider.kit_collection_status || (hasPaidKit ? 'PENDING' : 'NOT_APPLICABLE');
    profileData.kit_collected_at = provider.kit_collected_at || null;
    profileData.kit_collected_by_name = provider.kit_collected_by_name || null;
    profileData.access_type = provider.access_type || 'NONE';
    profileData.access_status = provider.access_status || 'PENDING';
    profileData.availability_status = provider.availability_status || 'available';
    profileData.is_online = Boolean(provider.is_online);

    profileData.dispatch_eligible = Boolean(
      profileData.onboarding_status === 'APPROVED' &&
      profileData.kyc_status === 'verified' &&
      profileData.kit_payment_status === 'PAID' &&
      profileData.kit_collection_status === 'COLLECTED' &&
      profileData.access_status === 'ACTIVE' &&
      profileData.availability_status === 'available' &&
      profileData.is_online &&
      !provider.is_wallet_blocked &&
      provider.status !== 'suspended' &&
      provider.status !== 'blocked' &&
      !provider.deleted_at
    );

    // Legacy compatibility fields
    profileData.kitPurchased = profileData.kit_payment_status === 'PAID';
    profileData.kit_purchased = profileData.kit_payment_status === 'PAID';
    profileData.kitCollected = profileData.kit_collection_status === 'COLLECTED';
    profileData.onboardingCompleted = profileData.onboarding_status === 'APPROVED' && profileData.kit_payment_status === 'PAID' && profileData.kit_collection_status === 'COLLECTED' && profileData.access_status === 'ACTIVE';
    profileData.isFreeAccessEnabled = profileData.access_type === 'FREE' || profileData.access_mode === 'free' || true;

    const regState = calculateRegistrationState(provider, processedServices);

    res.json({
      ...profileData,
      services: processedServices,
      registration: regState.registration,
      application_status: regState.application_status,
      onboarding_status: profileData.onboarding_status,
      onboarding_step: provider.onboarding_step ?? 0,
      onboarding_draft: provider.onboarding_draft ? sanitizeOnboardingDraft(provider.onboarding_draft) : null,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Update current provider profile
// @route   PUT /api/providers/me
// @access  Private/Provider
export const updateMyProviderProfile = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const userIdStr = String(req.user?.id || req.user?._id);
    const resolution = await resolveOwnProvider(userIdStr, req.user?.role);
    if (resolution.kind === 'deleted') {
      res.status(403).json({
        code: 'PROVIDER_DELETED',
        message: 'This provider account was deleted. Please contact support.',
      });
      return;
    }
    if (resolution.kind === 'missing') {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }
    let provider = resolution.provider;

    // Anti-tamper: once an admin has verified KYC, identity documents are locked.
    if (provider.kyc_status === 'verified' && req.body.verification_docs !== undefined) {
      res.status(403).json({ message: 'Identity documents are locked after verification. Contact support to update them.' });
      return;
    }

    const {
      availability_status,
      bank_details,
      service_locations,
      onboarding_draft,
      onboarding_step,
      service_radius,
      aadhar_id,
      verification_docs,
    } = req.body;

    const updates: string[] = ['updated_at = NOW()'];
    const values: any[] = [provider.id];

    if (onboarding_draft !== undefined) {
      const sanitizedDraft = sanitizeOnboardingDraft(onboarding_draft);
      values.push(JSON.stringify(sanitizedDraft));
      updates.push(`onboarding_draft = $${values.length}::jsonb`);
    }
    if (onboarding_step !== undefined) {
      values.push(Number(onboarding_step));
      updates.push(`onboarding_step = $${values.length}`);
    }
    if (service_radius !== undefined) {
      values.push(Number(service_radius));
      updates.push(`service_radius = $${values.length}`);
    }
    if (availability_status !== undefined) {
      values.push(availability_status);
      updates.push(`availability_status = $${values.length}`);
    }
    if (service_locations !== undefined) {
      // App sends a list of selected area/location ids from GET /api/locations
      const cleanLocations = Array.isArray(service_locations)
        ? service_locations.map(l => (typeof l === 'string' ? l : String(l?._id || l?.id || l?.name || ''))).filter(Boolean)
        : [];
      values.push(JSON.stringify(cleanLocations));
      updates.push(`service_locations = $${values.length}::jsonb`);
    }
    if (aadhar_id !== undefined) {
      // DPDP: never store the full Aadhaar number, only the last 4 digits
      const rawAadhar = String(aadhar_id).replace(/\s/g, '');
      const last4 = rawAadhar.length >= 4 ? rawAadhar.slice(-4) : null;
      values.push(last4);
      updates.push(`aadhaar_last4 = $${values.length}`);
    }
    if (verification_docs !== undefined && typeof verification_docs === 'object') {
      // Convert base64 data URIs to stored file URLs so profiles stay lightweight.
      // Uploads run in parallel — sequential Cloudinary calls previously pushed
      // this PUT past the mobile client's receive timeout (request aborted).
      const existing = (provider.verification_docs && typeof provider.verification_docs === 'object') ? provider.verification_docs : {};
      const docKeys = ['selfie_url', 'id_proof_url', 'aadhaar_front_url', 'aadhaar_back_url'];
      const resolved = await Promise.all(
        docKeys.map(async (key) => {
          const value = (verification_docs as any)[key];
          if (typeof value !== 'string' || value.length === 0) return null;
          if (value.startsWith('data:')) {
            const uploadRes = await saveFileToCloud(value, 'verification-docs');
            return [key, uploadRes.secure_url] as const;
          }
          return [key, value] as const;
        })
      );
      const merged: Record<string, any> = { ...existing };
      for (const entry of resolved) {
        if (entry) merged[entry[0]] = entry[1];
      }
      values.push(JSON.stringify(merged));
      updates.push(`verification_docs = $${values.length}::jsonb`);
    }

    await db.query(
      `UPDATE provider.providers SET ${updates.join(', ')} WHERE id = $1`,
      values
    );

    if (bank_details) {
      const cleanAccount = String(bank_details.accountNumber || bank_details.account_number || '').trim();
      const cleanHolder = String(bank_details.accountHolderName || bank_details.account_holder_name || '').trim();
      const cleanIfsc = String(bank_details.ifscCode || bank_details.ifsc_code || '').trim().toUpperCase();
      const cleanBank = String(bank_details.bankName || bank_details.bank_name || '').trim();

      if (cleanHolder && cleanIfsc) {
        // Whether the account really changed has to be known BEFORE the write:
        // a change invalidates the RazorpayX onboarding that was built from the
        // old details.
        const prevRes = await db.query(
          `SELECT account_holder_name, account_number_last4, ifsc_code
             FROM provider.provider_bank_details
            WHERE provider_id = $1`,
          [provider.id]
        );
        const prev = prevRes.rows[0];
        const accountChanged =
          !prev ||
          String(prev.account_holder_name || '').trim().toLowerCase() !== cleanHolder.toLowerCase() ||
          String(prev.ifsc_code || '').trim().toUpperCase() !== cleanIfsc ||
          (!!cleanAccount && String(prev.account_number_last4 || '') !== cleanAccount.slice(-4));

        const encryptedAccount = cleanAccount ? encrypt(cleanAccount) : null;
        await db.query(
          `INSERT INTO provider.provider_bank_details (
             provider_id, account_holder_name, account_number_last4, account_number_encrypted, ifsc_code, bank_name, status
           ) VALUES ($1, $2, $3, $4, $5, $6, 'pending')
           ON CONFLICT (provider_id) DO UPDATE SET
             account_holder_name = EXCLUDED.account_holder_name,
             -- An empty account number must never wipe the stored last four
             -- digits: the encrypted value is kept, so the mask has to be too.
             account_number_last4 = COALESCE(NULLIF(EXCLUDED.account_number_last4, ''), provider.provider_bank_details.account_number_last4),
             account_number_encrypted = COALESCE(EXCLUDED.account_number_encrypted, provider.provider_bank_details.account_number_encrypted),
             ifsc_code = EXCLUDED.ifsc_code,
             bank_name = EXCLUDED.bank_name,
             -- The cooldown anchor only moves when the account really changed.
             -- A partner who has never had a payout account has nothing that
             -- could be taken over, so the first save leaves it unset.
             details_changed_at = CASE WHEN $7::boolean THEN NOW() ELSE provider.provider_bank_details.details_changed_at END,
             updated_at = NOW()`,
          [provider.id, cleanHolder, cleanAccount.slice(-4), encryptedAccount, cleanIfsc, cleanBank, accountChanged]
        );

        if (accountChanged) {
          // The RazorpayX fund account was built from the OLD details. Keeping
          // it would pay out to an account that no longer matches the stored
          // bank row, so it is dropped: the onboarding backfill builds a new
          // one from these details and the payout stays on hold until RazorpayX
          // verifies it.
          const invalidated = await db.query(
            `UPDATE provider.providers
                SET razorpay_fund_account_id = NULL,
                    razorpay_account_status = NULL,
                    updated_at = NOW()
              WHERE id = $1 AND razorpay_fund_account_id IS NOT NULL`,
            [provider.id]
          );
          if (invalidated.rowCount) {
            await db.query(
              `UPDATE provider.provider_bank_details
                  SET status = 'pending',
                      razorpay_validation_id = NULL,
                      failure_reason = NULL,
                      manual_attention_required = FALSE,
                      manual_attention_reason = NULL,
                      updated_at = NOW()
                WHERE provider_id = $1`,
              [provider.id]
            );
            console.log(
              `[PROFILE] Bank details changed for provider ${provider.id} - the previous RazorpayX fund account was dropped and has to be verified again.`
            );
          }
        }
      }
    }

    const updated = await ProviderRepository.findById(provider.id);
    const services = await ProviderServiceRepository.getServicesForProvider(provider.id);
    const regState = calculateRegistrationState(updated, services);

    res.json({ 
      ...updated, 
      aadhar_last4: updated?.aadhaar_last4 || null,
      services,
      registration: regState.registration,
      application_status: regState.application_status,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get provider UPI payment profile
// @route   GET /api/providers/me/payment-profile
// @access  Private/Provider
export const getProviderPaymentProfile = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userIdStr = String(req.user?.id || req.user?._id);
    const provider = await ProviderRepository.findByUserId(userIdStr);
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }

    // The collection VPA is its own record. It is never derived from the payout
    // bank account: those are two different destination accounts.
    const latest = await new CollectionVpaRepository(getDb()).findLatest(String(provider.id));
    const status = latest?.status;

    res.json({
      upiEnabled: status === 'verified',
      canGenerateQr: status === 'verified',
      upiId: latest?.vpa || '',
      upiStatus: status === 'verified' ? 'VERIFIED' : status === 'rejected' ? 'REJECTED' : 'PENDING',
      verificationNote: latest?.verification_note || null,
      displayName: provider.bank_details?.account_holder_name || req.user?.name || 'BharatClap Partner',
      verifiedAt: latest?.verified_at || null,
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Update and verify provider UPI ID
// @route   POST /api/providers/me/upi-profile
// @access  Private/Provider
export const updateProviderUpiProfile = async (req: AuthRequest, res: Response): Promise<void> => {
  // A UPI ID is only usable once RazorpayX confirms it belongs to this partner.
  // Delegating to the collection-VPA flow keeps one verification path and one
  // storage location instead of pretending the format check was a verification.
  req.body = { ...(req.body || {}), vpa: String(req.body?.upiId || req.body?.vpa || '').trim() };
  return submitCollectionVpa(req, res);
};

// @desc    Submit provider application for review
// @route   POST /api/providers/me/submit
// @access  Private/Provider
export const submitForReview = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const db = getDb();
    const userIdStr = String(req.user?.id || req.user?._id);
    const provider = await ProviderRepository.findByUserId(userIdStr);
    if (!provider) {
      res.status(404).json({ message: 'Provider profile not found' });
      return;
    }

    const status = provider.onboarding_status || 'DRAFT';
    if (status !== 'DRAFT' && status !== 'ACTION_REQUIRED') {
      res.status(400).json({ message: `Cannot submit: current status is ${status}` });
      return;
    }

    const services = await ProviderServiceRepository.getServicesForProvider(provider.id);
    const regState = calculateRegistrationState(provider, services);

    if (!regState.registration.completed) {
      const missing: string[] = [];
      if (!regState.registration.services_completed) missing.push('services');
      if (!regState.registration.locations_completed) missing.push('service locations');
      if (!regState.registration.identity_completed) missing.push('identity verification');
      if (!regState.registration.bank_completed) missing.push('bank/payment details');
      res.status(400).json({
        message: `Registration incomplete. Missing: ${missing.join(', ')}`,
        registration: regState.registration,
      });
      return;
    }

    await db.query(
      `UPDATE provider.providers
       SET onboarding_status = 'UNDER_REVIEW',
           kyc_status = 'pending',
           onboarding_draft = NULL,
           updated_at = NOW()
       WHERE id = $1`,
      [provider.id]
    );

    sendProviderNotification(
      provider.user_id,
      'Application Submitted',
      'Your provider application has been submitted for review. We will notify you once approved.',
      'system_alert',
      { onboarding_status: 'UNDER_REVIEW' }
    ).catch(err => console.error('[NOTIFICATION] Failed to send submit notification:', err));

    res.json({
      message: 'Application submitted for review successfully',
      onboarding_status: 'UNDER_REVIEW',
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};
