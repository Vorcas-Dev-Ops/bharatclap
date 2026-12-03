import { Pool } from 'pg';
import { getDb } from '../config/db';

/**
 * A recommendation as the customer app consumes it. Shaped after the existing
 * booking-overview `relatedServices` items ({id, _id, title, image, price}) plus
 * the ordering and hierarchy fields the admin surface needs.
 */
export interface RelatedServiceEntity {
  id: string;
  _id: string;
  relation_id: string;
  display_order: number;
  title: string;
  name: string;
  service_name: string;
  slug: string;
  description: string;
  image: string;
  images: string[];
  price: number;
  base_price: number;
  currency: string;
  duration: number;
  category_id: string;
  category_name?: string;
  /**
   * First active subservice of the related service, or null when the service is
   * itself bookable. The customer app navigates by bookable id, so this saves a
   * follow-up request per card.
   */
  subservice_id: string | null;
}

/** Raw mapping row for the admin surface, including inactive relationships. */
export interface ServiceRelationEntity {
  id: string;
  service_id: string;
  related_service_id: string;
  display_order: number;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
  related_service?: {
    id: string;
    service_name: string;
    name: string;
    status: string;
    image: string;
    base_price: number;
    category_id: string;
    is_deleted: boolean;
  } | null;
}

export interface ServiceRelationInput {
  related_service_id: string;
  is_active?: boolean;
}

export type ReplaceRelationsResult =
  | { ok: true; relations: ServiceRelationEntity[] }
  | { ok: false; message: string };

export const mapRelatedServiceRow = (row: any): RelatedServiceEntity => {
  const idStr = String(row.service_id);
  const images = Array.isArray(row.images) ? row.images : [];
  const image = images[0] || row.category_icon || '';
  const name = row.service_name || '';
  return {
    id: idStr,
    _id: idStr,
    relation_id: String(row.relation_id),
    display_order: Number(row.display_order) || 0,
    title: name,
    name,
    service_name: name,
    slug: row.slug || '',
    description: row.description || '',
    image,
    images,
    price: parseFloat(row.base_price ?? 0) || 0,
    base_price: parseFloat(row.base_price ?? 0) || 0,
    currency: row.currency || 'INR',
    duration: Number(row.duration) || 0,
    category_id: row.category_id ? String(row.category_id) : '',
    category_name: row.category_name || undefined,
    subservice_id: row.subservice_id ? String(row.subservice_id) : null,
  };
};

export const mapServiceRelationRow = (row: any): ServiceRelationEntity => ({
  id: String(row.id),
  service_id: String(row.service_id),
  related_service_id: String(row.related_service_id),
  display_order: Number(row.display_order) || 0,
  is_active: Boolean(row.is_active),
  created_at: row.created_at ? new Date(row.created_at) : new Date(0),
  updated_at: row.updated_at ? new Date(row.updated_at) : new Date(0),
  related_service: row.related_service_name
    ? {
        id: String(row.related_service_id),
        service_name: row.related_service_name,
        name: row.related_service_name,
        status: row.related_status || 'active',
        image: (Array.isArray(row.related_images) && row.related_images[0]) || '',
        base_price: parseFloat(row.related_base_price ?? 0) || 0,
        category_id: row.related_category_id ? String(row.related_category_id) : '',
        is_deleted: row.related_deleted_at !== null && row.related_deleted_at !== undefined,
      }
    : null,
});

export class ServiceRelationRepository {
  private static get pool(): Pool {
    return getDb();
  }

  /**
   * Resolve any accepted service identifier (UUID or legacy_mongo_id) to the
   * canonical UUID, or null when no live service matches.
   */
  static async resolveServiceId(rawId: string): Promise<string | null> {
    if (!rawId) return null;
    const res = await this.pool.query(
      `SELECT id FROM catalog.services
       WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1) AND deleted_at IS NULL
       LIMIT 1`,
      [rawId]
    );
    return res.rows[0] ? String(res.rows[0].id) : null;
  }

  /**
   * Customer read path. One query for the whole rail:
   *   base service (CTE) -> active relations -> live target services
   *   -> LATERAL first active subservice (no per-row follow-up request).
   * Services that were deactivated or soft-deleted drop out silently.
   */
  static async findRelatedServices(rawServiceId: string): Promise<RelatedServiceEntity[]> {
    if (!rawServiceId) return [];
    const res = await this.pool.query(
      `WITH base AS (
         SELECT id FROM catalog.services
         WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1) AND deleted_at IS NULL
         LIMIT 1
       )
       SELECT r.id AS relation_id,
              r.display_order,
              s.id AS service_id,
              s.service_name,
              s.slug,
              s.description,
              s.base_price,
              s.currency,
              s.duration,
              s.category_id,
              s.images,
              c.name AS category_name,
              c.icon AS category_icon,
              nav.subservice_id
       FROM base
       JOIN catalog.service_relations r ON r.service_id = base.id
       JOIN catalog.services s ON s.id = r.related_service_id
       LEFT JOIN catalog.categories c ON c.id = s.category_id
       LEFT JOIN LATERAL (
         SELECT ss.id AS subservice_id
         FROM catalog.subservices ss
         WHERE ss.service_id = s.id AND ss.deleted_at IS NULL AND ss.status = 'active'
         ORDER BY ss.created_at ASC, ss.id ASC
         LIMIT 1
       ) nav ON TRUE
       WHERE r.is_active
         AND s.deleted_at IS NULL
         AND s.status = 'active'
         AND s.id <> base.id
       ORDER BY r.display_order ASC, r.id ASC`,
      [rawServiceId]
    );
    return res.rows.map(mapRelatedServiceRow);
  }

  /** Admin read path: every relationship for a service, inactive included. */
  static async findRelations(serviceId: string): Promise<ServiceRelationEntity[]> {
    const res = await this.pool.query(
      `SELECT r.id, r.service_id, r.related_service_id, r.display_order, r.is_active,
              r.created_at, r.updated_at,
              s.service_name  AS related_service_name,
              s.status        AS related_status,
              s.images        AS related_images,
              s.base_price    AS related_base_price,
              s.category_id   AS related_category_id,
              s.deleted_at    AS related_deleted_at
       FROM catalog.service_relations r
       LEFT JOIN catalog.services s ON s.id = r.related_service_id
       WHERE r.service_id = $1
       ORDER BY r.display_order ASC, r.created_at ASC`,
      [serviceId]
    );
    return res.rows.map(mapServiceRelationRow);
  }

  /**
   * Replace the whole ordered set for one service in a single transaction.
   * Validation happens before any write, so a rejected request changes nothing.
   */
  static async replaceRelations(
    serviceId: string,
    items: ServiceRelationInput[]
  ): Promise<ReplaceRelationsResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const rawIds = items.map((item) => String(item.related_service_id || '').trim());
      const uniqueRawIds = [...new Set(rawIds.filter(Boolean))];

      if (uniqueRawIds.length !== items.length) {
        await client.query('ROLLBACK');
        return { ok: false, message: 'Duplicate related service in the submitted list' };
      }

      const resolved = uniqueRawIds.length
        ? await client.query(
            `SELECT id, legacy_mongo_id FROM catalog.services
             WHERE deleted_at IS NULL
               AND (id::text = ANY($1::text[]) OR legacy_mongo_id = ANY($1::text[]))`,
            [uniqueRawIds]
          )
        : { rows: [] as any[] };

      const keyToId = new Map<string, string>();
      for (const row of resolved.rows) {
        keyToId.set(String(row.id), String(row.id));
        if (row.legacy_mongo_id) keyToId.set(String(row.legacy_mongo_id), String(row.id));
      }

      const unknown = uniqueRawIds.filter((id) => !keyToId.has(id));
      if (unknown.length > 0) {
        await client.query('ROLLBACK');
        return { ok: false, message: `Service not found: ${unknown.join(', ')}` };
      }

      const orderedIds: string[] = [];
      const orderedActive: boolean[] = [];
      for (const [index, item] of items.entries()) {
        const targetId = keyToId.get(String(item.related_service_id).trim()) as string;
        if (targetId === serviceId) {
          await client.query('ROLLBACK');
          return { ok: false, message: 'A service cannot be related to itself' };
        }
        orderedIds.push(targetId);
        orderedActive.push(item.is_active === undefined ? true : Boolean(item.is_active));
      }

      if (new Set(orderedIds).size !== orderedIds.length) {
        await client.query('ROLLBACK');
        return { ok: false, message: 'Duplicate related service in the submitted list' };
      }

      // Drop relationships the admin removed from the set.
      await client.query(
        `DELETE FROM catalog.service_relations
         WHERE service_id = $1 AND related_service_id <> ALL($2::uuid[])`,
        [serviceId, orderedIds]
      );

      if (orderedIds.length > 0) {
        // Insert new pairs, refresh order/active on existing ones. ON CONFLICT
        // keeps the original row (and its id) so admin PATCH/DELETE links stay valid.
        await client.query(
          `INSERT INTO catalog.service_relations (service_id, related_service_id, display_order, is_active)
           SELECT $1, t.related_id, t.ord, t.active
           FROM unnest($2::uuid[], $3::int[], $4::boolean[]) AS t(related_id, ord, active)
           ON CONFLICT (service_id, related_service_id)
           DO UPDATE SET display_order = EXCLUDED.display_order,
                         is_active = EXCLUDED.is_active,
                         updated_at = NOW()`,
          [serviceId, orderedIds, orderedIds.map((_, i) => i), orderedActive]
        );
      }

      await client.query('COMMIT');
      return { ok: true, relations: await this.findRelations(serviceId) };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  /** Toggle active state and/or order for a single relationship. */
  static async updateRelation(
    serviceId: string,
    relationId: string,
    updates: { is_active?: boolean; display_order?: number }
  ): Promise<ServiceRelationEntity | null> {
    const res = await this.pool.query(
      `UPDATE catalog.service_relations
       SET is_active = COALESCE($3, is_active),
           display_order = COALESCE($4, display_order)
       WHERE id = public.try_uuid($1) AND service_id = $2
       RETURNING *`,
      [
        relationId,
        serviceId,
        updates.is_active === undefined ? null : Boolean(updates.is_active),
        updates.display_order === undefined ? null : Number(updates.display_order),
      ]
    );
    return res.rows[0] ? mapServiceRelationRow(res.rows[0]) : null;
  }

  static async deleteRelation(serviceId: string, relationId: string): Promise<boolean> {
    const res = await this.pool.query(
      `DELETE FROM catalog.service_relations
       WHERE id = public.try_uuid($1) AND service_id = $2`,
      [relationId, serviceId]
    );
    return (res.rowCount ?? 0) > 0;
  }
}
