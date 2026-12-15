import { Pool } from 'pg';
import { getDb } from '../config/db';
import { GenderApplicability, matchingApplicabilities } from '../utils/genderPolicy';

export interface SubServiceEntity {
  id: string;
  _id: string;
  service_id: string;
  subservice_name: string;
  name: string;
  description: string;
  has_packages: boolean;
  hasPackages: boolean;
  base_price?: number;
  basePrice?: number;
  currency: string;
  duration?: number;
  image?: string;
  status: 'active' | 'inactive';
  isDeleted: boolean;
  legacy_mongo_id?: string | null;
  variants: any[];
  packages: any[];
  service_preparations: any[];
  servicePreparations: any[];
  pricing_model_type: 'fixed_package' | 'time_block';
  pricing_config: Record<string, any>;
  option_groups: any[];
  optionGroups: any[];
  addons: any[];
  service?: {
    id: string;
    _id: string;
    service_name: string;
    image?: string;
    images?: string[];
    category_id?: {
      id: string;
      _id: string;
      category_name: string;
    };
  };
  created_at: Date;
  createdAt: Date;
  updated_at: Date;
  updatedAt: Date;
}

export const mapSubServiceRow = (row: any): SubServiceEntity => {
  if (!row) return null as any;
  const idStr = String(row.id);
  const isDel = row.deleted_at !== null && row.deleted_at !== undefined;

  const pricingModelType = row.pricing_model_type === 'time_block' ? 'time_block' : 'fixed_package';
  let pricingConfig: Record<string, any> = {};
  if (row.pricing_config && typeof row.pricing_config === 'object') {
    pricingConfig = row.pricing_config;
  } else if (typeof row.pricing_config === 'string') {
    try { pricingConfig = JSON.parse(row.pricing_config); } catch { pricingConfig = {}; }
  }

  const basePrice = row.base_price !== null && row.base_price !== undefined ? parseFloat(row.base_price) : undefined;
  const duration = row.duration !== null && row.duration !== undefined ? Number(row.duration) : undefined;

  const entity: SubServiceEntity = {
    id: idStr,
    _id: idStr,
    service_id: String(row.service_id),
    subservice_name: row.subservice_name,
    name: row.subservice_name,
    description: row.description || '',
    has_packages: Boolean(row.has_packages),
    hasPackages: Boolean(row.has_packages),
    base_price: basePrice,
    basePrice: basePrice,
    currency: row.currency || 'INR',
    duration,
    image: row.image || (Array.isArray(row.service_images) && row.service_images[0]) || row.category_icon || undefined,
    status: row.status || 'active',
    isDeleted: isDel,
    legacy_mongo_id: row.legacy_mongo_id || null,
    variants: Array.isArray(row.variants) ? row.variants : [],
    packages: Array.isArray(row.packages) ? row.packages : [],
    service_preparations: Array.isArray(row.service_preparations) ? row.service_preparations : [],
    servicePreparations: Array.isArray(row.service_preparations) ? row.service_preparations : [],
    pricing_model_type: pricingModelType,
    pricing_config: pricingConfig,
    option_groups: Array.isArray(row.option_groups) ? row.option_groups : [],
    optionGroups: Array.isArray(row.option_groups) ? row.option_groups : [],
    addons: Array.isArray(row.addons) ? row.addons : [],
    created_at: new Date(row.created_at || Date.now()),
    createdAt: new Date(row.created_at || Date.now()),
    updated_at: new Date(row.updated_at || Date.now()),
    updatedAt: new Date(row.updated_at || Date.now()),
  };

  if (row.service_name) {
    const sImages = Array.isArray(row.service_images) ? row.service_images : [];
    entity.service = {
      id: String(row.service_id),
      _id: String(row.service_id),
      service_name: row.service_name,
      images: sImages,
      image: sImages[0] || row.category_icon || '',
      category_id: row.category_id ? {
        id: String(row.category_id),
        _id: String(row.category_id),
        category_name: row.category_name || '',
      } : undefined,
    };
  }

  return entity;
};

/**
 * Validates the time_block pricing_config shape (mirrors the
 * subservices_time_block_config_check CHECK in migration 064).
 * Returns a list of human-readable errors; empty array = valid.
 */
export const validatePricingConfig = (type: string, config: any): string[] => {
  if (type !== 'time_block') return [];
  const errors: string[] = [];
  const cfg = config && typeof config === 'object' ? config : {};
  const rate = Number(cfg.rate_per_hour);
  if (!Number.isFinite(rate) || rate <= 0) errors.push('pricing_config.rate_per_hour must be a positive number');
  const min = Number(cfg.min_minutes);
  const max = Number(cfg.max_minutes);
  if (!Number.isFinite(min)) errors.push('pricing_config.min_minutes must be a number');
  if (!Number.isFinite(max)) errors.push('pricing_config.max_minutes must be a number');
  if (Number.isFinite(min) && Number.isFinite(max) && min > max) errors.push('pricing_config.min_minutes must be <= max_minutes');
  return errors;
};

export class SubServiceRepository {
  private static get pool(): Pool {
    return getDb();
  }

  static async findSubServices(options: {
    serviceId?: string;
    categoryId?: string;
    gender?: GenderApplicability;
    subserviceIds?: string[];
    includeInactive?: boolean;
    page?: number;
    limit?: number;
  }): Promise<SubServiceEntity[]> {
    const conditions: string[] = ['ss.deleted_at IS NULL'];
    const values: any[] = [];

    if (!options.includeInactive) {
      conditions.push(
        `ss.status = 'active'`,
        `s.status = 'active'`,
        `c.status = 'active'`,
        'c.deleted_at IS NULL',
      );
    }

    if (options.serviceId && options.serviceId !== 'all') {
      values.push(options.serviceId);
      conditions.push(`(ss.service_id = public.try_uuid($${values.length}) OR s.legacy_mongo_id = $${values.length})`);
    }

    if (options.categoryId && options.categoryId !== 'all') {
      values.push(options.categoryId);
      conditions.push(`(s.category_id = public.try_uuid($${values.length}) OR c.legacy_mongo_id = $${values.length})`);
    }

    if (options.gender) {
      values.push(matchingApplicabilities(options.gender));
      conditions.push(`s.gender_applicability = ANY($${values.length}::text[])`);
    }

    if (options.subserviceIds) {
      if (options.subserviceIds.length === 0) return [];
      values.push(options.subserviceIds);
      conditions.push(`(ss.id::text = ANY($${values.length}) OR ss.legacy_mongo_id = ANY($${values.length}))`);
    }

    const page = options.page || 1;
    const limit = options.limit || 100;
    const offset = (page - 1) * limit;

    values.push(limit, offset);

    const query = `
      SELECT ss.*,
             s.service_name,
             s.images AS service_images,
             s.category_id,
             c.name AS category_name,
             c.icon AS category_icon,
             COALESCE((
               SELECT json_agg(json_build_object(
                 'id', v.id, '_id', v.id, 'name', v.name,
                 'price', v.price, 'currency', v.currency, 'duration', v.duration
               ))
               FROM catalog.subservice_variants v
               WHERE v.subservice_id = ss.id
             ), '[]'::json) AS variants,
             COALESCE((
               SELECT json_agg(json_build_object(
                 'id', p.id, '_id', p.id, 'name', p.name,
                 'base_price', p.base_price, 'currency', p.currency, 'duration', p.duration
               ))
               FROM catalog.subservice_packages p
               WHERE p.subservice_id = ss.id
             ), '[]'::json) AS packages,
             COALESCE((
               SELECT json_agg(json_build_object(
                 'id', sp.id, '_id', sp.id, 'title', sp.title, 'is_mandatory', sp.is_mandatory
               ))
               FROM catalog.service_preparations sp
               WHERE sp.subservice_id = ss.id
             ), '[]'::json) AS service_preparations,
             COALESCE((
               SELECT json_agg(json_build_object(
                 'id', og.id, '_id', og.id, 'name', og.name, 'required', og.required,
                 'choices', og.choices, 'sort_order', og.sort_order
               ) ORDER BY og.sort_order, og.name)
               FROM catalog.subservice_option_groups og
               WHERE og.subservice_id = ss.id
             ), '[]'::json) AS option_groups,
             COALESCE((
               SELECT json_agg(json_build_object(
                 'accessory_id', sa.accessory_id, 'id', sa.accessory_id, '_id', sa.accessory_id,
                 'name', a.name, 'price', a.price, 'currency', a.currency,
                 'status', a.status, 'extra_minutes', sa.extra_minutes, 'sort_order', sa.sort_order
               ) ORDER BY sa.sort_order)
               FROM catalog.subservice_addons sa
               JOIN catalog.accessories a ON a.id = sa.accessory_id
               WHERE sa.subservice_id = ss.id
             ), '[]'::json) AS addons
      FROM catalog.subservices ss
      JOIN catalog.services s ON s.id = ss.service_id AND s.deleted_at IS NULL
      LEFT JOIN catalog.categories c ON c.id = s.category_id
      WHERE ${conditions.join(' AND ')}
      ORDER BY ss.created_at DESC
      LIMIT $${values.length - 1} OFFSET $${values.length}
    `;

    const res = await this.pool.query(query, values);
    return res.rows.map(mapSubServiceRow);
  }

  static async findById(id: string): Promise<SubServiceEntity | null> {
    if (!id) return null;
    const res = await this.pool.query(
      `SELECT ss.*,
              s.service_name,
              s.images AS service_images,
              s.category_id,
              c.name AS category_name,
              c.icon AS category_icon,
              COALESCE((
                SELECT json_agg(json_build_object(
                  'id', v.id, '_id', v.id, 'name', v.name,
                  'price', v.price, 'currency', v.currency, 'duration', v.duration
                ))
                FROM catalog.subservice_variants v
                WHERE v.subservice_id = ss.id
              ), '[]'::json) AS variants,
              COALESCE((
                SELECT json_agg(json_build_object(
                  'id', p.id, '_id', p.id, 'name', p.name,
                  'base_price', p.base_price, 'currency', p.currency, 'duration', p.duration
                ))
                FROM catalog.subservice_packages p
                WHERE p.subservice_id = ss.id
              ), '[]'::json) AS packages,
              COALESCE((
                SELECT json_agg(json_build_object(
                  'id', sp.id, '_id', sp.id, 'title', sp.title, 'is_mandatory', sp.is_mandatory
                ))
                FROM catalog.service_preparations sp
                WHERE sp.subservice_id = ss.id
              ), '[]'::json) AS service_preparations,
              COALESCE((
                SELECT json_agg(json_build_object(
                  'id', og.id, '_id', og.id, 'name', og.name, 'required', og.required,
                  'choices', og.choices, 'sort_order', og.sort_order
                ) ORDER BY og.sort_order, og.name)
                FROM catalog.subservice_option_groups og
                WHERE og.subservice_id = ss.id
              ), '[]'::json) AS option_groups,
              COALESCE((
                SELECT json_agg(json_build_object(
                  'accessory_id', sa.accessory_id, 'id', sa.accessory_id, '_id', sa.accessory_id,
                  'name', a.name, 'price', a.price, 'currency', a.currency,
                  'status', a.status, 'extra_minutes', sa.extra_minutes, 'sort_order', sa.sort_order
                ) ORDER BY sa.sort_order)
                FROM catalog.subservice_addons sa
                JOIN catalog.accessories a ON a.id = sa.accessory_id
                WHERE sa.subservice_id = ss.id
              ), '[]'::json) AS addons
       FROM catalog.subservices ss
       JOIN catalog.services s ON s.id = ss.service_id AND s.deleted_at IS NULL
       LEFT JOIN catalog.categories c ON c.id = s.category_id
       WHERE (ss.id = public.try_uuid($1) OR ss.legacy_mongo_id = $1 OR LOWER(ss.subservice_name) = LOWER($1)) AND ss.deleted_at IS NULL
       LIMIT 1`,
      [id]
    );
    return res.rows[0] ? mapSubServiceRow(res.rows[0]) : null;
  }

  static async findByIds(ids: string[]): Promise<SubServiceEntity[]> {
    if (!ids || ids.length === 0) return [];
    const res = await this.pool.query(
      `SELECT ss.*,
              s.service_name,
              s.images AS service_images,
              s.category_id,
              c.name AS category_name,
              c.icon AS category_icon,
              COALESCE((
                SELECT json_agg(json_build_object(
                  'id', v.id, '_id', v.id, 'name', v.name,
                  'price', v.price, 'currency', v.currency, 'duration', v.duration
                ))
                FROM catalog.subservice_variants v
                WHERE v.subservice_id = ss.id
              ), '[]'::json) AS variants,
              COALESCE((
                SELECT json_agg(json_build_object(
                  'id', p.id, '_id', p.id, 'name', p.name,
                  'base_price', p.base_price, 'currency', p.currency, 'duration', p.duration
                ))
                FROM catalog.subservice_packages p
                WHERE p.subservice_id = ss.id
              ), '[]'::json) AS packages,
              COALESCE((
                SELECT json_agg(json_build_object(
                  'id', og.id, '_id', og.id, 'name', og.name, 'required', og.required,
                  'choices', og.choices, 'sort_order', og.sort_order
                ) ORDER BY og.sort_order, og.name)
                FROM catalog.subservice_option_groups og
                WHERE og.subservice_id = ss.id
              ), '[]'::json) AS option_groups,
              COALESCE((
                SELECT json_agg(json_build_object(
                  'accessory_id', sa.accessory_id, 'id', sa.accessory_id, '_id', sa.accessory_id,
                  'name', a.name, 'price', a.price, 'currency', a.currency,
                  'status', a.status, 'extra_minutes', sa.extra_minutes, 'sort_order', sa.sort_order
                ) ORDER BY sa.sort_order)
                FROM catalog.subservice_addons sa
                JOIN catalog.accessories a ON a.id = sa.accessory_id
                WHERE sa.subservice_id = ss.id
              ), '[]'::json) AS addons
       FROM catalog.subservices ss
       JOIN catalog.services s ON s.id = ss.service_id AND s.deleted_at IS NULL
       LEFT JOIN catalog.categories c ON c.id = s.category_id
       WHERE (ss.id::text = ANY($1) OR ss.legacy_mongo_id = ANY($1)) AND ss.deleted_at IS NULL`,
      [ids]
    );
    return res.rows.map(mapSubServiceRow);
  }

  static async create(data: {
    serviceId: string;
    subserviceName: string;
    description: string;
    hasPackages?: boolean;
    basePrice?: number;
    duration?: number;
    image?: string;
    status?: string;
    variants?: any[];
    packages?: any[];
    service_preparations?: any[];
    pricing_model_type?: string;
    pricing_config?: Record<string, any>;
    option_groups?: any[];
    addons?: any[];
    tax_regime?: string;
  }): Promise<SubServiceEntity> {
    const res = await this.pool.query(
      `INSERT INTO catalog.subservices (
        service_id, subservice_name, description, has_packages,
        base_price, duration, image, status, pricing_model_type, pricing_config, tax_regime
      ) VALUES (
        (SELECT id FROM catalog.services WHERE id = public.try_uuid($1) OR legacy_mongo_id = $1 LIMIT 1),
        $2, $3, $4, $5, $6, $7, $8, COALESCE($9, 'fixed_package'), COALESCE($10::jsonb, '{}'::jsonb),
        $11
      ) RETURNING id`,
      [
        data.serviceId,
        data.subserviceName,
        data.description,
        Boolean(data.hasPackages),
        data.basePrice ?? null,
        data.duration ?? null,
        data.image || null,
        data.status || 'active',
        data.pricing_model_type || null,
        data.pricing_config ? JSON.stringify(data.pricing_config) : null,
        data.tax_regime || null,
      ]
    );
    const subserviceId = res.rows[0].id;

    if (Array.isArray(data.variants) && data.variants.length > 0) {
      for (const v of data.variants) {
        if (v.name && v.price !== undefined) {
          await this.pool.query(
            `INSERT INTO catalog.subservice_variants (subservice_id, name, price, duration)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (subservice_id, name) DO NOTHING`,
            [subserviceId, v.name, v.price, v.duration || 30]
          );
        }
      }
    }

    if (Array.isArray(data.packages) && data.packages.length > 0) {
      for (const p of data.packages) {
        if (p.name && (p.base_price !== undefined || p.basePrice !== undefined)) {
          await this.pool.query(
            `INSERT INTO catalog.subservice_packages (subservice_id, name, base_price, duration)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (subservice_id, name) DO NOTHING`,
            [subserviceId, p.name, p.base_price ?? p.basePrice, p.duration || 30]
          );
        }
      }
    }

    if (Array.isArray(data.service_preparations) && data.service_preparations.length > 0) {
      for (const prep of data.service_preparations) {
        if (prep.title) {
          await this.pool.query(
            `INSERT INTO catalog.service_preparations (subservice_id, title, is_mandatory)
             VALUES ($1, $2, $3)`,
            [subserviceId, prep.title, Boolean(prep.is_mandatory ?? prep.isMandatory)]
          );
        }
      }
    }

    await this.replaceOptionGroups(subserviceId, data.option_groups ?? []);
    await this.replaceAddons(subserviceId, data.addons ?? []);

    return this.findById(subserviceId) as Promise<SubServiceEntity>;
  }

  static async update(id: string, updates: Record<string, any>): Promise<SubServiceEntity | null> {
    const fieldMap: Record<string, string> = {
      subservice_name: 'subservice_name',
      name: 'subservice_name',
      subserviceName: 'subservice_name',
      description: 'description',
      has_packages: 'has_packages',
      hasPackages: 'has_packages',
      base_price: 'base_price',
      basePrice: 'base_price',
      duration: 'duration',
      image: 'image',
      status: 'status',
      pricing_model_type: 'pricing_model_type',
      pricingModelType: 'pricing_model_type',
      pricing_config: 'pricing_config',
      pricingConfig: 'pricing_config',
    };

    const setClauses: string[] = ['updated_at = NOW()'];
    const values: any[] = [id];

    for (const [key, val] of Object.entries(updates)) {
      const col = fieldMap[key];
      if (col !== undefined && val !== undefined) {
        // JSONB params must be sent as JSON text; pg infers text and the
        // jsonb column casts on insert.
        values.push(key === 'pricing_config' && val !== null && typeof val === 'object' ? JSON.stringify(val) : val);
        setClauses.push(`${col} = $${values.length}`);
      }
    }

    if (updates.service_id || updates.serviceId) {
      const sId = updates.service_id ?? updates.serviceId;
      values.push(sId);
      setClauses.push(`service_id = (SELECT id FROM catalog.services WHERE id = public.try_uuid($${values.length}) OR legacy_mongo_id = $${values.length} LIMIT 1)`);
    }

    const res = await this.pool.query(
      `UPDATE catalog.subservices
       SET ${setClauses.join(', ')}
       WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1) AND deleted_at IS NULL
       RETURNING id`,
      values
    );

    if (res.rows.length === 0) return null;
    const subserviceId = res.rows[0].id;

    if (Array.isArray(updates.variants)) {
      await this.pool.query(`DELETE FROM catalog.subservice_variants WHERE subservice_id = $1`, [subserviceId]);
      for (const v of updates.variants) {
        if (v.name && v.price !== undefined) {
          await this.pool.query(
            `INSERT INTO catalog.subservice_variants (subservice_id, name, price, duration)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (subservice_id, name) DO NOTHING`,
            [subserviceId, v.name, v.price, v.duration || 30]
          );
        }
      }
    }

    if (Array.isArray(updates.packages)) {
      await this.pool.query(`DELETE FROM catalog.subservice_packages WHERE subservice_id = $1`, [subserviceId]);
      for (const p of updates.packages) {
        if (p.name && (p.base_price !== undefined || p.basePrice !== undefined)) {
          await this.pool.query(
            `INSERT INTO catalog.subservice_packages (subservice_id, name, base_price, duration)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (subservice_id, name) DO NOTHING`,
            [subserviceId, p.name, p.base_price ?? p.basePrice, p.duration || 30]
          );
        }
      }
    }

    if (Array.isArray(updates.service_preparations)) {
      await this.pool.query(`DELETE FROM catalog.service_preparations WHERE subservice_id = $1`, [subserviceId]);
      for (const prep of updates.service_preparations) {
        if (prep.title) {
          await this.pool.query(
            `INSERT INTO catalog.service_preparations (subservice_id, title, is_mandatory)
             VALUES ($1, $2, $3)`,
            [subserviceId, prep.title, Boolean(prep.is_mandatory ?? prep.isMandatory)]
          );
        }
      }
    }

    // Replace-all children follow the variants/packages precedent: an array
    // (even empty) in the payload replaces the subservice's set; undefined
    // leaves it untouched. Single-item CRUD lives on the pricing routes.
    if (Array.isArray(updates.option_groups)) {
      await this.replaceOptionGroups(subserviceId, updates.option_groups);
    }
    if (Array.isArray(updates.addons)) {
      await this.replaceAddons(subserviceId, updates.addons);
    }

    return this.findById(subserviceId);
  }

  /* ---- 064 pricing-model children: option groups & add-on references ---- */

  private static async resolveId(table: 'catalog.subservices' | 'catalog.accessories', id: string): Promise<string | null> {
    if (!id) return null;
    const res = await this.pool.query(
      `SELECT id FROM ${table} WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1) LIMIT 1`,
      [id]
    );
    return res.rows[0] ? String(res.rows[0].id) : null;
  }

  static normalizeChoices(choices: any): Array<{ id: string; label: string; price_delta: number; extra_minutes: number }> {
    if (!Array.isArray(choices)) return [];
    return choices
      .filter((c: any) => c && (c.label ?? c.name))
      .map((c: any, i: number) => ({
        id: String(c.id ?? `choice-${i + 1}`),
        label: String(c.label ?? c.name),
        price_delta: Number(c.price_delta ?? c.priceDelta ?? 0) || 0,
        extra_minutes: Number(c.extra_minutes ?? c.extraMinutes ?? 0) || 0,
      }));
  }

  static async replaceOptionGroups(subserviceId: string, groups: any[]): Promise<void> {
    const ssId = await this.resolveId('catalog.subservices', String(subserviceId));
    if (!ssId) return;
    await this.pool.query(`DELETE FROM catalog.subservice_option_groups WHERE subservice_id = $1`, [ssId]);
    let order = 0;
    for (const g of groups) {
      if (!g || !g.name) continue;
      await this.pool.query(
        `INSERT INTO catalog.subservice_option_groups (subservice_id, name, required, choices, sort_order)
         VALUES ($1, $2, $3, $4::jsonb, $5)
         ON CONFLICT (subservice_id, name) DO NOTHING`,
        [ssId, g.name, Boolean(g.required), JSON.stringify(SubServiceRepository.normalizeChoices(g.choices)), g.sort_order ?? order++]
      );
    }
  }

  static async upsertOptionGroup(subserviceId: string, groupId: string, data: { name?: string; required?: boolean; choices?: any; sort_order?: number }): Promise<any | null> {
    const ssId = await this.resolveId('catalog.subservices', String(subserviceId));
    if (!ssId) return null;
    const sets: string[] = [];
    const values: any[] = [ssId, groupId];
    if (data.name !== undefined) { values.push(data.name); sets.push(`name = $${values.length}`); }
    if (data.required !== undefined) { values.push(Boolean(data.required)); sets.push(`required = $${values.length}`); }
    if (data.choices !== undefined) { values.push(JSON.stringify(SubServiceRepository.normalizeChoices(data.choices))); sets.push(`choices = $${values.length}::jsonb`); }
    if (data.sort_order !== undefined) { values.push(data.sort_order); sets.push(`sort_order = $${values.length}`); }
    if (sets.length > 0) {
      await this.pool.query(
        `UPDATE catalog.subservice_option_groups SET ${sets.join(', ')} WHERE subservice_id = $1 AND id = public.try_uuid($2)`,
        values
      );
    }
    return this.findOptionGroup(ssId, groupId);
  }

  static async findOptionGroup(subserviceId: string, groupId: string): Promise<any | null> {
    const res = await this.pool.query(
      `SELECT * FROM catalog.subservice_option_groups WHERE subservice_id = $1 AND id = public.try_uuid($2)`,
      [subserviceId, groupId]
    );
    return res.rows[0] || null;
  }

  static async deleteOptionGroup(subserviceId: string, groupId: string): Promise<boolean> {
    const ssId = await this.resolveId('catalog.subservices', String(subserviceId));
    if (!ssId) return false;
    const res = await this.pool.query(
      `DELETE FROM catalog.subservice_option_groups WHERE subservice_id = $1 AND id = public.try_uuid($2)`,
      [ssId, groupId]
    );
    return (res.rowCount ?? 0) > 0;
  }

  static async replaceAddons(subserviceId: string, addons: any[]): Promise<void> {
    const ssId = await this.resolveId('catalog.subservices', String(subserviceId));
    if (!ssId) return;
    await this.pool.query(`DELETE FROM catalog.subservice_addons WHERE subservice_id = $1`, [ssId]);
    let order = 0;
    for (const a of addons) {
      const accId = a?.accessory_id ?? a?.accessoryId ?? a?.id;
      if (!accId) continue;
      const resolved = await this.resolveId('catalog.accessories', String(accId));
      if (!resolved) continue;
      await this.pool.query(
        `INSERT INTO catalog.subservice_addons (subservice_id, accessory_id, extra_minutes, sort_order)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (subservice_id, accessory_id) DO NOTHING`,
        [ssId, resolved, Number(a.extra_minutes ?? a.extraMinutes ?? 0) || 0, a.sort_order ?? order++]
      );
    }
  }

  static async addAddon(subserviceId: string, accessoryId: string, extraMinutes: number, sortOrder?: number): Promise<boolean> {
    const ssId = await this.resolveId('catalog.subservices', String(subserviceId));
    const accId = await this.resolveId('catalog.accessories', String(accessoryId));
    if (!ssId || !accId) return false;
    const res = await this.pool.query(
      `INSERT INTO catalog.subservice_addons (subservice_id, accessory_id, extra_minutes, sort_order)
       VALUES ($1, $2, $3, COALESCE($4, 0))
       ON CONFLICT (subservice_id, accessory_id) DO UPDATE SET extra_minutes = EXCLUDED.extra_minutes`,
      [ssId, accId, Number(extraMinutes) || 0, sortOrder]
    );
    return (res.rowCount ?? 0) > 0;
  }

  static async removeAddon(subserviceId: string, accessoryId: string): Promise<boolean> {
    const ssId = await this.resolveId('catalog.subservices', String(subserviceId));
    const accId = await this.resolveId('catalog.accessories', String(accessoryId));
    if (!ssId || !accId) return false;
    const res = await this.pool.query(
      `DELETE FROM catalog.subservice_addons WHERE subservice_id = $1 AND accessory_id = $2`,
      [ssId, accId]
    );
    return (res.rowCount ?? 0) > 0;
  }

  static async updateAddon(subserviceId: string, accessoryId: string, patch: { extra_minutes?: number; sort_order?: number }): Promise<boolean> {
    const ssId = await this.resolveId('catalog.subservices', String(subserviceId));
    const accId = await this.resolveId('catalog.accessories', String(accessoryId));
    if (!ssId || !accId) return false;
    const sets: string[] = [];
    const values: any[] = [ssId, accId];
    if (patch.extra_minutes !== undefined) { values.push(Number(patch.extra_minutes) || 0); sets.push(`extra_minutes = $${values.length}`); }
    if (patch.sort_order !== undefined) { values.push(patch.sort_order); sets.push(`sort_order = $${values.length}`); }
    if (sets.length === 0) return true;
    const res = await this.pool.query(
      `UPDATE catalog.subservice_addons SET ${sets.join(', ')} WHERE subservice_id = $1 AND accessory_id = $2`,
      values
    );
    return (res.rowCount ?? 0) > 0;
  }

  static async softDelete(id: string): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE catalog.subservices
       SET deleted_at = NOW(), status = 'inactive', updated_at = NOW()
       WHERE (id = public.try_uuid($1) OR legacy_mongo_id = $1) AND deleted_at IS NULL`,
      [id]
    );
    return (res.rowCount ?? 0) > 0;
  }
}
