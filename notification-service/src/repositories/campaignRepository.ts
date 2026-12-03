import { Pool } from 'pg';
import { getDb } from '../config/db';

export interface CampaignEntity {
  id: string;
  _id: string;
  title: string;
  message: string;
  app: 'customer' | 'provider' | 'both';
  audience_type: 'all' | 'specific' | 'filter';
  audience_filter: any;
  type: string;
  action_type: string;
  action_value?: string;
  image_url?: string;
  sound_enabled?: boolean;
  sound?: 'default' | 'job_alert' | 'booking' | 'silent' | string;
  status: 'draft' | 'scheduled' | 'sending' | 'sent' | 'cancelled' | 'failed';
  scheduled_at?: Date | null;
  sent_at?: Date | null;
  recipients_count: number;
  delivered_count: number;
  opened_count: number;
  created_by?: string;
  created_by_id?: string;
  idempotency_key?: string;
  expires_at?: Date | null;
  delivery_summary?: any;
  failure_reason?: string;
  created_at: Date;
  updated_at: Date;
}

export interface TemplateEntity {
  id: string;
  _id: string;
  name: string;
  app: 'customer' | 'provider' | 'both';
  type: string;
  title: string;
  message: string;
  image_url?: string;
  action_type: string;
  action_value?: string;
  created_at: Date;
  updated_at: Date;
}

const mapCampaignRow = (r: any): CampaignEntity => ({
  id: String(r.id),
  _id: String(r.id),
  title: r.title,
  message: r.message,
  app: r.app,
  audience_type: r.audience_type,
  audience_filter: r.audience_filter || {},
  type: r.type,
  action_type: r.action_type || 'open_home',
  action_value: r.action_value || '',
  image_url: r.image_url || undefined,
  sound_enabled: r.sound_enabled !== false,
  sound: r.sound || 'default',
  status: r.status,
  scheduled_at: r.scheduled_at ? new Date(r.scheduled_at) : null,
  sent_at: r.sent_at ? new Date(r.sent_at) : null,
  recipients_count: Number(r.recipients_count) || 0,
  delivered_count: Number(r.delivered_count) || 0,
  opened_count: Number(r.opened_count) || 0,
  created_by: r.created_by || 'Admin',
  created_by_id: r.created_by_id ? String(r.created_by_id) : undefined,
  idempotency_key: r.idempotency_key || undefined,
  expires_at: r.expires_at ? new Date(r.expires_at) : null,
  delivery_summary: r.delivery_summary || {},
  failure_reason: r.failure_reason || undefined,
  created_at: new Date(r.created_at),
  updated_at: new Date(r.updated_at),
});

const mapTemplateRow = (r: any): TemplateEntity => ({
  id: String(r.id),
  _id: String(r.id),
  name: r.name,
  app: r.app,
  type: r.type,
  title: r.title,
  message: r.message,
  image_url: r.image_url || undefined,
  action_type: r.action_type || 'open_home',
  action_value: r.action_value || '',
  created_at: new Date(r.created_at),
  updated_at: new Date(r.updated_at),
});

/**
 * Shared audience predicate used by BOTH estimateAudience and streamAudience, so
 * the operator's preview can never disagree with what is actually sent.
 */
function buildAudienceWhere(
  role: 'customer' | 'provider',
  filter?: any
): { whereSql: string; values: any[] } {
  const conditions: string[] = [];
  const values: any[] = [];

  if (role === 'customer') {
    conditions.push(`u.role = 'customer'`);
    if (filter?.city) {
      values.push(`%${filter.city}%`);
      conditions.push(`EXISTS (SELECT 1 FROM auth.addresses a WHERE a.user_id = u.id AND a.city ILIKE $${values.length})`);
    }
    if (filter?.status === 'inactive') {
      conditions.push(`u.created_at < NOW() - INTERVAL '30 days'`);
    } else if (filter?.status === 'new') {
      conditions.push(`u.created_at >= NOW() - INTERVAL '7 days'`);
    }
    return { whereSql: conditions.join(' AND '), values };
  }

  // Providers: never notify soft-deleted or blocked partners, and only those
  // that actually have an auth.users row (the fan-out joins through it).
  conditions.push(`p.deleted_at IS NULL`);
  conditions.push(`COALESCE(p.status, '') <> 'blocked'`);
  if (filter?.city) {
    values.push(`%${filter.city}%`);
    conditions.push(`EXISTS (SELECT 1 FROM auth.addresses a WHERE a.user_id = p.user_id AND a.city ILIKE $${values.length})`);
  }
  if (filter?.status === 'active') {
    conditions.push(`p.status = 'approved'`);
  } else if (filter?.status === 'online') {
    conditions.push(`p.is_online = true`);
  } else if (filter?.status === 'offline') {
    conditions.push(`p.is_online = false`);
  }
  return { whereSql: conditions.join(' AND '), values };
}

export class CampaignRepository {
  private static get pool(): Pool {
    return getDb();
  }

  static async createCampaign(data: {
    title: string;
    message: string;
    app?: string;
    audience_type?: string;
    audience_filter?: any;
    type?: string;
    action_type?: string;
    action_value?: string;
    image_url?: string;
    sound_enabled?: boolean;
    sound?: string;
    status?: string;
    scheduled_at?: string | Date | null;
    recipients_count?: number;
    created_by?: string;
    created_by_id?: string;
    idempotency_key?: string;
    expires_at?: string | Date | null;
  }): Promise<CampaignEntity> {
    const scheduled = data.scheduled_at ? new Date(data.scheduled_at) : null;
    const res = await this.pool.query(
      `INSERT INTO notification.campaigns (
        title, message, app, audience_type, audience_filter,
        type, action_type, action_value, image_url, sound_enabled, sound, status,
        scheduled_at, recipients_count, created_by, created_by_id, idempotency_key, expires_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
      RETURNING *`,
      [
        data.title,
        data.message,
        data.app || 'customer',
        data.audience_type || 'all',
        JSON.stringify(data.audience_filter || {}),
        data.type || 'PROMOTIONAL',
        data.action_type || 'open_home',
        data.action_value || null,
        data.image_url || null,
        data.sound_enabled !== false,
        data.sound || 'default',
        data.status || 'draft',
        scheduled,
        data.recipients_count || 0,
        data.created_by || 'Admin',
        data.created_by_id || null,
        data.idempotency_key || null,
        data.expires_at ? new Date(data.expires_at) : null,
      ]
    );
    return mapCampaignRow(res.rows[0]);
  }

  static async findByIdempotencyKey(key: string): Promise<CampaignEntity | null> {
    const res = await this.pool.query(
      `SELECT * FROM notification.campaigns WHERE idempotency_key = $1 LIMIT 1`,
      [key]
    );
    return res.rows[0] ? mapCampaignRow(res.rows[0]) : null;
  }

  /** Most recent campaign for a given app/title/message — used for the send cooldown. */
  static async findRecentDuplicate(app: string, title: string, message: string, windowSeconds: number): Promise<CampaignEntity | null> {
    const res = await this.pool.query(
      `SELECT * FROM notification.campaigns
       WHERE app = $1 AND title = $2 AND message = $3
         AND created_at > NOW() - ($4 || ' seconds')::interval
       ORDER BY created_at DESC LIMIT 1`,
      [app, title, message, String(windowSeconds)]
    );
    return res.rows[0] ? mapCampaignRow(res.rows[0]) : null;
  }

  static async getCampaigns(params: {
    status?: string;
    page?: number;
    limit?: number;
  }): Promise<{ data: CampaignEntity[]; total: number }> {
    const page = params.page || 1;
    const limit = params.limit || 20;
    const offset = (page - 1) * limit;

    const conditions: string[] = [];
    const values: any[] = [];

    if (params.status && params.status !== 'all') {
      values.push(params.status);
      conditions.push(`status = $${values.length}`);
    }

    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRes = await this.pool.query(
      `SELECT COUNT(*)::int AS count FROM notification.campaigns ${where}`,
      values
    );
    const total = countRes.rows[0]?.count || 0;

    values.push(limit, offset);
    const res = await this.pool.query(
      `SELECT * FROM notification.campaigns
       ${where}
       ORDER BY created_at DESC
       LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values
    );

    return {
      data: res.rows.map(mapCampaignRow),
      total,
    };
  }

  static async getCampaignById(id: string): Promise<CampaignEntity | null> {
    const res = await this.pool.query(
      `SELECT * FROM notification.campaigns WHERE id = public.try_uuid($1) LIMIT 1`,
      [id]
    );
    return res.rows[0] ? mapCampaignRow(res.rows[0]) : null;
  }

  static async updateCampaign(id: string, updates: Partial<CampaignEntity>): Promise<CampaignEntity | null> {
    const fields: string[] = ['updated_at = NOW()'];
    const values: any[] = [id];

    const allowed = [
      'title', 'message', 'app', 'audience_type', 'audience_filter',
      'type', 'action_type', 'action_value', 'image_url', 'sound_enabled', 'sound', 'status',
      'scheduled_at', 'sent_at', 'recipients_count', 'delivered_count', 'opened_count',
      'expires_at', 'delivery_summary', 'failure_reason'
    ];

    for (const [k, v] of Object.entries(updates)) {
      if (allowed.includes(k) && v !== undefined) {
        values.push(k.includes('filter') || k === 'delivery_summary' ? JSON.stringify(v) : v);
        fields.push(`${k} = $${values.length}`);
      }
    }

    const res = await this.pool.query(
      `UPDATE notification.campaigns SET ${fields.join(', ')} WHERE id = public.try_uuid($1) RETURNING *`,
      values
    );
    return res.rows[0] ? mapCampaignRow(res.rows[0]) : null;
  }

  static async deleteCampaign(id: string): Promise<boolean> {
    const res = await this.pool.query(
      `DELETE FROM notification.campaigns WHERE id = public.try_uuid($1)`,
      [id]
    );
    return (res.rowCount ?? 0) > 0;
  }

  /**
   * Estimated number of users reached. Uses exactly the same predicates as
   * streamAudience so the operator's preview and the real fan-out cannot diverge.
   */
  static async estimateAudience(app: string, audience_type: string, filter?: any): Promise<number> {
    if (audience_type === 'specific') {
      const ids = filter?.specific_ids || filter?.target_ids || [];
      return Array.isArray(ids) ? ids.length : 1;
    }

    let customerCount = 0;
    let providerCount = 0;

    if (app === 'customer' || app === 'both') {
      const { whereSql, values } = buildAudienceWhere('customer', filter);
      const cRes = await this.pool.query(
        `SELECT COUNT(*)::int AS count FROM auth.users u WHERE ${whereSql}`,
        values
      );
      customerCount = cRes.rows[0]?.count || 0;
    }

    if (app === 'provider' || app === 'both') {
      const { whereSql, values } = buildAudienceWhere('provider', filter);
      const pRes = await this.pool.query(
        `SELECT COUNT(*)::int AS count
         FROM provider.providers p
         JOIN auth.users u ON p.user_id = u.id
         WHERE ${whereSql}`,
        values
      );
      providerCount = pRes.rows[0]?.count || 0;
    }

    return customerCount + providerCount;
  }

  /**
   * Streams recipients in keyset-paginated chunks so a nationwide broadcast never
   * materialises the whole population in memory, and so a large fan-out can be
   * resumed/reported chunk by chunk.
   *
   * recipient id is the auth.users id for BOTH roles (providers included) so that
   * /track-open can match delivery rows for partners as well.
   */
  static async streamAudience(
    app: string,
    audience_type: string,
    filter: any,
    onChunk: (chunk: Array<{ id: string; role: 'customer' | 'provider' }>) => Promise<void>,
    chunkSize: number = 1000
  ): Promise<number> {
    let total = 0;

    if (audience_type === 'specific') {
      const ids: string[] = filter?.specific_ids || filter?.target_ids || [];
      if (!Array.isArray(ids) || ids.length === 0) return 0;
      const res = await this.pool.query(
        `SELECT u.id, CASE WHEN u.role = 'provider' THEN 'provider' ELSE 'customer' END AS role
         FROM auth.users u
         WHERE u.id::text = ANY($1::text[]) OR u.legacy_mongo_id = ANY($1::text[])`,
        [ids.map(String)]
      );
      for (let i = 0; i < res.rows.length; i += chunkSize) {
        const slice = res.rows.slice(i, i + chunkSize).map(r => ({
          id: String(r.id),
          role: r.role as 'customer' | 'provider',
        }));
        await onChunk(slice);
        total += slice.length;
      }
      return total;
    }

    const planned: Array<{ role: 'customer' | 'provider'; whereSql: string; values: any[] }> = [];

    if (app === 'customer' || app === 'both') {
      const { whereSql, values } = buildAudienceWhere('customer', filter);
      planned.push({ role: 'customer', whereSql, values });
    }
    if (app === 'provider' || app === 'both') {
      const { whereSql, values } = buildAudienceWhere('provider', filter);
      planned.push({ role: 'provider', whereSql, values });
    }

    for (const branch of planned) {
      let afterId: string | null = null;
      for (;;) {
        const params = [...branch.values];
        let keyset = '';
        if (afterId) {
          params.push(afterId);
          keyset = ` AND u.id > $${params.length}::uuid`;
        }
        params.push(chunkSize);
        const limitIdx = params.length;

        const fromSql = branch.role === 'customer'
          ? `FROM auth.users u WHERE ${branch.whereSql}${keyset}`
          : `FROM provider.providers p JOIN auth.users u ON p.user_id = u.id WHERE ${branch.whereSql}${keyset}`;

        const res = await this.pool.query(
          `SELECT u.id ${fromSql} ORDER BY u.id LIMIT $${limitIdx}`,
          params
        );

        if (res.rows.length === 0) break;

        const chunk = res.rows.map(r => ({ id: String(r.id), role: branch.role }));
        await onChunk(chunk);
        total += chunk.length;
        afterId = String(res.rows[res.rows.length - 1].id);
        if (res.rows.length < chunkSize) break;
      }
    }

    return total;
  }

  /** Backwards-compatible helper: collects the audience (small audiences only). */
  static async getAudienceRecipients(
    app: string,
    audience_type: string,
    filter?: any
  ): Promise<Array<{ id: string; role: 'customer' | 'provider' }>> {
    const recipients: Array<{ id: string; role: 'customer' | 'provider' }> = [];
    await this.streamAudience(app, audience_type, filter, async (chunk) => {
      recipients.push(...chunk);
    });
    return recipients;
  }

  static async recordDeliveries(
    campaignId: string,
    recipients: Array<{ id: string; role: string }>,
    initialStatus: string = 'queued'
  ): Promise<number> {
    if (!recipients || recipients.length === 0) return 0;

    let insertedCount = 0;
    const chunkSize = 500;
    for (let i = 0; i < recipients.length; i += chunkSize) {
      const chunk = recipients.slice(i, i + chunkSize);
      const values: any[] = [];
      const valuePlaceholders: string[] = [];

      chunk.forEach((rec, idx) => {
        const offset = idx * 4;
        valuePlaceholders.push(`($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4})`);
        values.push(campaignId, rec.id, rec.role, initialStatus);
      });

      const query = `
        INSERT INTO notification.notification_deliveries (campaign_id, recipient_id, recipient_role, status)
        VALUES ${valuePlaceholders.join(', ')}
        ON CONFLICT (campaign_id, recipient_id) DO NOTHING
      `;
      const res = await this.pool.query(query, values);
      insertedCount += res.rowCount ?? 0;
    }
    return insertedCount;
  }

  static async markDeliveryStatus(
    campaignId: string,
    recipientId: string,
    status: 'delivered' | 'opened' | 'failed',
    failureReason?: string
  ): Promise<void> {
    const timestampCol = status === 'delivered' ? 'delivered_at = NOW(),' : status === 'opened' ? 'opened_at = NOW(),' : '';
    await this.pool.query(
      `UPDATE notification.notification_deliveries 
       SET status = $1, ${timestampCol} failure_reason = $2 
       WHERE campaign_id = public.try_uuid($3) AND recipient_id = public.try_uuid($4)`,
      [status, failureReason || null, campaignId, recipientId]
    );
  }

  static async syncCampaignCounters(campaignId: string): Promise<void> {
    await this.pool.query(
      `UPDATE notification.campaigns
       SET 
         recipients_count = (SELECT COUNT(*)::int FROM notification.notification_deliveries WHERE campaign_id = public.try_uuid($1)),
         delivered_count = (SELECT COUNT(*)::int FROM notification.notification_deliveries WHERE campaign_id = public.try_uuid($1) AND status IN ('delivered', 'opened')),
         opened_count = (SELECT COUNT(*)::int FROM notification.notification_deliveries WHERE campaign_id = public.try_uuid($1) AND status = 'opened'),
         updated_at = NOW()
       WHERE id = public.try_uuid($1)`,
      [campaignId]
    );
  }

  /** Flips a campaign's delivery rows between states (queued -> delivered/failed). */
  static async transitionDeliveries(
    campaignId: string,
    from: 'queued' | 'sent',
    to: 'delivered' | 'failed' | 'opened',
    failureReason?: string
  ): Promise<number> {
    const res = await this.pool.query(
      `UPDATE notification.notification_deliveries
       SET status = $2::varchar,
           delivered_at = CASE WHEN $2::varchar IN ('delivered', 'opened') THEN NOW() ELSE delivered_at END,
           opened_at = CASE WHEN $2::varchar = 'opened' THEN NOW() ELSE opened_at END,
           failure_reason = CASE WHEN $2::varchar = 'failed' THEN $3 ELSE failure_reason END
       WHERE campaign_id = public.try_uuid($1) AND status = $4`,
      [campaignId, to, failureReason || null, from]
    );
    return res.rowCount || 0;
  }

  static async claimDueScheduledCampaigns(): Promise<CampaignEntity[]> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const res = await client.query(
        `SELECT * FROM notification.campaigns
         WHERE status = 'scheduled' AND scheduled_at <= NOW()
         ORDER BY scheduled_at ASC
         LIMIT 5
         FOR UPDATE SKIP LOCKED`
      );

      if (res.rows.length === 0) {
        await client.query('COMMIT');
        return [];
      }

      const campaignIds = res.rows.map(r => r.id);
      await client.query(
        `UPDATE notification.campaigns SET status = 'sending', updated_at = NOW() WHERE id = ANY($1::uuid[])`,
        [campaignIds]
      );
      await client.query('COMMIT');

      return res.rows.map(mapCampaignRow);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  static async cancelScheduledCampaign(id: string): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE notification.campaigns 
       SET status = 'cancelled', updated_at = NOW() 
       WHERE id = public.try_uuid($1) AND status = 'scheduled'`,
      [id]
    );
    return (res.rowCount ?? 0) > 0;
  }

  static async registerDeviceToken(userId: string, role: string, token: string, deviceType: string = 'android'): Promise<void> {
    // device_tokens.user_id is a FK to auth.users(id), while the JWT subject may
    // be a legacy Mongo id (or a provider id), so it has to be resolved first.
    const res = await this.pool.query(
      `INSERT INTO notification.device_tokens (user_id, role, token, device_type, is_active, last_active_at)
       SELECT uid, $2::varchar, $3, $4, true, NOW()
       FROM (
         SELECT COALESCE(
           (SELECT id FROM auth.users WHERE id = public.try_uuid($1)::text OR legacy_mongo_id = $1::text LIMIT 1),
           (SELECT user_id FROM provider.providers WHERE id = public.try_uuid($1)::text OR legacy_mongo_id = $1::text LIMIT 1)
         ) AS uid
       ) resolved
       WHERE uid IS NOT NULL
       ON CONFLICT (token) DO UPDATE
       SET user_id = EXCLUDED.user_id, role = EXCLUDED.role, is_active = true, last_active_at = NOW()`,
      [userId, role, token, deviceType]
    );

    if ((res.rowCount ?? 0) === 0) {
      throw new Error('Unable to resolve the authenticated user for this device token');
    }
  }

  /** Active push tokens for one person, used by "send test" and direct pushes. */
  static async getActiveDeviceTokens(userId: string, role?: string): Promise<string[]> {
    const res = await this.pool.query(
      `SELECT token FROM notification.device_tokens
       WHERE is_active = TRUE
         AND ($2::varchar IS NULL OR role = $2::varchar)
         AND user_id = COALESCE(
           (SELECT id FROM auth.users WHERE id = public.try_uuid($1)::text OR legacy_mongo_id = $1::text LIMIT 1),
           (SELECT user_id FROM provider.providers WHERE id = public.try_uuid($1)::text OR legacy_mongo_id = $1::text LIMIT 1)
         )`,
      [userId, role || null]
    );
    return res.rows.map((row) => row.token as string);
  }

  static async deactivateDeviceToken(token: string): Promise<void> {
    await this.pool.query(
      `UPDATE notification.device_tokens SET is_active = false WHERE token = $1`,
      [token]
    );
  }

  static async getTestTargets(role?: string): Promise<Array<{ id: string; name: string; email: string; phone: string; type: string }>> {
    const targets: Array<{ id: string; name: string; email: string; phone: string; type: string }> = [];

    if (!role || role === 'customer' || role === 'both') {
      const res = await this.pool.query(
        `SELECT id, name, email, phone FROM auth.users WHERE role = 'customer' AND (phone IS NOT NULL OR email IS NOT NULL) ORDER BY created_at DESC LIMIT 5`
      );
      res.rows.forEach(r => targets.push({
        id: String(r.id),
        name: r.name || 'Customer User',
        email: r.email || '',
        phone: r.phone || '',
        type: 'Customer'
      }));
    }

    if (!role || role === 'provider' || role === 'both') {
      const res = await this.pool.query(
        `SELECT p.id, u.name, u.email, u.phone FROM provider.providers p JOIN auth.users u ON p.user_id = u.id ORDER BY p.created_at DESC LIMIT 5`
      );
      res.rows.forEach(r => targets.push({
        id: String(r.id),
        name: r.name || 'Partner Provider',
        email: r.email || '',
        phone: r.phone || '',
        type: 'Partner'
      }));
    }

    return targets;
  }

  // ── Templates ───────────────────────────────────────────────────────
  static async getTemplates(app?: string): Promise<TemplateEntity[]> {
    const conditions: string[] = [];
    const values: any[] = [];
    if (app && app !== 'all') {
      values.push(app);
      conditions.push(`(app = $1 OR app = 'both')`);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const res = await this.pool.query(
      `SELECT * FROM notification.templates ${where} ORDER BY created_at ASC`,
      values
    );
    return res.rows.map(mapTemplateRow);
  }

  static async createTemplate(data: {
    name: string;
    app: string;
    type?: string;
    title: string;
    message: string;
    image_url?: string;
    action_type?: string;
    action_value?: string;
  }): Promise<TemplateEntity> {
    const res = await this.pool.query(
      `INSERT INTO notification.templates (
        name, app, type, title, message, image_url, action_type, action_value
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING *`,
      [
        data.name,
        data.app || 'customer',
        data.type || 'PROMOTIONAL',
        data.title,
        data.message,
        data.image_url || null,
        data.action_type || 'open_home',
        data.action_value || null,
      ]
    );
    return mapTemplateRow(res.rows[0]);
  }

  static async updateTemplate(id: string, data: Partial<TemplateEntity>): Promise<TemplateEntity | null> {
    const fields: string[] = ['updated_at = NOW()'];
    const values: any[] = [id];
    const allowed = ['name', 'app', 'type', 'title', 'message', 'image_url', 'action_type', 'action_value'];

    for (const [k, v] of Object.entries(data)) {
      if (allowed.includes(k) && v !== undefined) {
        values.push(v);
        fields.push(`${k} = $${values.length}`);
      }
    }

    const res = await this.pool.query(
      `UPDATE notification.templates SET ${fields.join(', ')} WHERE id = public.try_uuid($1) RETURNING *`,
      values
    );
    return res.rows[0] ? mapTemplateRow(res.rows[0]) : null;
  }

  static async deleteTemplate(id: string): Promise<boolean> {
    const res = await this.pool.query(
      `DELETE FROM notification.templates WHERE id = public.try_uuid($1)`,
      [id]
    );
    return (res.rowCount ?? 0) > 0;
  }
}
