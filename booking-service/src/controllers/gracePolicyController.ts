/**
 * gracePolicyController.ts — admin read/update of the versioned grace policy.
 *
 * Mirrors reschedulePolicyController: GET returns the active version, PUT inserts
 * a NEW version (never mutates history). The fee a customer saw on a quote stays
 * attributable to the exact policy_version recorded in the amendment/cancellation.
 *
 * The write path is gated (in gracePolicyRoutes) by the canonical
 * checkPermission('settings','edit') and records an audit entry via
 * logSystemInfo; reads (the fee copy) stay public so the customer app can render
 * the countdown notice.
 */
import { Response } from 'express';
import { logSystemInfo } from '@bharatclap/shared';
import {
  GracePolicyRepository,
  GracePolicyUnavailableError,
  type GracePolicy,
} from '../repositories/gracePolicyRepository';
import { AuthRequest } from '../middleware/authMiddleware';

const shape = (p: GracePolicy) => ({
  free_cancel_minutes: p.free_cancel_minutes,
  cancel_fee: p.cancel_fee,
  free_modify_minutes: p.free_modify_minutes,
  modify_fee: p.modify_fee,
  policy_version: p.policy_version,
  effective_at: p.effective_at,
});

// @desc    Active grace policy (latest effective version). Public — the customer
//          app needs the fee copy for the countdown notice.
// @route   GET /api/admin/grace-policy
export const getGracePolicy = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    const policy = await GracePolicyRepository.getActivePolicy();
    res.json(shape(policy));
  } catch (err: any) {
    if (err instanceof GracePolicyUnavailableError) {
      res.status(503).json({ error: 'GRACE_POLICY_UNAVAILABLE', message: 'No effective grace policy is configured' });
      return;
    }
    res.status(500).json({ error: err.message, message: 'Error fetching grace policy' });
  }
};

// @desc    Full policy version history (read-only audit). Admin-gated at the route.
// @route   GET /api/admin/grace-policy/versions
export const listGracePolicyVersions = async (_req: AuthRequest, res: Response): Promise<void> => {
  try {
    const rows = await GracePolicyRepository.listPolicyVersions();
    res.json(rows.map(shape));
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: 'Error listing grace policies' });
  }
};

// @desc    Publish a NEW policy version (cancel/modify windows + fees). Never edits a row.
// @route   PUT /api/admin/grace-policy   (checkPermission('settings','edit') + audit)
export const updateGracePolicy = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const freeCancel = Number(req.body?.free_cancel_minutes);
    const cancelFee = Number(req.body?.cancel_fee);
    const freeModify = Number(req.body?.free_modify_minutes);
    const modifyFee = Number(req.body?.modify_fee);

    if (!Number.isInteger(freeCancel) || freeCancel < 0) {
      res.status(400).json({ error: 'BAD_REQUEST', message: 'free_cancel_minutes must be a non-negative integer' }); return;
    }
    if (!Number.isFinite(cancelFee) || cancelFee < 0) {
      res.status(400).json({ error: 'BAD_REQUEST', message: 'cancel_fee must be a non-negative number (rupees)' }); return;
    }
    if (!Number.isInteger(freeModify) || freeModify < 0) {
      res.status(400).json({ error: 'BAD_REQUEST', message: 'free_modify_minutes must be a non-negative integer' }); return;
    }
    if (!Number.isFinite(modifyFee) || modifyFee < 0) {
      res.status(400).json({ error: 'BAD_REQUEST', message: 'modify_fee must be a non-negative number (rupees)' }); return;
    }

    const created = await GracePolicyRepository.createPolicyVersion({
      free_cancel_minutes: freeCancel,
      cancel_fee: cancelFee,
      free_modify_minutes: freeModify,
      modify_fee: modifyFee,
    });

    // Audit: who bumped the policy and to what (canonical permission already
    // enforced at the route). Fire-and-forget.
    logSystemInfo('grace_policy_version_created', {
      correlation_id: (req as any).correlationId,
      meta: {
        policy_version: created.policy_version,
        free_cancel_minutes: created.free_cancel_minutes,
        cancel_fee: created.cancel_fee,
        free_modify_minutes: created.free_modify_minutes,
        modify_fee: created.modify_fee,
        actor_admin_id: req.user?._id ?? null,
        actor_admin_role: req.user?.admin_role ?? null,
      },
    });

    res.status(201).json(shape(created));
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: 'Error updating grace policy' });
  }
};
