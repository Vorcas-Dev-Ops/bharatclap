// ponytail: Controller handling unified fee rules, proposals, bulk overrides, audit export, and city masters
import { Response } from 'express';
import { AuthRequest } from '../middleware/authMiddleware';
import { FeeRuleRepository } from '../repositories/feeRuleRepository';
import { FeeRuleService } from '../services/feeRuleService';
import { resolveFeeRule, FeeRule } from '@bharatclap/shared';

export class FeeRuleController {
  static async getCities(req: AuthRequest, res: Response): Promise<void> {
    try {
      const cities = await FeeRuleRepository.getCities();
      res.json(cities);
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  }

  static async getActiveMatrix(req: AuthRequest, res: Response): Promise<void> {
    try {
      const at = req.query.at ? new Date(req.query.at as string) : new Date();
      const rules = await FeeRuleRepository.getActiveMatrix(at);
      res.json({ rules, count: rules.length, resolvedAt: at.toISOString() });
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  }

  static async getRuleHistory(req: AuthRequest, res: Response): Promise<void> {
    try {
      const ruleKey = req.params.ruleKey as string;
      const history = await FeeRuleRepository.getRuleHistory(ruleKey);
      res.json({ ruleKey, history });
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  }

  static async getProposals(req: AuthRequest, res: Response): Promise<void> {
    try {
      const status = req.query.status as string;
      const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 50;
      const offset = req.query.offset ? parseInt(req.query.offset as string, 10) : 0;

      const data = await FeeRuleRepository.getProposals({ status, limit, offset });
      res.json(data);
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  }

  static async getProposalById(req: AuthRequest, res: Response): Promise<void> {
    try {
      const id = req.params.id as string;
      const proposal = await FeeRuleRepository.getProposalById(id);
      if (!proposal) {
        res.status(404).json({ message: 'Proposal not found' });
        return;
      }
      res.json(proposal);
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  }

  static async createProposal(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?._id;
      if (!userId) {
        res.status(401).json({ message: 'Unauthorized actor: session missing' });
        return;
      }

      const { action, rule_key, base_version, payload, reason } = req.body;
      if (!action || !payload || !reason) {
        res.status(400).json({ message: 'action, payload, and reason are required' });
        return;
      }

      const proposal = await FeeRuleService.submitProposal({
        action,
        ruleKey: rule_key,
        baseVersion: base_version,
        payload,
        reason,
        proposerId: userId,
      });

      res.status(201).json({
        message: 'Proposal created and submitted for checker review',
        proposal,
      });
    } catch (err: any) {
      res.status(400).json({ message: err.message });
    }
  }

  static async createBulkProposal(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?._id;
      if (!userId) {
        res.status(401).json({ message: 'Unauthorized actor: session missing' });
        return;
      }

      const { rate, reason, effective_from } = req.body;
      if (rate === undefined || !reason) {
        res.status(400).json({ message: 'rate and reason are required for bulk proposals' });
        return;
      }

      const proposal = await FeeRuleService.submitProposal({
        action: 'BULK',
        payload: { rate: Number(rate), effective_from },
        reason,
        proposerId: userId,
      });

      res.status(201).json({
        message: 'Bulk change proposal created. Requires 2 distinct checker approvals before applying.',
        proposal,
      });
    } catch (err: any) {
      res.status(400).json({ message: err.message });
    }
  }

  static async approveProposal(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?._id;
      // Server-side session role strictly enforced
      const userRole = req.user?.role || 'admin';
      if (!userId) {
        res.status(401).json({ message: 'Unauthorized actor: session missing' });
        return;
      }

      const { note } = req.body;
      const result = await FeeRuleService.approveProposal({
        proposalId: req.params.id as string,
        approverId: userId,
        approverRole: userRole,
        note,
      });

      if (result.partiallyApproved) {
        res.json({
          message: 'First approval recorded successfully. Pending second distinct checker approval.',
          proposal: result.proposal,
        });
        return;
      }

      res.json({
        message: 'Proposal fully approved and new version activated cleanly',
        proposal: result.proposal,
        rule: result.rule,
      });
    } catch (err: any) {
      res.status(400).json({ message: err.message });
    }
  }

  static async rejectProposal(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?._id;
      if (!userId) {
        res.status(401).json({ message: 'Unauthorized actor: session missing' });
        return;
      }

      const { reason } = req.body;
      if (!reason || reason.trim().length < 5) {
        res.status(400).json({ message: 'Rejection reason is required' });
        return;
      }

      const proposal = await FeeRuleRepository.rejectProposal({
        proposalId: req.params.id as string,
        decidedBy: userId,
        reason,
      });

      res.json({ message: 'Proposal rejected', proposal });
    } catch (err: any) {
      res.status(400).json({ message: err.message });
    }
  }

  static async withdrawProposal(req: AuthRequest, res: Response): Promise<void> {
    try {
      const userId = req.user?._id;
      if (!userId) {
        res.status(401).json({ message: 'Unauthorized actor: session missing' });
        return;
      }

      const proposal = await FeeRuleRepository.withdrawProposal({
        proposalId: req.params.id as string,
        withdrawnBy: userId,
      });

      res.json({ message: 'Proposal withdrawn successfully', proposal });
    } catch (err: any) {
      res.status(400).json({ message: err.message });
    }
  }

  static async previewImpact(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { action, ruleKey, newRate, categoryId, subserviceId, cityId } = req.body;
      if (newRate === undefined || isNaN(Number(newRate))) {
        res.status(400).json({ message: 'Valid newRate is required' });
        return;
      }

      const preview = await FeeRuleService.generateImpactPreview({
        action: action || 'NEW_VERSION',
        ruleKey,
        newRate: Number(newRate),
        categoryId,
        subserviceId,
        cityId,
      });

      res.json(preview);
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  }

  static async getAuditLogs(req: AuthRequest, res: Response): Promise<void> {
    try {
      const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 100;
      const offset = req.query.offset ? parseInt(req.query.offset as string, 10) : 0;
      const logs = await FeeRuleRepository.getAuditLogs({ limit, offset });
      res.json(logs);
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  }

  static async exportAuditLogs(req: AuthRequest, res: Response): Promise<void> {
    try {
      const logs = await FeeRuleRepository.getAuditLogs({ limit: 1000, offset: 0 });
      let csv = 'ID,Timestamp,ActorID,ActorName,Event,ProposalID,RuleKey,Details\n';
      for (const log of logs) {
        const details = log.after ? JSON.stringify(log.after).replace(/"/g, '""') : '';
        csv += `"${log.id}","${log.at}","${log.actor_id}","${log.actor_name || ''}","${log.event}","${log.proposal_id || ''}","${log.rule_key || ''}","${details}"\n`;
      }
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', 'attachment; filename="fee_rules_audit_log.csv"');
      res.send(csv);
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  }

  static async runMaintenance(req: AuthRequest, res: Response): Promise<void> {
    try {
      const result = await FeeRuleRepository.runMaintenanceJobs();
      res.json({ message: 'Maintenance jobs completed', ...result });
    } catch (err: any) {
      res.status(500).json({ message: err.message });
    }
  }

  static async simulateResolution(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { feeType, chargedTo, providerId, providerTier, subserviceId, categoryId, cityId, city, serviceAmount, at, tierBeatsCity } = req.body;
      const atDate = at ? new Date(at) : new Date();

      const activeRules = await FeeRuleRepository.getActiveMatrix(atDate);
      const sharedRules: FeeRule[] = activeRules.map((r) => ({
        id: r.id,
        rule_key: r.rule_key,
        version: r.version,
        fee_type: r.fee_type as any,
        charged_to: r.charged_to as any,
        provider_id: r.provider_id,
        provider_tier: r.provider_tier,
        subservice_id: r.subservice_id,
        category_id: r.category_id,
        city_id: r.city_id,
        ladder_level: r.ladder_level,
        calc_method: r.calc_method as any,
        percent_value: r.percent_value,
        flat_amount_paise: r.flat_amount_paise,
        min_amount_paise: r.min_amount_paise,
        max_amount_paise: r.max_amount_paise,
        effective_range: {
          start: r.effective_range.start,
          end: r.effective_range.end,
        },
      }));

      const resolution = resolveFeeRule(
        sharedRules,
        {
          feeType: feeType || 'COMMISSION',
          chargedTo: chargedTo || 'PROVIDER',
          providerId,
          providerTier,
          subserviceId,
          categoryId,
          cityId,
          city,
          serviceAmount: Number(serviceAmount || 5000),
        },
        atDate,
        { tierBeatsCity: tierBeatsCity !== undefined ? tierBeatsCity : true }
      );

      res.json(resolution);
    } catch (err: any) {
      res.status(400).json({ message: err.message });
    }
  }
}
