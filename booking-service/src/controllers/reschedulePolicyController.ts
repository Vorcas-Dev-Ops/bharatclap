/**
 * reschedulePolicyController.ts — admin read/update of the versioned reschedule
 * policy. Mirrors refundPolicyController: GET returns the active version, PUT
 * inserts a NEW version (never mutates history). The fee a customer saw on a
 * quote stays attributable to the exact policy_version recorded in the amendment.
 */
import { Response } from 'express';
import {
  ReschedulePolicyRepository,
  type ReschedulePolicy,
} from '../repositories/reschedulePolicyRepository';

const shape = (p: ReschedulePolicy) => ({
  fee_amount: p.fee_amount,
  free_within_minutes: p.free_within_minutes,
  policy_version: p.policy_version,
  effective_at: p.effective_at,
});

// @desc    Active reschedule policy (highest version).
// @route   GET /api/admin/reschedule-policy
export const getReschedulePolicy = async (_req: any, res: Response): Promise<void> => {
  try {
    const policy = await ReschedulePolicyRepository.getActivePolicy();
    res.json(shape(policy));
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: 'Error fetching reschedule policy' });
  }
};

// @desc    Full policy version history (read-only audit).
// @route   GET /api/admin/reschedule-policy/versions
export const listReschedulePolicyVersions = async (_req: any, res: Response): Promise<void> => {
  try {
    const rows = await ReschedulePolicyRepository.listPolicyVersions();
    res.json(rows.map(shape));
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: 'Error listing reschedule policies' });
  }
};

// @desc    Publish a NEW policy version (fee + grace window). Never edits a row.
// @route   PUT /api/admin/reschedule-policy
export const updateReschedulePolicy = async (req: any, res: Response): Promise<void> => {
  try {
    const fee = Number(req.body?.fee_amount);
    const grace = Number(req.body?.free_within_minutes);
    if (!Number.isFinite(fee) || fee < 0) {
      res.status(400).json({ error: 'BAD_REQUEST', message: 'fee_amount must be a non-negative number (rupees)' });
      return;
    }
    if (!Number.isInteger(grace) || grace < 0) {
      res.status(400).json({ error: 'BAD_REQUEST', message: 'free_within_minutes must be a non-negative integer' });
      return;
    }
    const created = await ReschedulePolicyRepository.createPolicyVersion({ fee_amount: fee, free_within_minutes: grace });
    res.status(201).json(shape(created));
  } catch (err: any) {
    res.status(500).json({ error: err.message, message: 'Error updating reschedule policy' });
  }
};
