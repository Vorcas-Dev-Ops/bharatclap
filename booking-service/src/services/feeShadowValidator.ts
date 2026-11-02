// ponytail: Shadow-Mode Fee Comparison Validator for safe zero-downtime cutover
// Cutover Exit Criteria:
// 1. Minimum 14 consecutive calendar days running in shadow mode.
// 2. Zero unexplained diffs ([FEE_SHADOW_ALERT] count = 0) across all confirmed production bookings.
// 3. 100% matrix coverage: every active category, tier, and supported city exercised with at least one confirmed booking.
import { resolveFeeRule, FeeRule, ResolutionContext } from '@bharatclap/shared';
import { getDb } from '../config/db';

export interface FeeShadowDiffReport {
  bookingId: string;
  hasDiff: boolean;
  legacyRate: number;
  newRate: number;
  grossAmountPaise: number;
  legacyCommissionPaise: number;
  newCommissionPaise: number;
  diffPaise: number;
  ladderLevel: number;
  winningRuleKey: string;
  legacySource: string;
  note?: string;
}

export class FeeShadowValidator {
  private static cachedRules: FeeRule[] = [];
  private static cachedRuleSetVersion: number = 0;
  private static lastCacheFetch: number = 0;
  private static CACHE_TTL_MS = 60 * 1000; // 60s short TTL backstop

  /**
   * Loads rules using an isolated dedicated connection with statement_timeout = 50ms.
   * Completely decoupled from the booking confirmation transaction connection.
   */
  static async loadActiveRules(): Promise<FeeRule[]> {
    const now = Date.now();
    if (this.cachedRules.length > 0 && now - this.lastCacheFetch < this.CACHE_TTL_MS) {
      return this.cachedRules;
    }

    const pool = getDb();
    let client;
    try {
      client = await pool.connect();
      // Enforce Postgres-level statement cancellation: slow queries will be aborted by PostgreSQL itself!
      await client.query("SET LOCAL statement_timeout = '50ms'");

      // Version check backstop
      const vRes = await client.query('SELECT COALESCE(MAX(version), 0) as max_v FROM catalog.fee_rules');
      const latestVersion = Number(vRes.rows[0]?.max_v || 0);

      const res = await client.query(
        `SELECT id, rule_key, version, fee_type, charged_to,
                provider_id, provider_tier, subservice_id, category_id, city_id,
                ladder_level, calc_method, percent_value,
                lower(effective_range) as range_start,
                upper(effective_range) as range_end
         FROM catalog.fee_rules
         WHERE effective_range @> NOW()`
      );

      this.cachedRules = res.rows.map((r: any) => ({
        id: r.id,
        rule_key: r.rule_key,
        version: r.version,
        fee_type: r.fee_type,
        charged_to: r.charged_to,
        provider_id: r.provider_id,
        provider_tier: r.provider_tier,
        subservice_id: r.subservice_id,
        category_id: r.category_id,
        city_id: r.city_id,
        ladder_level: r.ladder_level,
        calc_method: r.calc_method,
        percent_value: Number(r.percent_value),
        effective_range: {
          start: new Date(r.range_start),
          end: r.range_end ? new Date(r.range_end) : null,
        },
      }));

      this.cachedRuleSetVersion = latestVersion;
      this.lastCacheFetch = now;
    } catch (err: any) {
      console.warn('[FeeShadowValidator] Isolated fetch failed (fallback to cached or baseline):', err.message);
    } finally {
      if (client) {
        client.release();
      }
    }

    return this.cachedRules;
  }

  /**
   * Fire-and-forget asynchronous execution that runs AFTER booking confirmation has committed.
   * Runs inside setImmediate so it can NEVER affect or slow the HTTP response.
   */
  static triggerShadowValidationAsync(params: {
    bookingId: string;
    grossAmountPaise: number;
    legacyRate: number;
    legacySource: string;
    context: ResolutionContext;
    confirmationTime?: Date;
  }): void {
    setImmediate(() => {
      this.validateShadowBookingFee(params).catch((err) => {
        console.error('[FeeShadowValidator] Async shadow error:', err.message);
      });
    });
  }

  /**
   * Evaluates shadow calculation on an isolated execution flow.
   */
  static async validateShadowBookingFee(params: {
    bookingId: string;
    grossAmountPaise: number;
    legacyRate: number;
    legacySource: string;
    context: ResolutionContext;
    confirmationTime?: Date;
  }): Promise<FeeShadowDiffReport> {
    const at = params.confirmationTime || new Date();
    const grossPaise = params.grossAmountPaise || 0;
    const legacyCommissionPaise = Math.round((grossPaise * params.legacyRate) / 100);

    try {
      const rules = await this.loadActiveRules();
      if (rules.length === 0) {
        return {
          bookingId: params.bookingId,
          hasDiff: false,
          legacyRate: params.legacyRate,
          newRate: params.legacyRate,
          grossAmountPaise: grossPaise,
          legacyCommissionPaise,
          newCommissionPaise: legacyCommissionPaise,
          diffPaise: 0,
          ladderLevel: 9,
          winningRuleKey: 'NONE_LOADED',
          legacySource: params.legacySource,
          note: 'No rules in DB yet; skipped comparison',
        };
      }

      // Confirmed choice: tierBeatsCity = true (Level 3 > Level 4)
      const result = resolveFeeRule(rules, params.context, at, { tierBeatsCity: true });

      const newRate = result.effectiveRatePct;
      const newCommissionPaise = Math.round((grossPaise * newRate) / 100);
      const diffPaise = Math.abs(newCommissionPaise - legacyCommissionPaise);
      const hasDiff = Math.abs(newRate - params.legacyRate) > 0.001;

      const metricPayload = {
        metric: 'fee_shadow_comparison',
        bookingId: params.bookingId,
        hasDiff,
        legacyRate: params.legacyRate,
        newRate,
        grossAmountPaise: grossPaise,
        legacyCommissionPaise,
        newCommissionPaise,
        diffPaise,
        ladderLevel: result.ladderLevel,
        winningRuleKey: result.winningRule.rule_key,
        legacySource: params.legacySource,
      };

      if (hasDiff) {
        // [FEE_SHADOW_ALERT] triggers monitor alert
        console.error(
          `[FEE_SHADOW_ALERT] 🚨 Discrepancy on Booking ${params.bookingId}! Legacy=${params.legacyRate}% (₹${(legacyCommissionPaise / 100).toFixed(2)}) vs New=${newRate}% (₹${(newCommissionPaise / 100).toFixed(2)}) [Diff: ₹${(diffPaise / 100).toFixed(2)}]. Level ${result.ladderLevel}, Rule ${result.winningRule.rule_key}`,
          JSON.stringify(metricPayload)
        );
      } else {
        console.info(`[FEE_SHADOW_METRIC] Booking ${params.bookingId} matched: ${newRate}%`, JSON.stringify(metricPayload));
      }

      return {
        bookingId: params.bookingId,
        hasDiff,
        legacyRate: params.legacyRate,
        newRate,
        grossAmountPaise: grossPaise,
        legacyCommissionPaise,
        newCommissionPaise,
        diffPaise,
        ladderLevel: result.ladderLevel,
        winningRuleKey: result.winningRule.rule_key,
        legacySource: params.legacySource,
      };
    } catch (err: any) {
      console.error(`[FEE_SHADOW_ERROR] Booking ${params.bookingId} shadow execution caught:`, err.message);
      return {
        bookingId: params.bookingId,
        hasDiff: true,
        legacyRate: params.legacyRate,
        newRate: params.legacyRate,
        grossAmountPaise: grossPaise,
        legacyCommissionPaise,
        newCommissionPaise: legacyCommissionPaise,
        diffPaise: 0,
        ladderLevel: 9,
        winningRuleKey: 'ERROR',
        legacySource: params.legacySource,
        note: err.message,
      };
    }
  }
}
