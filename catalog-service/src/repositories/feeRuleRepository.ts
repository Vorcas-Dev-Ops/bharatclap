// ponytail: Fee Rule Repository handling Maker-Checker proposals, GiST queries, and atomic approvals
import { Pool } from 'pg';
import { getDb } from '../config/db';
import { publishCacheEvent } from '../utils/cacheManager';

export interface FeeRuleProposalEntity {
  id: string;
  action: 'CREATE' | 'NEW_VERSION' | 'RETIRE' | 'BULK';
  rule_key?: string | null;
  base_version?: number | null;
  payload: any;
  reason: string;
  impact_preview?: any;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'WITHDRAWN' | 'EXPIRED' | 'STALE';
  proposed_by: string;
  proposed_at: Date;
  expires_at: Date;
  first_approver_id?: string | null;
  first_approved_at?: Date | null;
  decided_by?: string | null;
  decided_at?: Date | null;
  decision_note?: string | null;
}

export interface FeeRuleEntity {
  id: string;
  rule_key: string;
  version: number;
  fee_type: string;
  charged_to: string;
  provider_id?: string | null;
  provider_tier?: string | null;
  subservice_id?: string | null;
  category_id?: string | null;
  city_id?: string | null;
  ladder_level: number;
  calc_method: string;
  percent_value?: number | null;
  flat_amount_paise?: number | null;
  min_amount_paise?: number | null;
  max_amount_paise?: number | null;
  effective_range: {
    start: Date;
    end?: Date | null;
  };
  scope_hash: string;
  proposal_id: string;
  created_by: string;
  approved_by: string;
}

export class FeeRuleRepository {
  private static get pool(): Pool {
    return getDb();
  }

  static async getCities(): Promise<Array<{ id: string; code: string; name: string; state: string; is_active: boolean }>> {
    const res = await this.pool.query('SELECT * FROM catalog.cities WHERE is_active = TRUE ORDER BY name ASC');
    return res.rows;
  }

  /**
   * Fast GiST index query plan reusing the exclusion constraint index
   * Query: SELECT * FROM catalog.fee_rules WHERE scope_hash = ANY($1) AND effective_range @> $2
   */
  static async queryRulesByCandidates(candidateHashes: string[], at: Date = new Date()): Promise<FeeRuleEntity[]> {
    const res = await this.pool.query(
      `SELECT id, rule_key, version, fee_type, charged_to,
              provider_id, provider_tier, subservice_id, category_id, city_id,
              ladder_level, calc_method, percent_value, flat_amount_paise,
              min_amount_paise, max_amount_paise,
              lower(effective_range) as range_start,
              upper(effective_range) as range_end,
              scope_hash, proposal_id, created_by, approved_by
       FROM catalog.fee_rules
       WHERE scope_hash = ANY($1::text[])
         AND effective_range @> $2::timestamptz`,
      [candidateHashes, at]
    );

    return res.rows.map(this.mapRuleRow);
  }

  static async getActiveMatrix(at: Date = new Date()): Promise<FeeRuleEntity[]> {
    const res = await this.pool.query(
      `SELECT r.*,
              lower(r.effective_range) as range_start,
              upper(r.effective_range) as range_end
       FROM catalog.fee_rules r
       WHERE r.effective_range @> $1::timestamptz
       ORDER BY r.ladder_level ASC, r.created_by ASC`,
      [at]
    );
    return res.rows.map(this.mapRuleRow);
  }

  static async getRuleHistory(ruleKey: string): Promise<FeeRuleEntity[]> {
    const res = await this.pool.query(
      `SELECT r.*,
              lower(r.effective_range) as range_start,
              upper(r.effective_range) as range_end
       FROM catalog.fee_rules r
       WHERE r.rule_key = $1::uuid
       ORDER BY r.version DESC`,
      [ruleKey]
    );
    return res.rows.map(this.mapRuleRow);
  }

  static async getProposals(filter: {
    status?: string;
    limit?: number;
    offset?: number;
  }): Promise<{ proposals: FeeRuleProposalEntity[]; total: number }> {
    const limit = filter.limit || 50;
    const offset = filter.offset || 0;
    const params: any[] = [];
    const whereClauses: string[] = [];

    if (filter.status) {
      params.push(filter.status);
      whereClauses.push(`status = $${params.length}`);
    }

    const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const countRes = await this.pool.query(`SELECT COUNT(*) FROM catalog.fee_rule_proposals ${whereSql}`, params);
    const total = parseInt(countRes.rows[0].count, 10);

    params.push(limit, offset);
    const query = `
      SELECT * FROM catalog.fee_rule_proposals
      ${whereSql}
      ORDER BY proposed_at DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}
    `;
    const res = await this.pool.query(query, params);

    return {
      proposals: res.rows.map(this.mapProposalRow),
      total,
    };
  }

  static async getProposalById(id: string): Promise<FeeRuleProposalEntity | null> {
    const res = await this.pool.query('SELECT * FROM catalog.fee_rule_proposals WHERE id = $1::uuid', [id]);
    return res.rows[0] ? this.mapProposalRow(res.rows[0]) : null;
  }

  /**
   * Sums proposer's cumulative pending delta on this rule_key to prevent stealth increments
   */
  static async getProposerPendingDelta(proposerId: string, ruleKey?: string): Promise<number> {
    if (!ruleKey) return 0;
    const res = await this.pool.query(
      `SELECT COALESCE(SUM(ABS(((payload->>'percent_value')::numeric) - (r.percent_value))), 0) as delta
       FROM catalog.fee_rule_proposals p
       LEFT JOIN catalog.fee_rules r ON r.rule_key = p.rule_key AND upper(r.effective_range) IS NULL
       WHERE p.proposed_by = $1::uuid 
         AND p.rule_key = $2::uuid 
         AND p.status = 'PENDING'`,
      [proposerId, ruleKey]
    );
    return Number(res.rows[0]?.delta || 0);
  }

  static async createProposal(data: {
    action: 'CREATE' | 'NEW_VERSION' | 'RETIRE' | 'BULK';
    rule_key?: string | null;
    base_version?: number | null;
    payload: any;
    reason: string;
    impact_preview?: any;
    proposed_by: string;
  }): Promise<FeeRuleProposalEntity> {
    const res = await this.pool.query(
      `INSERT INTO catalog.fee_rule_proposals (
        action, rule_key, base_version, payload, reason, impact_preview, status, proposed_by
      ) VALUES ($1, $2, $3, $4, $5, $6, 'PENDING', $7)
      RETURNING *`,
      [
        data.action,
        data.rule_key || null,
        data.base_version !== undefined ? data.base_version : null,
        JSON.stringify(data.payload),
        data.reason,
        data.impact_preview ? JSON.stringify(data.impact_preview) : null,
        data.proposed_by,
      ]
    );

    // Audit log
    await this.pool.query(
      `INSERT INTO catalog.fee_rule_audit (actor_id, event, proposal_id, rule_key, after)
       VALUES ($1, 'PROPOSED', $2, $3, $4)`,
      [data.proposed_by, res.rows[0].id, data.rule_key || null, JSON.stringify(data.payload)]
    );

    return this.mapProposalRow(res.rows[0]);
  }

  /**
   * Atomic Maker-Checker Approval Execution (with Dual Approver support for BULK)
   */
  static async executeApproval(params: {
    proposalId: string;
    approverId: string;
    note?: string;
  }): Promise<{ proposal: FeeRuleProposalEntity; rule?: FeeRuleEntity; partiallyApproved?: boolean }> {
    const client = await this.pool.connect();
    let publishedEventPayload: any = null;

    try {
      await client.query('BEGIN');

      // 1. Lock proposal row FOR UPDATE
      const propRes = await client.query(
        'SELECT * FROM catalog.fee_rule_proposals WHERE id = $1::uuid FOR UPDATE',
        [params.proposalId]
      );

      if (propRes.rows.length === 0) {
        throw new Error('Proposal not found');
      }

      const proposal = propRes.rows[0];

      if (proposal.status !== 'PENDING') {
        throw new Error(`Proposal cannot be approved in '${proposal.status}' status`);
      }

      // Check maker-checker separation: Proposer cannot approve own proposal
      if (proposal.proposed_by === params.approverId) {
        throw new Error('Maker-Checker Violation: Proposer cannot approve their own proposal');
      }

      // Check expiration
      if (new Date(proposal.expires_at).getTime() <= Date.now()) {
        await client.query("UPDATE catalog.fee_rule_proposals SET status = 'EXPIRED' WHERE id = $1::uuid", [params.proposalId]);
        throw new Error('Proposal has expired and cannot be approved');
      }

      // ── DUAL APPROVER CHECK FOR BULK PROPOSALS ──
      if (proposal.action === 'BULK') {
        if (!proposal.first_approver_id) {
          // First approver signs off
          const p1 = await client.query(
            `UPDATE catalog.fee_rule_proposals
             SET first_approver_id = $1, first_approved_at = NOW(), decision_note = $2
             WHERE id = $3::uuid
             RETURNING *`,
            [params.approverId, params.note || 'First approval recorded; pending second checker', params.proposalId]
          );

          await client.query(
            `INSERT INTO catalog.fee_rule_audit (actor_id, event, proposal_id, after)
             VALUES ($1, 'FIRST_APPROVED', $2, $3)`,
            [params.approverId, proposal.id, JSON.stringify({ note: params.note })]
          );

          await client.query('COMMIT');
          return {
            proposal: this.mapProposalRow(p1.rows[0]),
            partiallyApproved: true,
          };
        }

        // Second approver must be distinct from both proposer and first approver!
        if (proposal.first_approver_id === params.approverId) {
          throw new Error('Dual-Checker Violation: Second approver must be a distinct administrator');
        }
      }

      const payload = typeof proposal.payload === 'string' ? JSON.parse(proposal.payload) : proposal.payload;
      const cutoverTime = payload.effective_from ? new Date(payload.effective_from) : new Date();
      let affectedRule: FeeRuleEntity | undefined;

      // 2. Process based on action
      if (proposal.action === 'CREATE') {
        const ruleKey = proposal.rule_key || (await client.query('SELECT gen_random_uuid() as key')).rows[0].key;
        const ladderLevel = payload.ladder_level || 9;

        const insRes = await client.query(
          `INSERT INTO catalog.fee_rules (
            rule_key, version, fee_type, charged_to, provider_id, provider_tier,
            subservice_id, category_id, city_id, ladder_level, calc_method, percent_value,
            flat_amount_paise, min_amount_paise, max_amount_paise, effective_range,
            proposal_id, created_by, approved_by
          ) VALUES (
            $1, 1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
            tstzrange($15, NULL, '[)'), $16, $17, $18
          ) RETURNING *, lower(effective_range) as range_start, upper(effective_range) as range_end`,
          [
            ruleKey,
            payload.fee_type || 'COMMISSION',
            payload.charged_to || 'PROVIDER',
            payload.provider_id || null,
            payload.provider_tier || null,
            payload.subservice_id || null,
            payload.category_id || null,
            payload.city_id || null,
            ladderLevel,
            payload.calc_method || 'PERCENT',
            payload.percent_value !== undefined ? payload.percent_value : null,
            payload.flat_amount_paise || null,
            payload.min_amount_paise || null,
            payload.max_amount_paise || null,
            cutoverTime,
            proposal.id,
            proposal.proposed_by,
            params.approverId,
          ]
        );
        affectedRule = this.mapRuleRow(insRes.rows[0]);
      } else if (proposal.action === 'NEW_VERSION') {
        if (!proposal.rule_key) {
          throw new Error('NEW_VERSION proposal must include rule_key');
        }

        // Stale check: Lock current latest version FOR UPDATE
        const currRes = await client.query(
          `SELECT * FROM catalog.fee_rules 
           WHERE rule_key = $1::uuid AND upper(effective_range) IS NULL
           FOR UPDATE`,
          [proposal.rule_key]
        );

        if (currRes.rows.length === 0) {
          throw new Error('Active rule to version not found');
        }

        const currentRule = currRes.rows[0];
        if (proposal.base_version !== undefined && proposal.base_version !== currentRule.version) {
          await client.query("UPDATE catalog.fee_rule_proposals SET status = 'STALE' WHERE id = $1::uuid", [params.proposalId]);
          throw new Error(`Proposal is STALE: base version ${proposal.base_version} differs from active version ${currentRule.version}`);
        }

        const newVersion = currentRule.version + 1;

        // Close current version upper bound at cutoverTime
        await client.query(
          `UPDATE catalog.fee_rules
           SET effective_range = tstzrange(lower(effective_range), $1, '[)')
           WHERE id = $2::uuid`,
          [cutoverTime, currentRule.id]
        );

        // Insert new version starting at cutoverTime
        const insRes = await client.query(
          `INSERT INTO catalog.fee_rules (
            rule_key, version, fee_type, charged_to, provider_id, provider_tier,
            subservice_id, category_id, city_id, ladder_level, calc_method, percent_value,
            flat_amount_paise, min_amount_paise, max_amount_paise, effective_range,
            proposal_id, created_by, approved_by
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
            tstzrange($16, NULL, '[)'), $17, $18, $19
          ) RETURNING *, lower(effective_range) as range_start, upper(effective_range) as range_end`,
          [
            proposal.rule_key,
            newVersion,
            payload.fee_type || currentRule.fee_type,
            payload.charged_to || currentRule.charged_to,
            payload.provider_id !== undefined ? payload.provider_id : currentRule.provider_id,
            payload.provider_tier !== undefined ? payload.provider_tier : currentRule.provider_tier,
            payload.subservice_id !== undefined ? payload.subservice_id : currentRule.subservice_id,
            payload.category_id !== undefined ? payload.category_id : currentRule.category_id,
            payload.city_id !== undefined ? payload.city_id : currentRule.city_id,
            payload.ladder_level || currentRule.ladder_level,
            payload.calc_method || currentRule.calc_method,
            payload.percent_value !== undefined ? payload.percent_value : currentRule.percent_value,
            payload.flat_amount_paise !== undefined ? payload.flat_amount_paise : currentRule.flat_amount_paise,
            payload.min_amount_paise !== undefined ? payload.min_amount_paise : currentRule.min_amount_paise,
            payload.max_amount_paise !== undefined ? payload.max_amount_paise : currentRule.max_amount_paise,
            cutoverTime,
            proposal.id,
            proposal.proposed_by,
            params.approverId,
          ]
        );
        affectedRule = this.mapRuleRow(insRes.rows[0]);

        // Auto-mark any sibling pending proposals on this rule_key as STALE
        await client.query(
          `UPDATE catalog.fee_rule_proposals
           SET status = 'STALE'
           WHERE rule_key = $1::uuid AND id <> $2::uuid AND status = 'PENDING'`,
          [proposal.rule_key, proposal.id]
        );
      } else if (proposal.action === 'BULK') {
        // Execute bulk rate change across all categories
        const catRes = await client.query('SELECT id, name FROM catalog.categories WHERE deleted_at IS NULL');
        for (const cat of catRes.rows) {
          const catRule = await client.query(
            'SELECT * FROM catalog.fee_rules WHERE category_id = $1::uuid AND upper(effective_range) IS NULL FOR UPDATE',
            [cat.id]
          );

          if (catRule.rows.length > 0) {
            const cr = catRule.rows[0];
            await client.query(
              'UPDATE catalog.fee_rules SET effective_range = tstzrange(lower(effective_range), $1, [)) WHERE id = $2::uuid',
              [cutoverTime, cr.id]
            );
            await client.query(
              `INSERT INTO catalog.fee_rules (
                rule_key, version, fee_type, charged_to, category_id, ladder_level, calc_method,
                percent_value, effective_range, proposal_id, created_by, approved_by
              ) VALUES ($1, $2, 'COMMISSION', 'PROVIDER', $3, 7, 'PERCENT', $4, tstzrange($5, NULL, '[)'), $6, $7, $8)`,
              [cr.rule_key, cr.version + 1, cat.id, payload.rate, cutoverTime, proposal.id, proposal.proposed_by, params.approverId]
            );
          }
        }
      }

      // 3. Mark proposal APPROVED
      const updatedPropRes = await client.query(
        `UPDATE catalog.fee_rule_proposals
         SET status = 'APPROVED', decided_by = $1, decided_at = NOW(), decision_note = $2
         WHERE id = $3::uuid
         RETURNING *`,
        [params.approverId, params.note || 'Approved via Governance Panel', params.proposalId]
      );

      // 4. Audit ledger entry
      await client.query(
        `INSERT INTO catalog.fee_rule_audit (actor_id, event, proposal_id, rule_key, after)
         VALUES ($1, 'APPROVED', $2, $3, $4)`,
        [params.approverId, proposal.id, proposal.rule_key || null, JSON.stringify(payload)]
      );

      // Commit transaction
      await client.query('COMMIT');

      publishedEventPayload = {
        proposal_id: proposal.id,
        rule_key: proposal.rule_key,
        action: proposal.action,
        version: affectedRule?.version,
      };

      // 5. Invalidation strictly AFTER successful COMMIT
      await publishCacheEvent('fee.rule.updated', 'catalog.fee_rules', publishedEventPayload);

      return {
        proposal: this.mapProposalRow(updatedPropRes.rows[0]),
        rule: affectedRule,
      };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  static async rejectProposal(params: {
    proposalId: string;
    decidedBy: string;
    reason: string;
  }): Promise<FeeRuleProposalEntity> {
    const res = await this.pool.query(
      `UPDATE catalog.fee_rule_proposals
       SET status = 'REJECTED', decided_by = $1, decided_at = NOW(), decision_note = $2
       WHERE id = $3::uuid AND status = 'PENDING'
       RETURNING *`,
      [params.decidedBy, params.reason, params.proposalId]
    );

    if (res.rows.length === 0) {
      throw new Error('Proposal not found or not in PENDING status');
    }

    await this.pool.query(
      `INSERT INTO catalog.fee_rule_audit (actor_id, event, proposal_id, after)
       VALUES ($1, 'REJECTED', $2, $3)`,
      [params.decidedBy, params.proposalId, JSON.stringify({ reason: params.reason })]
    );

    return this.mapProposalRow(res.rows[0]);
  }

  static async withdrawProposal(params: {
    proposalId: string;
    withdrawnBy: string;
  }): Promise<FeeRuleProposalEntity> {
    const res = await this.pool.query(
      `UPDATE catalog.fee_rule_proposals
       SET status = 'WITHDRAWN', decided_at = NOW(), decision_note = 'Withdrawn by proposer'
       WHERE id = $1::uuid AND proposed_by = $2::uuid AND status = 'PENDING'
       RETURNING *`,
      [params.proposalId, params.withdrawnBy]
    );

    if (res.rows.length === 0) {
      throw new Error('Proposal not found or can only be withdrawn by the original proposer while PENDING');
    }

    await this.pool.query(
      `INSERT INTO catalog.fee_rule_audit (actor_id, event, proposal_id)
       VALUES ($1, 'WITHDRAWN', $2)`,
      [params.withdrawnBy, params.proposalId]
    );

    return this.mapProposalRow(res.rows[0]);
  }

  static async getAuditLogs(filter: { limit?: number; offset?: number }): Promise<any[]> {
    const limit = filter.limit || 100;
    const offset = filter.offset || 0;
    const res = await this.pool.query(
      `SELECT a.*, u.name as actor_name
       FROM catalog.fee_rule_audit a
       LEFT JOIN auth.users u ON u.id = a.actor_id
       ORDER BY a.at DESC
       LIMIT $1 OFFSET $2`,
      [limit, offset]
    );
    return res.rows;
  }

  /**
   * Background maintenance job: expires overdue proposals and marks stale versions
   */
  static async runMaintenanceJobs(): Promise<{ expiredCount: number; staleCount: number }> {
    // 1. Expire proposals past expires_at
    const expRes = await this.pool.query(
      `UPDATE catalog.fee_rule_proposals
       SET status = 'EXPIRED'
       WHERE status = 'PENDING' AND expires_at < NOW()`
    );

    // 2. Mark stale proposals where current active rule version > proposal.base_version
    const staleRes = await this.pool.query(
      `UPDATE catalog.fee_rule_proposals p
       SET status = 'STALE'
       FROM catalog.fee_rules r
       WHERE p.rule_key = r.rule_key
         AND upper(r.effective_range) IS NULL
         AND p.status = 'PENDING'
         AND p.base_version IS NOT NULL
         AND p.base_version < r.version`
    );

    return {
      expiredCount: expRes.rowCount || 0,
      staleCount: staleRes.rowCount || 0,
    };
  }

  private static mapProposalRow(row: any): FeeRuleProposalEntity {
    return {
      id: row.id,
      action: row.action,
      rule_key: row.rule_key,
      base_version: row.base_version !== null ? Number(row.base_version) : null,
      payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload,
      reason: row.reason,
      impact_preview: row.impact_preview ? (typeof row.impact_preview === 'string' ? JSON.parse(row.impact_preview) : row.impact_preview) : null,
      status: row.status,
      proposed_by: row.proposed_by,
      proposed_at: new Date(row.proposed_at),
      expires_at: new Date(row.expires_at),
      first_approver_id: row.first_approver_id,
      first_approved_at: row.first_approved_at ? new Date(row.first_approved_at) : null,
      decided_by: row.decided_by,
      decided_at: row.decided_at ? new Date(row.decided_at) : null,
      decision_note: row.decision_note,
    };
  }

  private static mapRuleRow(row: any): FeeRuleEntity {
    return {
      id: row.id,
      rule_key: row.rule_key,
      version: Number(row.version),
      fee_type: row.fee_type,
      charged_to: row.charged_to,
      provider_id: row.provider_id,
      provider_tier: row.provider_tier,
      subservice_id: row.subservice_id,
      category_id: row.category_id,
      city_id: row.city_id,
      ladder_level: Number(row.ladder_level),
      calc_method: row.calc_method,
      percent_value: row.percent_value !== null ? Number(row.percent_value) : null,
      flat_amount_paise: row.flat_amount_paise !== null ? Number(row.flat_amount_paise) : null,
      min_amount_paise: row.min_amount_paise !== null ? Number(row.min_amount_paise) : null,
      max_amount_paise: row.max_amount_paise !== null ? Number(row.max_amount_paise) : null,
      effective_range: {
        start: new Date(row.range_start),
        end: row.range_end ? new Date(row.range_end) : null,
      },
      scope_hash: row.scope_hash,
      proposal_id: row.proposal_id,
      created_by: row.created_by,
      approved_by: row.approved_by,
    };
  }
}
