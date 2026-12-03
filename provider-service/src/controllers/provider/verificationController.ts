import { Response } from 'express';
import { AuthRequest } from '../../middleware/authMiddleware';
import { ProviderRepository } from '../../repositories/providerRepository';
import { getDb } from '../../config/db';
import { getUsersBatch, sendProviderNotification } from '../../utils/internalApi';
import { sendEmail } from '../../utils/email';
import { evaluateReferralStatusPipeline } from '../../services/providerReferralService';

// @desc    Process verification action (Approve/Reject/Request Docs)
// @route   POST /api/providers/:id/verification-action
// @access  Private/Admin
export const processVerificationAction = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const providerId = req.params.id as string;
    const { action_type, reasons, custom_message, requested_docs } = req.body;
    const adminId = req.user?._id;

    if (!adminId) {
      res.status(401).json({ message: 'Unauthorized' });
      return;
    }

    const provider = await ProviderRepository.findById(providerId);
    if (!provider || !provider.user_id) {
      res.status(404).json({ message: 'Provider not found' });
      return;
    }

    // Guard: do not approve KYC for a suspended/blocked/deleted partner. Doing so
    // creates a contradictory kyc_status='verified' + status='suspended' state.
    // Admin must lift the suspension/block first.
    if (action_type === 'approved') {
      if (provider.deleted_at) {
        res.status(400).json({ message: 'Cannot approve a deleted provider account.' });
        return;
      }
      if (provider.status === 'suspended' || provider.status === 'blocked') {
        res.status(400).json({ message: `Provider must be un-${provider.status === 'suspended' ? 'suspended' : 'unblocked'} before approval.` });
        return;
      }
      // Guard: an application that was never submitted cannot be approved.
      // onboarding_status='DRAFT' means the partner registered but never sent
      // their application for review, so there is nothing to approve — the
      // partner must submit first. Without this guard a bulk approve silently
      // verified partners who had not applied.
      if (provider.onboarding_status === 'DRAFT') {
        res.status(400).json({
          code: 'APPLICATION_NOT_SUBMITTED',
          message: 'This partner has not submitted their application yet. Approval is only possible for a submitted application.'
        });
        return;
      }
    }

    const users = await getUsersBatch([provider.user_id.toString()]);
    const providerUser = users.length ? users[0] : null;

    if (!providerUser) {
      res.status(404).json({ message: 'Provider User not found' });
      return;
    }

    const pool = getDb();

    // 1. Log the action
    await pool.query(
      `INSERT INTO provider.verification_actions (
         provider_id, action_type, status, details, performed_by
       ) VALUES (
         $1, $2, $3, $4,
         (SELECT id FROM auth.users WHERE id = public.try_uuid($5) OR legacy_mongo_id = $5 LIMIT 1)
       )`,
      [
        provider.id,
        action_type,
        action_type === 'approved' ? 'approved' : 'pending',
        JSON.stringify({ reasons: reasons || [], custom_message, requested_docs: requested_docs || [] }),
        adminId
      ]
    );

    // 2. Update Provider Status + Onboarding Status
    let newKycStatus = provider.kyc_status;
    let isVerified = provider.is_verified;
    let newOnboardingStatus = provider.onboarding_status;

    if (action_type === 'rejected') {
      newKycStatus = 'rejected';
      isVerified = false;
      newOnboardingStatus = 'ACTION_REQUIRED';
    } else if (action_type === 'requested_docs') {
      newKycStatus = 'pending';
      newOnboardingStatus = 'ACTION_REQUIRED';
    } else if (action_type === 'approved') {
      newKycStatus = 'verified';
      isVerified = true;
      newOnboardingStatus = 'APPROVED';
    }

    await pool.query(
      `UPDATE provider.providers
       SET kyc_status = $1, is_verified = $2, onboarding_status = $3,
           kyc_rejection_reason = $4, updated_at = NOW()
       WHERE id = $5`,
      [
        newKycStatus,
        isVerified,
        newOnboardingStatus,
        action_type === 'rejected'
          ? (custom_message || reasons?.join(', ') || 'Documents did not meet requirements')
          : (action_type === 'approved' ? null : provider.kyc_rejection_reason),
        provider.id
      ]
    );

    // Trigger Verification Approved/Rejected notifications
    if (provider.user_id) {
      const bUserId = provider.user_id.toString();
      if (action_type === 'approved') {
        sendProviderNotification(
          bUserId,
          '🎉 Welcome to BharatClap! Account Approved',
          'Congratulations! Your provider application has been approved. Next step: Complete your one-time Provider Kit payment to continue with account activation.',
          'system_alert',
          { kyc_status: 'verified', onboarding_status: 'APPROVED', requires_kit_payment: true }
        ).catch(err => console.error('[NOTIFICATION] Failed to send verification approved notification:', err));

        await pool.query(
          `UPDATE provider.providers SET welcome_notification_sent = TRUE WHERE id = $1`,
          [provider.id]
        ).catch(() => {});
      } else if (action_type === 'rejected') {
        sendProviderNotification(
          bUserId,
          'Profile Verification Rejected',
          `Unfortunately, your profile verification was rejected. Reason: ${custom_message || reasons?.join(', ') || 'Not provided'}.`,
          'system_alert',
          { kyc_status: 'rejected' }
        ).catch(err => console.error('[NOTIFICATION] Failed to send verification rejected notification:', err));
      }
    }

    // 3. Send Email
    let emailSubject = '';
    let emailMessage = '';

    if (action_type === 'rejected') {
      emailSubject = 'Verification Request Rejected';
      emailMessage = `Hi ${providerUser.name},\n\nWe reviewed your partner verification request.\n\nUnfortunately, your verification could not be approved for the following reasons:\n`;
      if (reasons && reasons.length > 0) {
        reasons.forEach((r: string) => { emailMessage += `• ${r}\n`; });
      }
      if (custom_message) {
        emailMessage += `\nAdditional comments from admin:\n"${custom_message}"\n`;
      }
      emailMessage += `\nPlease update your documents and resubmit verification.\n\nRegards,\nBharatClap Verification Team`;
    } else if (action_type === 'requested_docs') {
      emailSubject = 'Additional Documents Required';
      emailMessage = `Hi ${providerUser.name},\n\nTo continue your partner verification process, please upload the following documents:\n`;
      if (requested_docs && requested_docs.length > 0) {
        requested_docs.forEach((doc: string) => { emailMessage += `• ${doc}\n`; });
      }
      if (custom_message) {
        emailMessage += `\nAdditional request from admin:\n"${custom_message}"\n`;
      }
      emailMessage += `\nYou can upload these documents from your profile verification page.\n\nRegards,\nBharatClap Verification Team`;
    } else if (action_type === 'approved') {
      emailSubject = 'Provider Verification Approved';
      emailMessage = `Dear ${providerUser.name},\n\nCongratulations!\n\nYour account has been successfully verified and approved.\n\nYou can now access all provider functionalities and start accepting service requests.\n\nRegards,\nBharatClap Team`;
      
      // Update referral status in pipeline on KYC approval
      await evaluateReferralStatusPipeline(provider.id);
    }

    if (emailSubject && emailMessage) {
      await sendEmail({
        email: providerUser.email,
        subject: emailSubject,
        message: emailMessage
      });
    }

    res.json({ message: 'Action processed successfully', status: newKycStatus });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};

// @desc    Get verification action history (approval timeline) for a provider
// @route   GET /api/providers/:id/verification-actions
// @access  Private/Admin
export const getVerificationActions = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const providerId = req.params.id as string;
    const provider = await ProviderRepository.findById(providerId);
    if (!provider) {
      res.status(404).json({ message: 'Provider not found' });
      return;
    }

    const pool = getDb();
    const result = await pool.query(
      `SELECT va.id, va.action_type, va.status, va.details, va.created_at,
              u.name AS performed_by_name, u.email AS performed_by_email
       FROM provider.verification_actions va
       LEFT JOIN auth.users u ON u.id = va.performed_by
       WHERE va.provider_id = $1
       ORDER BY va.created_at DESC
       LIMIT 50`,
      [provider.id]
    );

    res.json({
      data: result.rows.map((r: any) => ({
        id: r.id,
        action_type: r.action_type,
        status: r.status,
        details: r.details,
        created_at: r.created_at,
        performed_by: r.performed_by_name
          ? { name: r.performed_by_name, email: r.performed_by_email }
          : null,
      })),
    });
  } catch (error: any) {
    res.status(500).json({ message: error.message });
  }
};
